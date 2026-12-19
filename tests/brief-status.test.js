'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

test('brief reports an idle assistant reply as finished even within the activity window', () => {
  const now = Date.UTC(2025, 0, 1);
  const row = (session_id, status, last_role, age, extra = {}) => ({
    session_id, status, last_role, last_ms: now - age * 60_000, ...extra,
  });
  const source = fs.readFileSync(path.join(__dirname, '../src/gateway/brief.js'), 'utf8');
  const module = { exports: {} };
  const db = {
    recentSessionActivity: () => [
      row('just-finished', 'idle', 'assistant', 1),
      row('older-finish', 'idle', 'assistant', 12),
      row('ongoing', 'started', 'assistant', 1),
      row('fresh-user', 'idle', 'user', 1),
      row('stalled-user', 'idle', 'user', 12),
      row('pending-question', 'idle', 'assistant', 1),
      row('paused', 'idle', 'assistant', 1, { queue_pause_cause: 'test' }),
      row('error', 'error', 'assistant', 1),
    ],
    pending: () => [{ sessionId: 'pending-question' }],
    query: () => [],
    localTime: () => '',
    compactText: (v) => v || '',
  };
  vm.runInNewContext(source, { module, require: () => db });
  const report = module.exports.brief({ now });
  const kinds = Object.fromEntries(Array.from(report.items, (item) => [item.sessionId, item.kind]));
  assert.deepEqual(kinds, {
    'pending-question': 'needs_decision', paused: 'paused_queue', error: 'error',
    'stalled-user': 'stalled', ongoing: 'active', 'fresh-user': 'active',
    'just-finished': 'finished', 'older-finish': 'finished',
  });
  assert.equal(report.counts.active, 2);
  assert.equal(report.counts.finished, 2);
  assert.equal(report.items.find((item) => item.sessionId === 'just-finished').suggestedCall.tool, 'minimax_session');
});

test('brief counts failed tasks per owner before limiting displayed sessions', t => {
  const { DatabaseSync } = require('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec('create table local_runtime_background_tasks(owner_session_id, ended_at_ms, record_json, status)');
  const now = Date.UTC(2025, 0, 1, 12);
  const insert = sqlite.prepare('insert into local_runtime_background_tasks values (?, ?, ?, ?)');
  for (let i = 0; i < 85; i++) {
    insert.run('busy', now - 1000 + i, JSON.stringify({kind: 'job', description: 'failure ' + i, lastError: 'test'}), 'failed');
  }
  for (let i = 0; i < 10; i++) insert.run('other-' + i, now - 5000 - i, '{}', 'failed');
  insert.run('busy', now - 7 * 3600000, '{}', 'failed'); // out of the reporting window
  insert.run('busy', now, '{}', 'succeeded');
  const core = require('../src/gateway/db-core');
  const db = { ...core, recentSessionActivity: () => [], pending: () => [],
    query: (sql, args) => sqlite.prepare(sql).all(...args) };
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, '../src/gateway/brief.js'), 'utf8');
  vm.runInNewContext(source, { module, require: () => db });
  const report = module.exports.brief({ now });
  const counts = Array.from(report.taskFailures, t => [t.sessionId, t.failures]);
  assert.deepEqual(counts, [['busy', 85], ...Array.from({length: 9}, (_, i) => ['other-' + i, 1])]);
  assert.equal(report.taskFailures[0].description, 'failure 84');
  assert.equal(report.taskFailures[0].kind, 'job');
  assert.equal(report.taskFailures[0].lastError, 'test');
  assert.match(report.headline, /11 个会话有后台任务失败/);
});
