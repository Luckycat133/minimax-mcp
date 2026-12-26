'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StdioLineDecoder, MAX_BATCH_SIZE } = require('../src/mcp/stdio-server');

test('StdioLineDecoder preserves 3-byte CJK and 4-byte emoji UTF-8 split across chunks', () => {
  const lines = [];
  const decoder = new StdioLineDecoder({ onLine: (line) => lines.push(line) });

  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', text: '中文测试🚀🎉' });
  const buf = Buffer.from(`${payload}\n`, 'utf8');

  // Split into 1-byte and 2-byte slices to force mid-character boundaries.
  for (let i = 0; i < buf.length; i += 2) {
    decoder.push(buf.subarray(i, i + 2));
  }
  decoder.flush();

  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.text, '中文测试🚀🎉');
});

test('StdioLineDecoder rejects multi-chunk oversized lines, drains to newline, and recovers', () => {
  const lines = [];
  let errors = 0;
  const decoder = new StdioLineDecoder({
    maxLineBytes: 64,
    onLine: (line) => lines.push(line),
    onError: () => { errors += 1; },
  });

  decoder.push(Buffer.from('{"jsonrpc":"2.0","pad":"' + 'x'.repeat(80)));
  decoder.push(Buffer.from('y'.repeat(80)));
  decoder.push(Buffer.from('"}'));
  decoder.push(Buffer.from('\n'));

  const valid = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
  decoder.push(Buffer.from(`${valid}\n`, 'utf8'));
  decoder.flush();

  assert.equal(errors, 1);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { jsonrpc: '2.0', id: 2, method: 'ping' });
});

test('StdioLineDecoder strips trailing CR on CRLF frames including split CR/LF chunks', () => {
  const lines = [];
  const decoder = new StdioLineDecoder({ onLine: (line) => lines.push(line) });

  decoder.push(Buffer.from('{"id":1}\r\n{"id":2}\r'));
  decoder.push(Buffer.from('\n'));
  decoder.flush();

  assert.deepEqual(lines, ['{"id":1}', '{"id":2}']);
});

test('stdio server rejects oversized JSON-RPC batch (> MAX_BATCH_SIZE) with -32600', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const repoRoot = path.resolve(__dirname, '..');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-stdio-'));
  try {
    const child = spawn(process.execPath, [path.join(repoRoot, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MINIMAX_MCP_HOME: tmpHome, MINIMAX_DB_PATH: path.join(tmpHome, 'unused.sqlite') },
    });

    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });

    const oversizedBatch = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'ping',
    }));
    child.stdin.write(`${JSON.stringify(oversizedBatch)}\n`);
    child.stdin.end();

    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exitCode, 0);

    const responses = stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(responses.length, 1);
    assert.equal(responses[0].error.code, -32600);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('stdio server supports tasks/* methods when experimental tasks capability is negotiated', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-tasks-rpc-'));
  try {
    const child = spawn(process.execPath, [path.join(repoRoot, 'mcp-server.js')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MINIMAX_MCP_HOME: tmpHome, MINIMAX_DB_PATH: path.join(tmpHome, 'unused.sqlite') },
    });

    const lines = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const p of parts) {
        if (p.trim()) lines.push(JSON.parse(p));
      }
    });

    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: { experimental: { 'io.modelcontextprotocol/tasks': {} } },
      },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tasks/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { taskId: 'missing-id' } });
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 999 } });
    child.stdin.end();

    const exitCode = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exitCode, 0);

    const byId = new Map(lines.filter((m) => m.id !== undefined).map((m) => [m.id, m]));
    assert.ok(byId.get(1)?.result?.capabilities?.experimental?.['io.modelcontextprotocol/tasks']);
    assert.deepEqual(byId.get(2)?.result, { tasks: [] });
    assert.equal(byId.get(3)?.error?.code, -32001);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
