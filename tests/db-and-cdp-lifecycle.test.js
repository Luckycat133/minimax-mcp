'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dbCore = require('../src/gateway/db-core.js');
const { MiniMaxCDPTransport } = require('../src/gateway/cdp-transport.js');

class FakeWebSocket {
  static OPEN = 1;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.closed = false;
    this.sent = [];
    this._listeners = new Map();
    this.onopen = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, fn) {
    const set = this._listeners.get(type) || new Set();
    set.add(fn);
    this._listeners.set(type, set);
  }

  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (set) set.delete(fn);
  }

  listenerCount(type) {
    return this._listeners.get(type)?.size || 0;
  }

  emit(type, event = {}) {
    const set = this._listeners.get(type);
    if (set) {
      for (const fn of [...set]) fn(event);
    }
  }

  open() {
    if (this.closed) return;
    this.readyState = FakeWebSocket.OPEN;
    if (typeof this.onopen === 'function') this.onopen();
  }

  send(payload) {
    if (this.closed) throw new Error('socket closed');
    this.sent.push(payload);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    if (typeof this.onclose === 'function') this.onclose();
    this.emit('close', {});
  }
}

describe('db-core SQLite lexical parameter binding & NUL safety', () => {
  const tmpDirs = [];
  after(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encodes embedded NUL bytes without literal NUL in SQL text', () => {
    const sqlLit = dbCore.literal("hello'world\0tail");
    assert.equal(sqlLit.includes('\0'), false);
    assert.equal(sqlLit, "'hello''world' || char(0) || 'tail'");
  });

  it('skips ? inside quotes, identifiers, and SQL comments while binding real placeholders', () => {
    const sql = [
      'SELECT "col?name", `tbl?alias`, [br?id], \'lit?val\'\'?\' -- why?comment',
      '/* block?comment */ FROM items WHERE a = ? AND b = ?',
    ].join('\n');
    const rendered = dbCore.inlineParams(sql, ['alpha', 42]);
    assert.match(rendered, /"col\?name"/);
    assert.match(rendered, /`tbl\?alias`/);
    assert.match(rendered, /\[br\?id\]/);
    assert.match(rendered, /-- why\?comment/);
    assert.match(rendered, /\/\* block\?comment \*\//);
    assert.match(rendered, /WHERE a = 'alpha' AND b = 42$/);
  });

  it('rethrows ERR_SQL_PARAM from optionalCount while returning 0 on missing DB/table', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-dbcore-'));
    tmpDirs.push(work);
    const missingDb = path.join(work, 'missing.sqlite');
    const fakeDb = path.join(work, 'fake.sqlite');
    const fakeSqlite = path.join(work, 'fake-sqlite.js');
    fs.writeFileSync(fakeDb, 'stub');
    fs.writeFileSync(
      fakeSqlite,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const sql = args[args.length - 1] || '';
if (sql.includes('auto_resume_missing')) {
  process.stderr.write('Error: no such table: auto_resume_missing\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify([{ echoed: sql }]));
`,
      { mode: 0o755 }
    );

    const runChild = (code, envOverrides) => spawnSync(
      process.execPath,
      ['-e', code],
      {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, ...envOverrides },
        encoding: 'utf8',
      }
    );

    // 1. Missing DB degrades optionalCount to 0
    const resMissing = runChild(
      `const db = require('./src/gateway/db-core.js');
       process.stdout.write(String(db.optionalCount('SELECT count(*) AS n FROM t WHERE x = ?', [1])));`,
      { MINIMAX_DB_PATH: missingDb, MINIMAX_SQLITE_BIN: fakeSqlite }
    );
    assert.equal(resMissing.status, 0);
    assert.equal(resMissing.stdout, '0');

    // 2. Placeholder mismatch rethrows ERR_SQL_PARAM even through optionalCount
    const resParamErr = runChild(
      `const db = require('./src/gateway/db-core.js');
       try {
         db.optionalCount('SELECT count(*) AS n FROM t WHERE x = ?', []);
         process.exit(2);
       } catch (e) {
         process.stdout.write(e.code || 'NO_CODE');
       }`,
      { MINIMAX_DB_PATH: fakeDb, MINIMAX_SQLITE_BIN: fakeSqlite }
    );
    assert.equal(resParamErr.status, 0);
    assert.equal(resParamErr.stdout, 'ERR_SQL_PARAM');

    // 3. Embedded NUL parameter passes cleanly through execFileSync argv without ERR_INVALID_ARG_VALUE
    const resNul = runChild(
      `const db = require('./src/gateway/db-core.js');
       const rows = db.query('SELECT ? AS v', ['pre\\0post']);
       process.stdout.write(rows[0].echoed);`,
      { MINIMAX_DB_PATH: fakeDb, MINIMAX_SQLITE_BIN: fakeSqlite }
    );
    assert.equal(resNul.status, 0);
    assert.match(resNul.stdout, /char\(0\)/);
  });

  it('coerces nullish and numeric inputs safely in escapeLike', () => {
    assert.equal(dbCore.escapeLike(null), '');
    assert.equal(dbCore.escapeLike(undefined), '');
    assert.equal(dbCore.escapeLike('100%_\\ok'), '100\\%\\_\\\\ok');
  });
});

describe('MiniMaxCDPTransport epoch cancellation, status guard, and listener cleanup', () => {
  const servers = [];
  after(async () => {
    for (const s of servers.splice(0)) {
      await new Promise((resolve) => s.close(() => resolve()));
    }
  });

  it('rejects non-200 /json/list HTTP responses even when body is a JSON array', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', url: 'https://example.com/archon' }]));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = server.address().port;

    const transport = new MiniMaxCDPTransport({ port, ports: [port] });
    const probe = await transport.probePort(port);
    assert.equal(probe.ok, false);
    assert.equal(probe.statusCode, 500);
  });

  it('aborts in-flight handshake when close() is called before onopen and leaves _ws null', async () => {
    FakeWebSocket.instances.length = 0;
    const transport = new MiniMaxCDPTransport({ WebSocket: FakeWebSocket, timeoutMs: 1000 });
    transport.discover = async () => ({
      ok: true,
      port: 9223,
      target: { id: 't1', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/t1' },
    });

    const pending = transport.connect();
    await new Promise((r) => setImmediate(r));
    assert.equal(FakeWebSocket.instances.length, 1);
    const sock = FakeWebSocket.instances[0];

    transport.close();
    assert.equal(sock.closed, true);
    await assert.rejects(pending, /closed before open|closed during/);
    assert.equal(transport._ws, null);
  });

  it('decodes Uint8Array frames, ignores unrelated notifications, and detaches listeners on completion', async () => {
    FakeWebSocket.instances.length = 0;
    const transport = new MiniMaxCDPTransport({ WebSocket: FakeWebSocket, timeoutMs: 1000 });
    transport.discover = async () => ({
      ok: true,
      port: 9223,
      target: { id: 't2', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/t2' },
    });

    const connectPromise = transport.connect();
    await new Promise((r) => setImmediate(r));
    const sock = FakeWebSocket.instances[0];
    sock.open();
    await connectPromise;

    const rpcPromise = transport.evaluate('1 + 1');
    await new Promise((r) => setImmediate(r));
    assert.equal(sock.listenerCount('message'), 1);
    assert.equal(sock.listenerCount('close'), 1);
    assert.equal(sock.listenerCount('error'), 1);

    const sentMsg = JSON.parse(sock.sent[0]);
    // Unrelated broadcast event must be ignored
    sock.emit('message', { data: JSON.stringify({ method: 'Runtime.consoleAPICalled', params: {} }) });
    // Binary/Uint8Array response for our id
    const replyBytes = new Uint8Array(Buffer.from(JSON.stringify({
      id: sentMsg.id,
      result: { result: { value: 2 } },
    }), 'utf8'));
    sock.emit('message', { data: replyBytes });

    const value = await rpcPromise;
    assert.equal(value, 2);
    assert.equal(sock.listenerCount('message'), 0);
    assert.equal(sock.listenerCount('close'), 0);
    assert.equal(sock.listenerCount('error'), 0);
    transport.close();
  });
});
