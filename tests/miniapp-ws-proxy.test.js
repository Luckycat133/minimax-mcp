'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test, describe } = require('node:test');

const { attachUpgradeProxy } = require('../src/gateway/miniapp-ws-proxy');

class MockSocket extends PassThrough {
  constructor() {
    super();
    this.written = '';
    this.destroyed = false;
  }

  write(chunk, ...args) {
    this.written += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    return super.write(chunk, ...args);
  }

  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

describe('attachUpgradeProxy', () => {
  test('rejects unauthorized upgrade with 401', async () => {
    const server = new EventEmitter();
    attachUpgradeProxy(server, {
      authToken: 'secret',
      isAuthorized: () => ({ ok: false }),
      discover: async () => ({ port: 1, token: 't', generation: 1 }),
      sanitizeProxyHeaders: (h) => h,
      sanitizeUpgradeResponseHeaders: () => [],
      invalidateCache: () => {},
    });

    const socket = new MockSocket();
    server.emit('upgrade', { url: '/ws', method: 'GET', headers: {} }, socket, Buffer.alloc(0));
    await new Promise((r) => setImmediate(r));

    assert.match(socket.written, /^HTTP\/1\.1 401 Unauthorized/);
    assert.equal(socket.destroyed, true);
  });

  test('returns 503 when upstream discovery fails', async () => {
    const server = new EventEmitter();
    attachUpgradeProxy(server, {
      authToken: 'secret',
      isAuthorized: () => ({ ok: true, source: 'header' }),
      discover: async () => { throw new Error('discovery down'); },
      sanitizeProxyHeaders: (h) => h,
      sanitizeUpgradeResponseHeaders: () => [],
      invalidateCache: () => {},
    });

    const socket = new MockSocket();
    server.emit('upgrade', { url: '/ws', method: 'GET', headers: {} }, socket, Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 10));

    assert.match(socket.written, /^HTTP\/1\.1 503 Service Unavailable/);
    assert.equal(socket.destroyed, true);
  });

  test('proxies 101 upgrade against local http server', async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(426);
      res.end();
    });
    upstream.on('upgrade', (req, socket) => {
      assert.equal(req.headers['x-mavis-miniapp-token'], 'up-tok');
      socket.on('error', () => {});
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = upstream.address().port;

    try {
      const server = new EventEmitter();
      attachUpgradeProxy(server, {
        authToken: 'auth-tok',
        isAuthorized: () => ({ ok: true, source: 'header' }),
        discover: async () => ({ port, token: 'up-tok', generation: 7 }),
        sanitizeProxyHeaders: (h) => ({ ...h }),
        sanitizeUpgradeResponseHeaders: () => ['Sec-WebSocket-Accept: abc'],
        invalidateCache: () => {},
      });

      const clientSocket = new MockSocket();
      const req = { url: '/ws', method: 'GET', headers: { connection: 'Upgrade', upgrade: 'websocket' } };
      server.emit('upgrade', req, clientSocket, Buffer.from('hello'));

      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.match(clientSocket.written, /HTTP\/1\.1 101 Switching Protocols/);
      assert.match(clientSocket.written, /Sec-WebSocket-Accept: abc/);
      assert.match(clientSocket.written, /hello/);
      clientSocket.destroy();
    } finally {
      upstream.close();
    }
  });
});
