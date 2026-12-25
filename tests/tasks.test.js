'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, describe, beforeEach, after } = require('node:test');

const TASKS_MODULE_PATH = require.resolve('../src/mcp/tasks');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-tasks-test-'));
let caseCounter = 0;

function loadTasksInIsolatedHome() {
  const home = path.join(tmpRoot, `home-${++caseCounter}`);
  fs.mkdirSync(home, { recursive: true });
  const prevHome = process.env.MINIMAX_MCP_HOME;
  process.env.MINIMAX_MCP_HOME = home;
  let tasks;
  try {
    delete require.cache[TASKS_MODULE_PATH];
    tasks = require(TASKS_MODULE_PATH);
  } finally {
    if (prevHome === undefined) delete process.env.MINIMAX_MCP_HOME;
    else process.env.MINIMAX_MCP_HOME = prevHome;
  }
  return { tasks, home };
}

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('src/mcp/tasks standalone coverage', () => {
  let tasks;
  let home;

  beforeEach(() => {
    ({ tasks, home } = loadTasksInIsolatedHome());
  });

  test('create, get, list, listWorking, update, cancel, and prune lifecycle', () => {
    assert.equal(path.dirname(tasks.STORE_PATH), home);
    assert.deepEqual(tasks.list(), []);
    assert.equal(tasks.get('nonexistent'), null);

    const created = tasks.create({
      sessionId: 'sess-1',
      afterMessageId: 10,
      messagePreview: 'hello world',
    });
    assert.match(created.taskId, /^task_[a-z0-9]+_[0-9a-f]{12}$/);
    assert.equal(created.status, 'working');
    assert.equal(created.sessionId, 'sess-1');
    assert.equal(created.afterMessageId, 10);
    assert.equal(created.messagePreview, 'hello world');
    assert.equal(created.result, null);
    assert.equal(created.error, null);

    assert.equal(tasks.listWorking().length, 1);
    assert.equal(tasks.listWorking()[0].taskId, created.taskId);

    const updated = tasks.update(created.taskId, {
      status: 'completed',
      statusMessage: 'done',
      result: 'final reply',
      __proto__: { polluted: true },
      constructor: 'bad',
    });
    assert.equal(updated.status, 'completed');
    assert.equal(updated.result, 'final reply');
    assert.equal(Object.hasOwn(updated, '__proto__'), false);
    assert.equal(tasks.listWorking().length, 0);

    const afterCancel = tasks.cancel(created.taskId);
    assert.equal(afterCancel.status, 'completed');

    const second = tasks.create({ sessionId: 'sess-2' });
    const canceled = tasks.cancel(second.taskId);
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.statusMessage, '已取消');

    const third = tasks.create({ sessionId: 'sess-3' });
    const pruned = tasks.prune(0);
    assert.equal(pruned, 2);
    assert.equal(tasks.get(created.taskId), null);
    assert.equal(tasks.get(second.taskId), null);
    assert.equal(tasks.get(third.taskId).status, 'working');
  });

  test('quarantines corrupt or non-object store files and recovers cleanly', () => {
    fs.writeFileSync(tasks.STORE_PATH, '{not valid json', 'utf8');
    assert.deepEqual(tasks.list(), []);

    const quarantined = fs.readdirSync(home).filter((f) => f.startsWith('tasks.json.corrupt.'));
    assert.equal(quarantined.length, 1);

    const recovered = tasks.create({ sessionId: 'sess-after-corrupt' });
    assert.equal(tasks.get(recovered.taskId).sessionId, 'sess-after-corrupt');
  });

  test('atomic write cleans up temp file and surfaces error when rename fails', () => {
    const script = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const tasks = require(${JSON.stringify(TASKS_MODULE_PATH)});
      const dir = path.dirname(tasks.STORE_PATH);
      fs.mkdirSync(dir, { recursive: true });
      const origRename = fs.renameSync.bind(fs);
      fs.renameSync = (src, dest) => {
        if (String(dest).endsWith('tasks.json')) {
          throw new Error('simulated rename failure');
        }
        return origRename(src, dest);
      };
      assert.throws(() => tasks.create({ sessionId: 'sess-fail' }), /simulated rename failure/);
      const leftoverTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      assert.equal(leftoverTmp.length, 0, 'temp file should not be left behind on rename failure');
    `;
    const res = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, MINIMAX_MCP_HOME: home },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  });

  test('rejects dangerous and missing taskIds safely', () => {
    for (const badId of ['', null, undefined, 123, '__proto__', 'constructor', 'prototype', 'toString']) {
      assert.equal(tasks.get(badId), null);
      assert.equal(tasks.update(badId, { status: 'failed' }), null);
      assert.equal(tasks.cancel(badId), null);
    }
  });
});
