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
