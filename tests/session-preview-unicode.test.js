'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { connect } = require('../scripts/stdio-client');
const { compactText, clip, extractFocusSnippet } = require('../src/gateway/db-core');

test('preview helpers omit an entire surrogate pair at the boundary and keep adjacent text', () => {
  assert.equal(compactText('  外   字🙂尾  ', 4), '外 字');
  assert.equal(compactText('  外   字🙂尾  ', 5), '外 字🙂');
  assert.equal(clip('ASCII preview', 5), 'ASCII…');
  assert.equal(clip('合🙂', 3), '合🙂');
  assert.equal(extractFocusSnippet('文'.repeat(79) + '🙂 很长但无查询命中', 'absent', 80),
    '文'.repeat(79) + '…');
});

test('minimax_session lists and searches valid Unicode previews over actual stdio', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-unicode-preview-'));
  const sqlite = process.env.MINIMAX_SQLITE_BIN || 'sqlite3';
  const dbPath = path.join(root, 'fixture.sqlite');
  let client;
  t.after(() => {
    client?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const q = value => "'" + String(value).replace(/'/g, "''") + "'";
  const sessions = [
    ['split-pair', '边界预览', '字'.repeat(89) + '🙂尾'],
    ['complete-pair', '完整表情', '字'.repeat(88) + '🙂尾'],
    ['focused', '焦点 Needle', '前'.repeat(79) + '🦊 跟随 Needle ' + '后'.repeat(90)],
  ];
  execFileSync(sqlite, [dbPath], { input: [
    'create table local_runtime_sessions(session_id text, title text, status text, updated_at_ms integer, archived integer);',
    'create table local_runtime_message_rows(id integer primary key, session_id text, role text, created_at_ms integer, data_json text);',
    ...sessions.flatMap(([sid, title, content], index) => [
      "insert into local_runtime_sessions values (" + [q(sid), q(title), "'idle'", 1000 + index, 0].join(',') + ');',
      "insert into local_runtime_message_rows values (" +
        [index + 1, q(sid), "'user'", 1000 + index, q(JSON.stringify({ msg_content: content }))].join(',') + ');',
    ]),
  ].join('\n') });
  const before = fs.readFileSync(dbPath);
  client = await connect({ env: { ...process.env, HOME: root, MINIMAX_DB_PATH: dbPath,
    MINIMAX_MCP_HOME: root, MINIMAX_SQLITE_BIN: sqlite } });
  const call = async args => {
    const reply = await client.call('minimax_session', args);
    assert.equal(reply.isError, false, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const list = await call({ action: 'list', limit: 3 });
  const preview = id => list.sessions.find(s => s.sessionId === id).firstUserMessage;
  assert.equal(preview('split-pair'), '字'.repeat(89) + '…');
  assert.equal(preview('complete-pair'), '字'.repeat(88) + '🙂…');
  assert.ok(list.sessions.every(s => s.firstUserMessage.isWellFormed()));
  const full = await call({ sessionId: 'split-pair', maxChars: 0 });
  assert.equal(full.messages[0].content, sessions[0][2]);
  const focus = await call({ query: 'needle', limit: 3 });
  const hit = focus.hits.find(entry => entry.sessionId === 'focused' && entry.kind === 'message');
  assert.match(hit.snippet, /Needle/);
  assert.ok(hit.snippet.isWellFormed());
  assert.deepEqual(fs.readFileSync(dbPath), before);
});
