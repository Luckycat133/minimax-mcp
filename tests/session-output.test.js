'use strict';

// Exercise the public stdio boundary against an isolated database, never the app DB.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { connect } = require('../scripts/stdio-client');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-session-output-'));
  const dbPath = path.join(root, 'fixture.sqlite');
  const sid = 'fixture-session';
  const long = '中文🙂abc'.repeat(10000);
  const thinking = '思考🙂'.repeat(3000);
  const contents = ['short', long, '🙂'.repeat(4000), 'x'.repeat(3999) + '🙂end'];
  const quote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  const sql = [
    'create table local_runtime_sessions(session_id text);',
    'create table local_runtime_message_rows(id integer primary key, session_id text, role text, created_at_ms integer, data_json text);',
    `insert into local_runtime_sessions values (${quote(sid)});`,
    ...contents.map((content, i) => `insert into local_runtime_message_rows values (${i + 1},${quote(sid)},'assistant',${1000 + i},${quote(JSON.stringify({ msg_content: content, thinking_content: thinking }))});`),
  ].join('\n');
  let client;
  try {
    execFileSync('sqlite3', [dbPath], { input: sql });
    client = await connect({ env: { ...process.env, MINIMAX_DB_PATH: dbPath, MINIMAX_MCP_HOME: root } });
    const call = async (args) => {
      const response = await client.call('minimax_session', args);
      assert.equal(response.isError, false, response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    const page = await call({ sessionId: sid, limit: 4 });
    assert.deepEqual(page.messages.map((m) => m.id), [1, 2, 3, 4]);
    assert.equal(page.oldestId, 1);
    assert.equal(page.hasMore, false);
    assert.equal(page.messages[0].content, 'short');
    assert.equal(page.messages[0].contentTruncated, undefined);
    assert.equal(page.messages[1].contentChars, 60000);
    assert.equal(page.messages[1].contentTruncated, true);
    assert.equal([...page.messages[1].content].length, 4000);
    assert.equal(page.messages[2].content, contents[2]);
    assert.equal(page.messages[2].contentTruncated, undefined);
    assert.equal(page.messages[3].content, 'x'.repeat(3999) + '🙂');
    assert.ok(page.messages.every((m) => !Object.hasOwn(m, 'thinking')));

    const full = await call({ sessionId: sid, limit: 1, before: 3, maxChars: 0, includeThinking: true });
    assert.equal(full.messages[0].id, 2);
    assert.equal(full.messages[0].content, long);
    assert.equal(full.messages[0].thinking, thinking);
    assert.equal(full.messages[0].contentTruncated, undefined);
    const preview = await call({ sessionId: sid, limit: 1, before: 3, maxChars: 7, includeThinking: true });
    assert.equal(preview.messages[0].content, [...long].slice(0, 7).join(''));
    assert.equal(preview.messages[0].thinking, [...thinking].slice(0, 7).join(''));
    assert.equal(preview.messages[0].thinkingChars, 9000);
    assert.equal(preview.messages[0].thinkingTruncated, true);

    const seen = [];
    let before;
    do {
      const current = await call({ sessionId: sid, limit: 2, before });
      seen.unshift(...current.messages.map((m) => m.id));
      before = current.hasMore ? current.oldestId : null;
    } while (before !== null);
    assert.deepEqual(seen, [1, 2, 3, 4]);
    const samples = await call({ limit: 1, perSession: 4 });
    assert.equal(samples.sessions[0].latest[1].contentTruncated, true);
    const fullSamples = await call({ limit: 1, perSession: 4, maxChars: 0 });
    assert.equal(fullSamples.sessions[0].latest[1].content, long);
    for (const maxChars of [-1, 1.5, '4000', null]) {
      const invalid = await client.call('minimax_session', { sessionId: sid, maxChars });
      assert.equal(invalid.isError, true);
    }
    const fullPage = await call({ sessionId: sid, limit: 4, maxChars: 0 });
    // An unrequested field must not exhaust sqlite3's 32 MiB stdout budget.
    // Seed the large value inside SQLite so the fixture does not need a giant argv.
    const hiddenThinkingBytes = 34 * 1024 * 1024;
    execFileSync('sqlite3', [dbPath,
      "update local_runtime_message_rows set data_json = json_set(data_json, '$.thinking_content', " +
      "replace(hex(zeroblob(17 * 1024 * 1024)), '0', 'x')) where id = 4",
    ]);
    const hiddenThinkingPage = await call({ sessionId: sid, limit: 4 });
    assert.deepEqual(hiddenThinkingPage, page);
    assert.deepEqual(await call({ sessionId: sid, limit: 4, includeThinking: false }), page);
    assert.deepEqual(await call({ sessionId: sid, limit: 4, maxChars: 0 }), fullPage);
    assert.deepEqual(await call({ limit: 1, perSession: 4 }), samples);
    const newest = await call({ sessionId: sid, limit: 1 });
    assert.deepEqual(newest.messages, [page.messages[3]]);
    assert.equal(newest.oldestId, 4);
    assert.equal(newest.hasMore, true);
    const prior = await call({ sessionId: sid, limit: 1, before: newest.oldestId });
    assert.deepEqual(prior.messages, [page.messages[2]]);
    assert.equal(prior.oldestId, 3);
    assert.equal(prior.hasMore, true);
    // Explicitly requested thinking still uses the existing full/preview contracts.
    assert.deepEqual(await call({ sessionId: sid, limit: 1, before: 3, maxChars: 0, includeThinking: true }), full);
    assert.deepEqual(await call({ sessionId: sid, limit: 1, before: 3, maxChars: 7, includeThinking: true }), preview);
    // Older rows can contain very large values. They witness hasMore but are not
    // part of the requested page, even if full content and thinking were requested.
    execFileSync('sqlite3', [dbPath,
      "insert into local_runtime_message_rows values (5,'fixture-session','assistant',1005," +
      "'{\"msg_content\":\"latest small reply\",\"thinking_content\":\"short note\"}')",
    ]);
    for (const before of [undefined, 6]) {
      const small = await call({ sessionId: sid, limit: 1, before, maxChars: 0, includeThinking: true });
      assert.deepEqual(small.messages.map(m => [m.id, m.content, m.thinking]), [[5, 'latest small reply', 'short note']]);
      assert.equal(small.oldestId, 5);
      assert.equal(small.hasMore, true);
    }
    // Even a requested message can be larger than sqlite3's stdout limit.
    // Its bounded public preview must not download the full text first.
    execFileSync('sqlite3', [dbPath,
      "update local_runtime_message_rows set data_json = json_object('msg_content'," +
      "'🙂甲' || replace(hex(zeroblob(17 * 1024 * 1024)), '0', 'z'), " +
      "'tool_calls',json_array(json_object('tool_name','fixture'))) where id = 5",
    ]);
    const bounded = await call({ sessionId: sid, limit: 1, maxChars: 3 });
    assert.equal(bounded.messages[0].content, '🙂甲z');
    assert.equal(bounded.messages[0].contentChars, 34 * 1024 * 1024 + 2);
    assert.equal(bounded.messages[0].contentTruncated, true);
    assert.deepEqual(bounded.messages[0].tools, ['fixture']);
    assert.equal(bounded.hasMore, true);
    const nulText = '文🙂\u0000尾';
    const nulThinking = '\u0000甲𠀀';
    execFileSync('sqlite3', [dbPath], { input:
      `update local_runtime_message_rows set data_json = ${quote(JSON.stringify({
        msg_content: nulText, thinking_content: nulThinking,
      }))} where id = 5;`,
    });
    const readNul = async maxChars => (await call({
      sessionId: sid, limit: 1, maxChars, includeThinking: true,
    })).messages[0];
    const nulPreview = await readNul(3);
    assert.equal(nulPreview.content, '文🙂\u0000');
    assert.equal(nulPreview.contentChars, 4);
    assert.equal(nulPreview.contentTruncated, true);
    assert.equal(nulPreview.thinking, nulThinking);
    assert.equal(nulPreview.thinkingTruncated, undefined);
    const nulLeading = await readNul(1);
    assert.equal(nulLeading.thinking, '\u0000');
    assert.equal(nulLeading.thinkingChars, 3);
    assert.equal(nulLeading.thinkingTruncated, true);
    const nulFull = await readNul(0);
    assert.equal(nulFull.content, nulText);
    assert.equal(nulFull.thinking, nulThinking);
    assert.equal(nulFull.contentTruncated, undefined);
    console.log(JSON.stringify({ passed: true, fixture: '4 mixed Unicode messages',
      fullBytes: Buffer.byteLength(JSON.stringify(fullPage)), defaultBytes: Buffer.byteLength(JSON.stringify(page)),
      hiddenThinkingBytes, hiddenThinkingResponseBytes: Buffer.byteLength(JSON.stringify(hiddenThinkingPage)),
    }));
  } finally {
    client?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
