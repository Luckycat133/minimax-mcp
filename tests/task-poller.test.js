'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after, beforeEach, mock } = require('node:test');

const { DatabaseSync } = require('node:sqlite');
const { createRuntimeFixture } = require('./helpers/runtime-db');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-task-poller-'));
const prevHome = process.env.MINIMAX_MCP_HOME;
const prevDbPath = process.env.MINIMAX_DB_PATH;
process.env.MINIMAX_MCP_HOME = folder;
process.env.MINIMAX_DB_PATH = createRuntimeFixture(folder).dbPath;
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
after(() => {
  if (prevHome === undefined) delete process.env.MINIMAX_MCP_HOME;
  else process.env.MINIMAX_MCP_HOME = prevHome;
  if (prevDbPath === undefined) delete process.env.MINIMAX_DB_PATH;
  else process.env.MINIMAX_DB_PATH = prevDbPath;
  fs.rmSync(folder, { recursive: true, force: true });
});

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

function fixtureTask(sessionId, replies, closed = false) {
  const runtime = new DatabaseSync(process.env.MINIMAX_DB_PATH);
  try {
    runtime.prepare("insert into local_runtime_sessions(session_id,status) values (?, 'idle')").run(sessionId);
    const add = runtime.prepare('insert into local_runtime_message_rows(session_id,role,data_json) values (?,?,?)');
    const message = (role, text) => add.run(sessionId, role, JSON.stringify({ msg_content: text })).lastInsertRowid;
    message('assistant', 'older answer');
    const afterMessageId = message('user', 'request');
    for (const reply of replies) message('assistant', reply);
    if (closed) {
      message('user', 'next request');
      message('assistant', 'unrelated answer');
    }
    return tasks.create({ sessionId, afterMessageId });
  } finally {
    runtime.close();
  }
}

test('non-text placeholders never complete a task; text that looks like JSON is a real answer', () => {
  const pending = [null, undefined, false, true, 0, 42, [], {}, ['reply'], ' \t\r\n']
    .map((value, i) => fixtureTask('pending-' + i, [value]));
  const texts = ['0', 'false', '[]', '{}'];
  const ready = texts.map((value, i) => fixtureTask('ready-' + i, [value]));
  assert.equal(poll().length, ready.length);
  for (const task of pending) {
    assert.deepEqual(tasks.get(task.taskId), task);
    assert.equal(db.checkResult(task.sessionId, 0).best, null);
  }
  ready.forEach(({ taskId }, i) => {
    assert.equal(tasks.get(taskId).status, 'completed');
    assert.equal(tasks.get(taskId).result, texts[i]);
  });
});

test('blank or non-text trailing rows do not eclipse the latest real reply inside one turn', async () => {
  const whitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
  const task = fixtureTask('real-reply', ['draft', '  已完成🙂  ', false, {}, ...whitespace], true);
  const direct = await db.waitForResult(task.sessionId, task.afterMessageId, 0);
  assert.equal(direct.done, true);
  assert.equal(direct.lastAssistantMessageId, task.afterMessageId + 2);
  assert.equal(direct.result, '已完成🙂');
  assert.equal(poll().length, 1);
  assert.equal(tasks.get(task.taskId).result, direct.result);
  assert.deepEqual(poll(), []);
});

test('a corrupt assistant payload does not hide an intact reply from the result tool or poller', async () => {
  const task = fixtureTask('corrupt-trailer', ['  留存的答复🙂  ', 'broken trailer'], true);
  const runtime = new DatabaseSync(process.env.MINIMAX_DB_PATH);
  try {
    runtime.prepare('update local_runtime_message_rows set data_json = ? where id = ?')
      .run('{"msg_content":', task.afterMessageId + 2);
  } finally {
    runtime.close();
  }
  const response = await handle({ id: 11, method: 'tools/call', params: {
    name: 'minimax_agent',
    arguments: { action: 'result', sessionId: task.sessionId, afterMessageId: task.afterMessageId, timeoutSeconds: 1 },
  } });
  assert.equal(response.result.isError, false, response.result.content[0].text);
  const result = JSON.parse(response.result.content[0].text);
  assert.equal(result.done, true);
  assert.equal(result.lastAssistantMessageId, task.afterMessageId + 1);
  assert.equal(result.result, '留存的答复🙂');
  assert.equal(poll().length, 1);
  assert.equal(tasks.get(task.taskId).result, result.result);
});

test('a closed window without a reply fails durably, but only after the write succeeds', async (t) => {
  const { taskId } = fixtureTask('closed', [[], '\n'], true);
  const rpc = () => handle({ id: 2, method: 'tasks/result', params: { taskId } });
  const fail = t.mock.method(fs, 'renameSync', () => { throw new Error('fixture storage unavailable'); });
  try {
    assert.deepEqual(poll(), []);
    assert.equal(tasks.get(taskId).status, 'working');
    assert.equal((await rpc()).error.code, -32002);
  } finally {
    fail.mock.restore();
  }
  const notifications = poll();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].params.status, 'failed');
  const saved = JSON.parse(fs.readFileSync(tasks.STORE_PATH, 'utf8'))[taskId];
  assert.equal(saved.status, 'failed');
  assert.equal(saved.result, null);
  assert.match(saved.error, /没有可确认的助手回复/);
  const response = await rpc();
  assert.equal(response.result.isError, true);
  assert.equal(response.result.content[0].text, saved.error);
  assert.deepEqual(poll(), []);
});
