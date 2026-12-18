'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { connect } = require('../scripts/stdio-client');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-watch-events-'));
  const environment = {
    HOME: root,
    MINIMAX_MCP_HOME: root,
    MINIMAX_DB_PATH: path.join(root, 'unused.sqlite'),
    PATH: '',
  };
  let client;
  t.after(() => {
    client?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  client = await connect({ env: environment });
  const active = path.join(root, 'events.jsonl');
  const archived = active + '.1';
  const read = async (args = {}) => {
    const result = await client.call('minimax_events', args);
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const append = row => execFileSync(process.execPath, ['-e',
    "require(process.argv[1]).appendEvents([JSON.parse(process.argv[2])])",
    require.resolve('../src/gateway/watch-io'), JSON.stringify(row),
  ], { env: environment });
  return { active, archived, read, append };
}

const event = (minute, type) => ({ at: `2026-12-17T00:0${minute}:00.000Z`, type });

test('minimax_events reads across a real writer rotation before filtering and limiting', async t => {
  const { active, archived, read, append } = await fixture(t);
  const oldest = { ...event(1, 'question'), detail: 'a'.repeat(1024 * 1024) };
  const boundary = event(2, 'error');
  const latest = event(3, 'finished');
  // A file can exceed the threshold at the end of an append. The next append
  // is what performs the production writer's rename and starts a new segment.
  const seed = JSON.stringify(oldest) + '\ninvalid line\n' + JSON.stringify(boundary) + '\n';
  fs.writeFileSync(active, seed);
  assert.deepEqual(await read({ limit: 1 }), { events: [boundary], count: 2, total: 2 });
  append(latest);
  assert.equal(fs.readFileSync(archived, 'utf8'), seed);
  const activeBytes = fs.readFileSync(active);
  assert.deepEqual(await read({ since: boundary.at }), { events: [boundary, latest], count: 2, total: 3 });
  assert.deepEqual(await read({ limit: 1 }), { events: [latest], count: 3, total: 3 });
  assert.deepEqual(await read({ since: event(4, 'question').at }), { events: [], count: 0, total: 3 });
  assert.deepEqual(fs.readFileSync(active), activeBytes);
  assert.equal(fs.readFileSync(archived, 'utf8'), seed);
});

test('minimax_events accepts an empty queue and an archive-only queue', async t => {
  const { archived, read } = await fixture(t);
  const previous = event(1, 'task_failed');
  assert.deepEqual(await read(), { events: [], count: 0, total: 0 });
  fs.writeFileSync(archived, JSON.stringify(previous) + '\n');
  assert.deepEqual(await read(), { events: [previous], count: 1, total: 1 });
});


test('minimax_events preserves complete records when the active tail lacks a newline', async t => {
  const { active, read, append } = await fixture(t);
  const prior = event(1, 'question'), latest = event(2, 'finished');
  for (const tail of ['', '\n{"at":', '\n']) {
    const seeded = JSON.stringify(prior) + tail;
    fs.writeFileSync(active, seeded);
    append(latest);
    assert.deepEqual(await read(), { events: [prior, latest], count: 2, total: 2 });
    assert.equal(fs.readFileSync(active, 'utf8'),
      seeded + (tail.endsWith('\n') ? '' : '\n') + JSON.stringify(latest) + '\n');
  }
  fs.writeFileSync(active, '');
  append(latest);
  assert.equal(fs.readFileSync(active, 'utf8'), JSON.stringify(latest) + '\n');
});
