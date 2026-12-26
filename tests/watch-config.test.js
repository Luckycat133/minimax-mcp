'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { connect } = require('../scripts/stdio-client');

const persisted = {
  mode: 'observe',
  minIdleSeconds: 700,
  maxActionsPerTick: 0,
  allowSessions: ['fixture-session'],
  autoNudge: { enabled: false, message: '旧配置🙂', cooldownMinutes: 11, oldLabel: '保留' },
  autoResume: { enabled: false, cooldownMinutes: 0 },
  oldLayout: { density: 'compact', label: '中文' },
};
const patch = { minIdleSeconds: 901, autoNudge: { cooldownMinutes: 17 } };
const merged = { ...persisted, ...patch, autoNudge: { ...persisted.autoNudge, ...patch.autoNudge } };
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
const withBom = (value) => Buffer.from('\uFEFF' + json(value).toString().replace(/\n/g, '\r\n'), 'utf8');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-watch-config-'));
  let client;
  t.after(() => {
    client?.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  client = await connect({
    timeoutMs: 5000,
    env: { HOME: home, MINIMAX_MCP_HOME: home, MINIMAX_DB_PATH: path.join(home, 'unused.sqlite'), PATH: '' },
  });
  return {
    file: path.join(home, 'policy.json'),
    configure: async (args = {}) => {
      const result = await client.call('minimax_watch', { action: 'config', ...args });
      return { isError: result.isError, body: JSON.parse(result.content[0].text) };
    },
    outcomes: () => fs.readFileSync(path.join(home, 'audit.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((line) => line.phase === 'outcome').map((line) => line.ok),
  };
}

async function assertRejected(configure, args, error) {
  const result = await configure(args);
  assert.equal(result.isError, true, 'should not claim a successful config operation');
  assert.match(result.body.error, error);
  assert.equal(Object.hasOwn(result.body, 'saved'), false);
}

test('a missing policy can be read and initialized by a patch', async (t) => {
  const { file, configure, outcomes } = await fixture(t);
  let result = await configure();
  assert.equal(result.isError, false);
  assert.deepEqual(result.body.file, {});
  assert.equal(result.body.saved, false);
  assert.equal(fs.existsSync(file), false);

  result = await configure({ policy: patch });
  assert.equal(result.isError, false);
  assert.equal(result.body.saved, true);
  assert.deepEqual(result.body.file, patch);
  assert.deepEqual(fs.readFileSync(file), json(patch));
  assert.deepEqual(outcomes(), [true]);
});

for (const [label, bytes] of [['ordinary JSON', json(persisted)], ['UTF-8 BOM and CRLF', withBom(persisted)]]) {
  test(`an existing ${label} policy preserves untouched fields when patched`, async (t) => {
    const { file, configure, outcomes } = await fixture(t);
    fs.writeFileSync(file, bytes);

    let result = await configure();
    assert.equal(result.isError, false);
    assert.equal(result.body.saved, false);
    assert.deepEqual(result.body.file, persisted);
    assert.deepEqual(fs.readFileSync(file), bytes);

    result = await configure({ policy: patch });
    assert.equal(result.isError, false);
    assert.equal(result.body.saved, true);
    assert.deepEqual(result.body.file, merged);
    assert.deepEqual(fs.readFileSync(file), json(merged));
    assert.deepEqual((await configure()).body.file, merged);
    assert.deepEqual(outcomes(), [true]);
  });
}

const readError = /无法读取巡检配置 policy\.json/;
const parseError = /policy\.json 不是有效的 UTF-8 JSON/;
const shapeError = /policy\.json 的根必须是 JSON 对象/;
const rejectedFiles = [
  ['blank', Buffer.from(' \r\n\t'), parseError],
  ['truncated', json(persisted).subarray(0, -3), parseError],
  ['non-object array', json([persisted]), shapeError],
  ['null', json(null), shapeError],
  ['two BOMs', Buffer.concat([Buffer.from('\uFEFF'), withBom(persisted)]), parseError],
  ['invalid UTF-8 inside a string', Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]), parseError],
  ['UTF-16 export', Buffer.from('\uFEFF' + json(persisted).toString(), 'utf16le'), parseError],
];

for (const [label, bytes, error] of rejectedFiles) {
  test(`an existing ${label} policy is rejected without replacing its bytes`, async (t) => {
    const { file, configure, outcomes } = await fixture(t);
    fs.writeFileSync(file, bytes);
    await assertRejected(configure, {}, error);
    await assertRejected(configure, { policy: patch }, error);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(outcomes(), [false]);

    if (label === 'truncated') {
      fs.writeFileSync(file, json(persisted));
      const retry = await configure({ policy: patch });
      assert.equal(retry.isError, false);
      assert.deepEqual(retry.body.file, merged);
      assert.deepEqual(outcomes(), [false, true]);
    }
  });
}

test('a directory at the policy path cannot be reported as an absent config', async (t) => {
  const { file, configure, outcomes } = await fixture(t);
  fs.mkdirSync(file);
  const marker = path.join(file, 'keep');
  fs.writeFileSync(marker, 'existing bytes');
  await assertRejected(configure, {}, readError);
  await assertRejected(configure, { policy: patch }, readError);
  assert.equal(fs.statSync(file).isDirectory(), true);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'existing bytes');
  assert.deepEqual(outcomes(), [false]);
});

test('a writable but unreadable policy is not overwritten', async (t) => {
  const { file, configure, outcomes } = await fixture(t);
  const bytes = json(persisted);
  fs.writeFileSync(file, bytes, { mode: 0o200 });
  try {
    try {
      fs.accessSync(file, fs.constants.R_OK);
      t.skip('runner can read owner-write-only files');
      return;
    } catch (err) {
      assert.equal(err.code, 'EACCES');
    }
    await assertRejected(configure, {}, readError);
    await assertRejected(configure, { policy: patch }, readError);
    assert.deepEqual(outcomes(), [false]);
  } finally {
    fs.chmodSync(file, 0o600);
  }
  assert.deepEqual(fs.readFileSync(file), bytes);
});
