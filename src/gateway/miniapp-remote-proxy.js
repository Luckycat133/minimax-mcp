'use strict';

/**
 * MiniMax Bot Remote Access Gateway
 *
 * Transparent reverse proxy that automatically discovers the running MiniMax Bot
 * Mini App instance, retrieves the dynamic loopback authentication token from the
 * Electron host via CDP, and proxies HTTP & SSE requests to allow remote access
 * from LAN (phones/tablets) and remote tunnels.
 */

const crypto = require('node:crypto');
const http = require('node:http');

const IPV4_LOOPBACK_RE = /^127\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_LOOPBACK_SET = new Set(['::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']);

let cachedPort = null;
let cachedToken = null;
let lastDiscoveryAt = 0;
let discoveryPromise = null;

function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return false;
  let normalized = host.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized === 'localhost' || IPV6_LOOPBACK_SET.has(normalized)) {
    return true;
  }
  return IPV4_LOOPBACK_RE.test(normalized);
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function firstHeaderValue(value) {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0] : '';
  }
  return typeof value === 'string' ? value : '';
}

function parseBearerToken(authHeader) {
  const raw = firstHeaderValue(authHeader).trim();
  if (!raw) return null;
  const parts = raw.split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer' || !parts[1]) {
    return { malformed: true, token: '' };
  }
  return { malformed: false, token: parts[1] };
}

function extractAuthToken(req) {
  const headerToken = firstHeaderValue(req.headers['x-minimax-proxy-token']);
  if (headerToken.length > 0) {
    return { token: headerToken, source: 'header', malformed: false };
  }
  if (req.headers.authorization !== undefined) {
    const parsed = parseBearerToken(req.headers.authorization);
    if (parsed && !parsed.malformed) {
      return { token: parsed.token, source: 'bearer', malformed: false };
    }
    return { token: '', source: 'bearer', malformed: true };
  }
  return { token: '', source: null, malformed: false };
}

function sanitizeProxyHeaders(headers, authToken, authSource = null) {
  const next = { ...headers };
  delete next['x-minimax-proxy-token'];
  if (next.authorization !== undefined) {
    if (authSource === 'bearer') {
      delete next.authorization;
    } else if (authToken) {
      const parsed = parseBearerToken(next.authorization);
      if (parsed && !parsed.malformed && timingSafeTokenEqual(parsed.token, authToken)) {
        delete next.authorization;
      }
    }
  }
  return next;
}

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function sanitizeResponseHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (!key) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) continue;
    if (/[\r\n]/.test(key)) continue;
    if (Array.isArray(value)) {
      out[key] = value.map((v) => String(v).replace(/[\r\n]/g, ''));
    } else if (value !== undefined && value !== null) {
      out[key] = String(value).replace(/[\r\n]/g, '');
    }
  }
  return out;
}

function sanitizeUpgradeResponseHeaders(headers) {
  const blocked = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
  ]);
  const lines = [];
  for (const [key, value] of Object.entries(headers || {})) {
    if (!key) continue;
    const lower = key.toLowerCase();
    if (blocked.has(lower)) continue;
    const cleanKey = key.replace(/[\r\n]/g, '');
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (item === undefined || item === null) continue;
      lines.push(`${cleanKey}: ${String(item).replace(/[\r\n]/g, '')}`);
    }
  }
  return lines;
}

function getCandidateCdpPorts(overridePort) {
  const ports = [];
  const pushPort = (val) => {
    const n = Number(val);
    if (Number.isInteger(n) && n > 0 && n <= 65535 && !ports.includes(n)) {
      ports.push(n);
    }
  };
  pushPort(overridePort);
  if (process.env.MINIMAX_CDP_PORT) {
    for (const part of String(process.env.MINIMAX_CDP_PORT).split(',')) {
      pushPort(part.trim());
    }
  }
  for (const fallback of [9223, 9222, 9229]) {
    pushPort(fallback);
  }
  return ports;
}

async function discoverTarget(forceRefresh = false, options = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedPort && cachedToken && (now - lastDiscoveryAt < 60000)) {
    return { port: cachedPort, token: cachedToken };
  }

  if (discoveryPromise) {
    return discoveryPromise;
  }

  discoveryPromise = (async () => {
    try {
      const candidatePorts = getCandidateCdpPorts(options.cdpPort);
      let targets = null;
      let lastErr = null;
      for (const cdpPort of candidatePorts) {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
            signal: AbortSignal.timeout(5000),
          });
          if (!r.ok) {
            lastErr = new Error(`CDP unreachable on port ${cdpPort} (status ${r.status})`);
            continue;
          }
          targets = await r.json();
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!Array.isArray(targets)) {
        throw lastErr || new Error('CDP unreachable on candidate ports');
      }

      const botTarget = targets.find(t => t.url && t.url.includes('/bot'));
      if (!botTarget) {
        throw new Error('MiniMax Bot webview target not currently open or found in CDP');
      }

      const port = new URL(botTarget.url).port;
      const wsUrl = botTarget.webSocketDebuggerUrl;
      if (!wsUrl) throw new Error('No webSocketDebuggerUrl on bot target');

      const token = await new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const cleanup = () => {
          clearTimeout(timer);
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
        };
        const timer = setTimeout(() => {
          cleanup();
          try { ws.close(); } catch {}
          reject(new Error('Timeout capturing loopback token from CDP'));
        }, 5000);

        ws.onopen = () => {
          ws.send(JSON.stringify({ id: 1, method: 'Network.enable' }));
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.id === 1) {
              ws.send(JSON.stringify({
                id: 2,
                method: 'Runtime.evaluate',
                params: { expression: 'fetch("/api/state").then(r => r.status)' }
              }));
            }
            if (msg.method === 'Network.requestWillBeSentExtraInfo') {
              const headers = msg.params.headers || {};
              const captured = headers['x-mavis-miniapp-token'] || headers['X-Mavis-Miniapp-Token'];
              cleanup();
              try { ws.close(); } catch {}
              if (captured) {
                resolve(captured);
              } else {
                reject(new Error('x-mavis-miniapp-token header missing in request'));
              }
            }
          } catch (e) {
            cleanup();
            try { ws.close(); } catch {}
            reject(e);
          }
        };

        ws.onerror = (err) => {
          cleanup();
          try { ws.close(); } catch {}
          reject(err);
        };

        ws.onclose = () => {
          cleanup();
          reject(new Error('CDP WebSocket closed before capturing token'));
        };
      });

      cachedPort = port;
      cachedToken = token;
      lastDiscoveryAt = Date.now();
      return { port, token };
    } finally {
      discoveryPromise = null;
    }
  })();

  return discoveryPromise;
}

async function createProxyServer(listenPort = 18888, listenHost = '127.0.0.1', options = {}) {
  const authToken = options.authToken ?? process.env.MINIMAX_PROXY_TOKEN ?? '';
  const discover = options.discover ?? discoverTarget;

  if (!isLoopbackHost(listenHost) && !authToken) {
    throw new Error('Refusing to bind MiniMax remote proxy on non-loopback host without MINIMAX_PROXY_TOKEN');
  }

  const isAuthorized = (req) => {
    if (!authToken) return { ok: true, source: null };
    const { token, source } = extractAuthToken(req);
    return { ok: timingSafeTokenEqual(token, authToken), source };
  };

  const server = http.createServer(async (req, res) => {
    const auth = isAuthorized(req);
    if (!auth.ok) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized', message: 'Unauthorized' }));
      return;
    }

    // Top-level redirect
    if (req.url === '/' || req.url === '') {
      res.writeHead(302, { Location: '/bot' });
      res.end();
      return;
    }

    let targetInfo;
    try {
      targetInfo = await discover();
    } catch (err) {
      console.error('[MiniMax Bot Remote Proxy] Discovery failed:', err?.message || err);
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        error: 'miniapp_unavailable',
        message: 'Upstream MiniMax Bot target unavailable'
      }));
      return;
    }

    const { port, token } = targetInfo;

    const proxyHeaders = {
      ...sanitizeProxyHeaders(req.headers, authToken, auth.source),
      host: `127.0.0.1:${port}`,
      'x-mavis-miniapp-token': token,
    };

    // Delete hop-by-hop headers that should not be forwarded
    delete proxyHeaders['accept-encoding']; // let raw pass through for simple debugging if needed

    const reqOptions = {
      hostname: '127.0.0.1',
      port: Number(port),
      path: req.url,
      method: req.method,
      headers: proxyHeaders,
    };

    const proxyReq = http.request(reqOptions, (proxyRes) => {
      // If unauthorized, token might have refreshed
      if (proxyRes.statusCode === 401) {
        cachedToken = null;
      }

      // Handle SSE and stream responses
      const safeHeaders = sanitizeResponseHeaders(proxyRes.headers);
      const isSse = (proxyRes.headers['content-type'] || '').includes('text/event-stream');
      if (isSse) {
        res.writeHead(proxyRes.statusCode, {
          ...safeHeaders,
          'cache-control': 'no-cache, no-transform',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
        });
      } else {
        res.writeHead(proxyRes.statusCode, safeHeaders);
      }

      proxyRes.pipe(res);
    });

    proxyReq.on('error', (err) => {
      console.error('[MiniMax Bot Remote Proxy] Upstream error:', err?.message || err);
      cachedPort = null;
      cachedToken = null;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'bad_gateway', message: 'Bad gateway' }));
      }
    });

    req.pipe(proxyReq);
  });

  server.on('upgrade', async (req, socket, head) => {
    let clientClosed = false;
    let activeProxyReq = null;
    let activeProxySocket = null;

    const handleSocketError = () => {
      if (activeProxyReq) activeProxyReq.destroy();
      if (activeProxySocket) activeProxySocket.destroy();
    };

    socket.on('error', handleSocketError);
    socket.on('close', () => {
      clientClosed = true;
    });

    const auth = isAuthorized(req);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    try {
      const { port, token } = await discover();
      if (clientClosed || socket.destroyed) return;

      const proxyReq = http.request({
        hostname: '127.0.0.1',
        port: Number(port),
        path: req.url,
        method: req.method,
        headers: {
          ...sanitizeProxyHeaders(req.headers, authToken, auth.source),
          host: `127.0.0.1:${port}`,
          'x-mavis-miniapp-token': token,
        }
      });
      activeProxyReq = proxyReq;

      proxyReq.setTimeout(10000, () => {
        proxyReq.destroy(new Error('Upstream upgrade timeout'));
      });

      proxyReq.on('response', (proxyRes) => {
        proxyRes.resume();
        if (proxyRes.statusCode === 401) cachedToken = null;
        if (!socket.destroyed) {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          socket.destroy();
        }
      });

      proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
        activeProxySocket = proxySocket;
        proxySocket.on('error', () => socket.destroy());

        const extraHeaders = sanitizeUpgradeResponseHeaders(proxyRes.headers);
        const headerBlock = extraHeaders.length
          ? `HTTP/1.1 101 Switching Protocols\r\n${extraHeaders.join('\r\n')}\r\n\r\n`
          : 'HTTP/1.1 101 Switching Protocols\r\n\r\n';
        socket.write(headerBlock);

        if (head && head.length) proxySocket.write(head);
        if (proxyHead && proxyHead.length) socket.write(proxyHead);

        proxySocket.pipe(socket);
        socket.pipe(proxySocket);
      });

      proxyReq.on('error', () => {
        socket.destroy();
      });

      proxyReq.end();
    } catch {
      socket.destroy();
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

if (require.main === module) {
  const PORT = parseInt(process.env.PORT || '18888', 10);
  const HOST = process.env.MINIMAX_PROXY_HOST || '127.0.0.1';
  createProxyServer(PORT, HOST).then(() => {
    console.error(`[MiniMax Bot Remote Proxy] Running on http://${HOST}:${PORT}`);
  }).catch((err) => {
    console.error('[MiniMax Bot Remote Proxy] Failed to start:', err);
    process.exit(1);
  });
}

module.exports = { createProxyServer, discoverTarget, isLoopbackHost };
