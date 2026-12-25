'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { createProxyServer, isLoopbackHost } = require('../src/gateway/miniapp-remote-proxy.js');
const { MiniMaxCDPTransport } = require('../src/gateway/cdp-transport.js');

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

function httpRequest(options, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('miniapp-remote-proxy hardening', () => {
  const servers = [];
  const sockets = [];
  after(async () => {
    for (const sock of sockets.splice(0)) {
      sock.destroy();
    }
    for (const s of servers.splice(0)) {
      await closeServer(s);
    }
  });

  it('isLoopbackHost recognizes loopback addresses and rejects wildcard/LAN', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackHost('[::ffff:127.0.0.1]'), true);
    assert.equal(isLoopbackHost('0:0:0:0:0:0:0:1'), true);
    assert.equal(isLoopbackHost('127.0.0.2'), true);
    assert.equal(isLoopbackHost(''), false);
    assert.equal(isLoopbackHost('::'), false);
    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(isLoopbackHost('192.168.1.10'), false);
  });

  it('refuses 0.0.0.0 without authToken', async () => {
    await assert.rejects(
      () => createProxyServer(0, '0.0.0.0', { authToken: '' }),
      /Refusing to bind MiniMax remote proxy on non-loopback host without MINIMAX_PROXY_TOKEN/
    );
  });

  it('enforces auth, strips proxy token, injects upstream token, and sanitizes errors', async () => {
    let lastUpstreamHeaders = null;
    let shouldFailDiscover = false;

    const upstream = await listenServer(http.createServer((req, res) => {
      lastUpstreamHeaders = req.headers;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    }));
    servers.push(upstream);
    const upstreamPort = upstream.address().port;

    const proxy = await createProxyServer(0, '127.0.0.1', {
      authToken: 'secret-tok',
      discover: async () => {
        if (shouldFailDiscover) throw new Error('sensitive internal cdp failure');
        return { port: upstreamPort, token: 'mavis-123' };
      },
    });
    servers.push(proxy);
    const proxyPort = proxy.address().port;

    const unauth = await httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: '/api/state',
      method: 'GET',
    });
    assert.equal(unauth.statusCode, 401);

    const wrong = await httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: '/api/state',
      method: 'GET',
      headers: { 'x-minimax-proxy-token': 'wrong-tok' },
    });
    assert.equal(wrong.statusCode, 401);

    const ok = await httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: '/api/state',
      method: 'GET',
      headers: {
        'x-minimax-proxy-token': 'secret-tok',
        Authorization: 'Bearer secret-tok',
      },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(lastUpstreamHeaders['x-mavis-miniapp-token'], 'mavis-123');
    assert.equal(lastUpstreamHeaders['x-minimax-proxy-token'], undefined);
    assert.equal(lastUpstreamHeaders.authorization, undefined);

    shouldFailDiscover = true;
    const unavailable = await httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: '/api/state',
      method: 'GET',
      headers: { Authorization: 'Bearer secret-tok' },
    });
    assert.equal(unavailable.statusCode, 503);
    assert.doesNotMatch(unavailable.body, /sensitive internal cdp failure/);
    assert.match(unavailable.body, /Upstream MiniMax Bot target unavailable/);
  });

  it('rejects unauthorized WS upgrades and proxies authenticated WS with initial head bytes', async () => {
    let receivedHead = null;
    const upstream = await listenServer(http.createServer());
    upstream.on('upgrade', (req, socket, head) => {
      sockets.push(socket);
      socket.on('end', () => socket.destroy());
      receivedHead = head;
      const key = req.headers['sec-websocket-key'] || '';
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      if (head && head.length) socket.write(head);
      socket.on('data', (chunk) => socket.write(chunk));
      socket.on('error', () => {});
    });
    servers.push(upstream);
    const upstreamPort = upstream.address().port;

    const proxy = await createProxyServer(0, '127.0.0.1', {
      authToken: 'secret-tok',
      discover: async () => ({ port: upstreamPort, token: 'mavis-ws' }),
    });
    servers.push(proxy);
    const proxyPort = proxy.address().port;

    // Unauthorized upgrade -> 401
    const unauthStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxyPort,
        path: '/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      });
      req.on('response', (res) => resolve(res.statusCode));
      req.on('error', reject);
      req.end();
    });
    assert.equal(unauthStatus, 401);

    // Authorized upgrade with initial head bytes sent immediately after HTTP upgrade headers
    const net = require('node:net');
    const echoed = await new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(
          'GET /ws HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${proxyPort}\r\n` +
          'Connection: Upgrade\r\n' +
          'Upgrade: websocket\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'x-minimax-proxy-token: secret-tok\r\n\r\n' +
          'INITIAL-HEAD'
        );
      });
      const chunks = [];
      sock.on('data', (chunk) => {
        chunks.push(chunk);
        const combined = Buffer.concat(chunks).toString('utf8');
        if (combined.includes('101 Switching Protocols') && combined.includes('INITIAL-HEAD')) {
          sock.write('FOLLOWUP-FRAME');
        }
        if (combined.includes('FOLLOWUP-FRAME')) {
          sock.destroy();
          resolve(combined);
        }
      });
      sock.on('error', reject);
    });
    assert.match(echoed, /101 Switching Protocols/);
    assert.match(echoed, /Upgrade: websocket/i);
    assert.ok(echoed.includes('INITIAL-HEAD'));
    assert.ok(echoed.includes('FOLLOWUP-FRAME'));
    assert.ok(Buffer.isBuffer(receivedHead));
  });

  it('returns 502 Bad Gateway and closes cleanly on non-101 upstream upgrade response', async () => {
    const upstream = await listenServer(http.createServer((req, res) => {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
    }));
    servers.push(upstream);
    const upstreamPort = upstream.address().port;

    const proxy = await createProxyServer(0, '127.0.0.1', {
      authToken: 'secret-tok',
      discover: async () => ({ port: upstreamPort, token: 'mavis-ws' }),
    });
    servers.push(proxy);
    const proxyPort = proxy.address().port;

    const net = require('node:net');
    const responseText = await new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(
          'GET /ws HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${proxyPort}\r\n` +
          'Connection: Upgrade\r\n' +
          'Upgrade: websocket\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'x-minimax-proxy-token: secret-tok\r\n\r\n'
        );
      });
      const chunks = [];
      sock.on('data', (chunk) => chunks.push(chunk));
      sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('error', reject);
    });
    assert.match(responseText, /HTTP\/1\.1 502 Bad Gateway/);
  });
});

describe('MiniMaxCDPTransport.probePort hardening', () => {
  const servers = [];
  after(async () => {
    for (const s of servers.splice(0)) {
      await closeServer(s);
    }
  });

  it('decodes multi-byte CJK JSON split across TCP chunks', async () => {
    const payload = Buffer.from(JSON.stringify([{ title: '中文测试对话标题' }]), 'utf8');
    const mid = Math.floor(payload.length / 2) + 1;
    const server = await listenServer(http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.write(payload.subarray(0, mid));
      setTimeout(() => {
        res.end(payload.subarray(mid));
      }, 15);
    }));
    servers.push(server);
    const port = server.address().port;

    const transport = new MiniMaxCDPTransport({ port });
    const result = await transport.probePort(port);
    assert.equal(result.ok, true);
    assert.equal(result.list[0].title, '中文测试对话标题');
  });

  it('rejects responses exceeding 4 MiB', async () => {
    const bigPayload = Buffer.alloc(4 * 1024 * 1024 + 1024, 'a');
    const server = await listenServer(http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(bigPayload);
    }));
    servers.push(server);
    const port = server.address().port;

    const transport = new MiniMaxCDPTransport({ port });
    const result = await transport.probePort(port);
    assert.equal(result.ok, false);
  });
});

describe('proxy hop-by-hop, CRLF, SSE, and 401 cache invalidation', () => {
  const servers = [];
  after(async () => {
    for (const s of servers.splice(0)) {
      await closeServer(s);
    }
  });

  it('strips hop-by-hop headers, sanitizes CRLF, sets SSE headers, and invalidates cached token on 401', async () => {
    let upstreamCall = 0;
    let discoverCalls = 0;

    const upstream = await listenServer(http.createServer((req, res) => {
      upstreamCall += 1;
      if (req.url === '/auth-check') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'token_expired' }));
        return;
      }
      if (req.url === '/sse') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          Connection: 'keep-alive, X-Secret-Hop',
          'X-Secret-Hop': 'should-drop',
          'Keep-Alive': 'timeout=5',
          'Transfer-Encoding': 'chunked',
          'X-Safe': 'ok-value',
        });
        res.write('data: hello\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ call: upstreamCall }));
    }));
    servers.push(upstream);
    const upstreamPort = upstream.address().port;

    const proxy = await createProxyServer(0, '127.0.0.1', {
      authToken: 'secret-tok',
      discover: async () => {
        discoverCalls += 1;
        return { port: upstreamPort, token: `tok-${discoverCalls}` };
      },
    });
    servers.push(proxy);
    const proxyPort = proxy.address().port;

    const sseRes = await httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: '/sse',
      method: 'GET',
      headers: { Authorization: 'Bearer secret-tok' },
    });
    assert.equal(sseRes.statusCode, 200);
    assert.equal(sseRes.headers['x-secret-hop'], undefined);
    assert.equal(sseRes.headers['keep-alive'], undefined);
    assert.match(sseRes.headers['cache-control'] || '', /no-cache/);
    assert.equal(sseRes.headers['x-accel-buffering'], 'no');
    assert.ok(!String(sseRes.headers['x-safe'] || '').includes('\r'));
    assert.ok(!String(sseRes.headers['x-safe'] || '').includes('\n'));

    const unauthUpstream = await httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: '/auth-check',
      method: 'GET',
      headers: { Authorization: 'Bearer secret-tok' },
    });
    assert.equal(unauthUpstream.statusCode, 401);

    const afterRefresh = await httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: '/after',
      method: 'GET',
      headers: { Authorization: 'Bearer secret-tok' },
    });
    assert.equal(afterRefresh.statusCode, 200);
    assert.ok(discoverCalls >= 2, `expected cache invalidation to trigger re-discovery, got ${discoverCalls}`);
  });
});
