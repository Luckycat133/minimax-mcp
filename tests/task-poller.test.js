'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after, beforeEach, mock } = require('node:test');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-task-poller-'));
process.env.MINIMAX_MCP_HOME = folder;
process.env.MINIMAX_DB_PATH = path.join(folder, 'never-open-real-database.sqlite');
const tasks = require('../src/mcp/tasks');
const db = require('../src/gateway/db');
const { handle } = require('../src/mcp/stdio-server');
let tick;

before(async () => {
  const interval = mock.method(global, 'setInterval', (callback) => {
    assert.equal(tick, undefined, 'initialized must start exactly one poller');
    tick = callback;
    return { unref() {} };
  });
  try {
    await handle({ id: 1, method: 'initialize', params: {
      capabilities: { experimental: { 'io.modelcontextprotocol/tasks': {} } },
    } });
    await handle({ method: 'notifications/initialized' });
    await handle({ method: 'notifications/initialized' });
  } finally {
    interval.mock.restore();
  }
});

beforeEach(() => fs.writeFileSync(tasks.STORE_PATH, '{}'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));

function seed(rows) {
  const now = Date.now();
  const records = {};
  rows.forEach(([taskId, status], index) => {
    records[taskId] = { taskId, sessionId: taskId, status, createdAt: now + index, updatedAt: now, afterMessageId: 0 };
  });
  fs.writeFileSync(tasks.STORE_PATH, JSON.stringify(records));
}

function poll() {
  const notifications = [];
  const output = mock.method(process.stdout, 'write', (line) => {
    notifications.push(JSON.parse(line));
    return true;
  });
  try {
    assert.doesNotThrow(() => tick());
  } finally {
    output.mock.restore();
  }
  return notifications;
}

const completed = () => ({ done: true, best: { text: 'fixture answer' } });

test('older working task is observed behind fifty newer terminal records', (t) => {
  seed([['old', 'working'], ...Array.from({ length: 50 }, (_, i) => [`done-${i}`, 'completed'])]);
  const beforeList = tasks.list(50).map((row) => row.taskId);
  const checked = [];
  t.mock.method(db, 'checkResult', (id) => { checked.push(id); return completed(); });
  const notifications = poll();
  assert.deepEqual(checked, ['old']);
  assert.equal(tasks.get('old').status, 'completed');
  assert.deepEqual(tasks.list(50).map((row) => row.taskId), beforeList, 'public newest-first pagination is unchanged');
  assert.equal(notifications.length, 1);
});

test('all active tasks progress when more than fifty are pending', (t) => {
  seed(Array.from({ length: 60 }, (_, i) => [`active-${i}`, 'working']));
  t.mock.method(db, 'checkResult', completed);
  assert.equal(poll().length, 60);
  assert.equal(tasks.list(100).filter((row) => row.status === 'working').length, 0);
});

test('one observation failure preserves that task and does not block others or later ticks', (t) => {
  seed([['healthy', 'working'], ['retry', 'working']]);
  let failing = true;
  t.mock.method(db, 'checkResult', (id) => {
    if (id === 'retry' && failing) throw new Error('fixture database temporarily unavailable');
    return completed();
  });
  assert.equal(poll().length, 1);
  assert.equal(tasks.get('retry').status, 'working');
  assert.equal(tasks.get('healthy').status, 'completed');
  failing = false;
  assert.equal(poll().length, 1);
  assert.equal(tasks.get('retry').status, 'completed');
});

test('failed outcome persistence emits no completion and retries next tick', (t) => {
  seed([['healthy', 'working'], ['retry', 'working']]);
  t.mock.method(db, 'checkResult', completed);
  const originalUpdate = tasks.update;
  let failing = true;
  t.mock.method(tasks, 'update', (id, patch) => {
    if (id === 'retry' && failing) throw new Error('fixture disk temporarily unavailable');
    return originalUpdate(id, patch);
  });
  const notifications = poll();
  assert.deepEqual(notifications.map((item) => item.params.taskId), ['healthy']);
  assert.equal(tasks.get('retry').status, 'working');
  failing = false;
  assert.deepEqual(poll().map((item) => item.params.taskId), ['retry']);
});

test('pruning failure does not abort subsequent scheduled observations', (t) => {
  seed([['first', 'working']]);
  t.mock.method(db, 'checkResult', completed);
  t.mock.method(tasks, 'prune', () => { throw new Error('fixture pruning unavailable'); });
  assert.equal(poll().length, 1);
  seed([['second', 'working']]);
  assert.equal(poll().length, 1);
  assert.equal(tasks.get('second').status, 'completed');
});

test('invalid historical entries stay intact while healthy tasks progress and expire', (t) => {
  seed([['healthy', 'working'], ['expired', 'completed']]);
  const records = JSON.parse(fs.readFileSync(tasks.STORE_PATH, 'utf8'));
  records.expired.updatedAt = 0;
  const unknown = {
    nullEntry: null,
    textEntry: 'legacy',
    arrayEntry: [],
    unknownState: { status: 'unknown', updatedAt: 0 },
    incompleteWorking: { status: 'working' },
  };
  Object.assign(records, unknown);
  fs.writeFileSync(tasks.STORE_PATH, JSON.stringify(records));
  const checked = [];
  t.mock.method(db, 'checkResult', (id) => { checked.push(id); return completed(); });
  assert.equal(poll().length, 1);
  assert.deepEqual(checked, ['healthy']);
  assert.equal(tasks.get('healthy').status, 'completed');
  assert.equal(tasks.get('expired'), null);
  assert.ok(tasks.list().some((row) => row.taskId === 'healthy'));
  const saved = JSON.parse(fs.readFileSync(tasks.STORE_PATH, 'utf8'));
  for (const [key, value] of Object.entries(unknown)) assert.deepEqual(saved[key], value);
});

test('array-corrupted store, prototype keys, missing createdAt and negative list limit stay safe', async () => {
  fs.writeFileSync(tasks.STORE_PATH, '[]');
  const created = tasks.create({ sessionId: 'mvs_recovered', afterMessageId: 1 });
  assert.equal(tasks.get(created.taskId)?.sessionId, 'mvs_recovered');

  for (const badId of ['__proto__', 'constructor', 'toString', '', null]) {
    assert.equal(tasks.get(badId), null);
    assert.equal(tasks.cancel(badId), null);
    assert.equal(tasks.update(badId, { status: 'completed' }), null);
  }

  fs.writeFileSync(tasks.STORE_PATH, JSON.stringify({
    older: { taskId: 'older', sessionId: 's1', status: 'completed', createdAt: 100, updatedAt: Date.now() },
    noTimestamp: { status: 'unknown', updatedAt: 0 },
    textEntry: 'legacy',
    newer: { taskId: 'newer', sessionId: 's2', status: 'completed', createdAt: 200, updatedAt: Date.now() },
  }));
  assert.equal(tasks.cancel('textEntry'), null);
  const ordered = tasks.list().map((row) => row.taskId).filter(Boolean);
  assert.deepEqual(ordered, ['newer', 'older']);

  const rpcList = await handle({ id: 9, method: 'tasks/list', params: { limit: -5 } });
  assert.equal(rpcList.result.tasks[0].taskId, 'newer');
  const rpcMissing = await handle({ id: 10, method: 'tasks/get', params: { taskId: 'toString' } });
  assert.equal(rpcMissing.error.code, -32001);
});
