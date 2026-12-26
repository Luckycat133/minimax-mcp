'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { checkinViaHeadless } = require('../scripts/auto-checkin');
const { planCheckin, prepareCheckin, loadPrepared } = require('../scripts/install-checkin-agent');

const quiet = () => {};
const status = (value) => ({ data: { days: [{ is_today: true, day_no: 2, points: 400, status: value }] } });

test('claimed and status-only checks never POST; a claim gets its own deadline', async () => {
  for (const [dayStatus, statusOnly, expectedPosts] of [[3, false, 0], [2, true, 0], [2, false, 1]]) {
    const calls = [];
    const result = await checkinViaHeadless('fixture-token', { statusOnly, logFn: quiet,
      fetchImpl: async (url, init) => {
        calls.push({ url, ...init });
        assert.ok(init.signal instanceof AbortSignal);
        return Response.json(init.method === 'POST' ? { data: { points: 400, day_no: 2 } } : status(dayStatus));
      },
    });
    assert.equal(result.ok, true);
    assert.equal(calls.filter((x) => x.method === 'POST').length, expectedPosts);
    if (expectedPosts) assert.notEqual(calls[0].signal, calls[1].signal);
  }
});

test('headless GET, POST and response-body stalls have bounded network waits', async () => {
  for (const stalled of ['GET', 'POST', 'BODY']) {
    const received = [];
    const server = http.createServer((req, res) => {
      received.push(req.method);
      if (req.method === stalled) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (stalled === 'BODY') { res.write('{"data":'); return; }
      res.end(JSON.stringify(status(2)));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      await assert.rejects(checkinViaHeadless('fixture-token', {
        timeoutMs: 100, logFn: quiet,
        fetchImpl: (url, init) => fetch(new URL(new URL(url).pathname, origin), init),
      }), (error) => ['AbortError', 'TimeoutError'].includes(error.name));
      assert.equal(received.filter((method) => method === 'POST').length, stalled === 'POST' ? 1 : 0);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-checkin-test-'));
  const home = path.join(root, 'home & fixture');
  const sourceRoot = path.join(root, 'Documents', 'source');
  fs.mkdirSync(sourceRoot, { recursive: true });
  const repository = path.join(__dirname, '..');
  for (const file of ['scripts/auto-checkin.js', 'src/gateway/cdp.js', 'src/gateway/cdp-transport.js', 'src/gateway/cdp-scripts.js', 'src/gateway/quota.js', 'package.json']) {
    fs.mkdirSync(path.dirname(path.join(sourceRoot, file)), { recursive: true });
    fs.copyFileSync(path.join(repository, file), path.join(sourceRoot, file));
  }
  return { root, home, sourceRoot, nodePath: process.execPath };
}

test('prepared runtime boots without its Documents source and verifies source hashes', () => {
  const options = fixture();
  try {
    const dry = planCheckin(options);
    assert.equal(fs.existsSync(dry.runtimeDir), false);
    const prepared = prepareCheckin(options);
    assert.ok(prepared.entryPath.startsWith(path.join(options.home, '.local/share/')));
    assert.ok(!prepared.entryPath.includes('/Documents/'));
    const provenance = JSON.parse(fs.readFileSync(path.join(prepared.runtimeDir, 'provenance.json'), 'utf8'));
    for (const file of provenance.files) {
      const actual = fs.readFileSync(path.join(prepared.runtimeDir, file.path));
      assert.equal(createHash('sha256').update(actual).digest('hex'), file.sha256);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(prepared.runtimeDir, 'package.json'), 'utf8')).type, 'commonjs');
    assert.equal(prepareCheckin(options).runtimeDir, prepared.runtimeDir);
    assert.equal(fs.existsSync(prepared.plistPath), false); // Preparing does not install/load.
    assert.ok(prepared.plist.includes('home &amp; fixture'));
    assert.ok(prepared.plist.includes('<integer>7200</integer>'));
    fs.rmSync(path.join(options.root, 'Documents'), { recursive: true, force: true });
    const output = execFileSync(process.execPath, ['-e',
      "global.fetch=()=>{throw new Error('Network forbidden in bootstrap fixture')};require(process.argv[1]);require(process.argv[2]);process.stdout.write('booted')",
      prepared.entryPath, path.join(prepared.runtimeDir, 'src/gateway/quota.js')], { encoding: 'utf8', cwd: prepared.runtimeDir, timeout: 5000 });
    assert.equal(output, 'booted');
  } finally { fs.rmSync(options.root, { recursive: true, force: true }); }
});

test('prepared launchd plist passes macOS plutil lint', {
  skip: process.platform !== 'darwin' ? 'requires macOS plutil' : false,
}, () => {
  const options = fixture();
  try {
    const prepared = prepareCheckin(options);
    execFileSync('plutil', ['-lint', prepared.candidatePath], { stdio: 'pipe' });
  } finally { fs.rmSync(options.root, { recursive: true, force: true }); }
});

test('loaded jobs are never booted out or overwritten by the installer', () => {
  const options = fixture();
  try {
    const prepared = prepareCheckin(options);
    fs.mkdirSync(path.dirname(prepared.plistPath), { recursive: true });
    fs.writeFileSync(prepared.plistPath, 'previous-definition');
    const calls = [];
    assert.throws(() => loadPrepared(prepared, { uid: 12345, run: (_cmd, args) => { calls.push(args); return 'state = waiting'; } }), /CHECKIN_ALREADY_LOADED/);
    assert.equal(fs.readFileSync(prepared.plistPath, 'utf8'), 'previous-definition');
    assert.deepEqual(calls, [['print', 'gui/12345/com.minimax.daily-checkin']]);
  } finally { fs.rmSync(options.root, { recursive: true, force: true }); }
});

test('failed bootstrap restores the prior definition without stopping services', () => {
  const options = fixture();
  try {
    const prepared = prepareCheckin(options);
    fs.mkdirSync(path.dirname(prepared.plistPath), { recursive: true });
    fs.writeFileSync(prepared.plistPath, 'previous-definition');
    const calls = [];
    assert.throws(() => loadPrepared(prepared, { uid: 12345, run: (_cmd, args) => {
      calls.push(args);
      const error = new Error('fixture failure');
      if (args[0] === 'print') error.stderr = 'Could not find service';
      throw error;
    } }), /CHECKIN_LOAD_UNVERIFIED/);
    assert.equal(fs.readFileSync(prepared.plistPath, 'utf8'), 'previous-definition');
    assert.deepEqual(calls.map((args) => args[0]), ['print', 'bootstrap']);
  } finally { fs.rmSync(options.root, { recursive: true, force: true }); }
});

test('explicit loading of an absent job uses the prepared runtime and verifies launchd', () => {
  const options = fixture();
  try {
    const prepared = prepareCheckin(options);
    const calls = [];
    const result = loadPrepared(prepared, { uid: 12345, run: (_cmd, args) => {
      calls.push(args);
      if (calls.length === 1) throw Object.assign(new Error('fixture absent'), { stderr: 'Could not find service' });
      return 'state = waiting';
    } });
    assert.equal(result.loaded, true);
    assert.deepEqual(calls.map((args) => args[0]), ['print', 'bootstrap', 'print']);
    const plist = fs.readFileSync(prepared.plistPath, 'utf8');
    assert.ok(!plist.includes('/Documents/'));
    assert.ok(plist.includes('<key>WorkingDirectory</key>'));
    assert.ok(plist.includes('<key>RunAtLoad</key><true/>'));
  } finally { fs.rmSync(options.root, { recursive: true, force: true }); }
});
