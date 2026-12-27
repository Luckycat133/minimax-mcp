'use strict';

const http = require('node:http');

function attachUpgradeProxy(server, { authToken, discover, isAuthorized, sanitizeProxyHeaders, sanitizeUpgradeResponseHeaders, invalidateCache }) {
  server.on('upgrade', async (req, socket, head) => {
    let clientClosed = false;
    let activeProxyReq = null;
    let activeProxySocket = null;

    const cleanupSockets = () => {
      if (activeProxyReq) activeProxyReq.destroy();
      if (activeProxySocket) activeProxySocket.destroy();
      if (!socket.destroyed) socket.destroy();
    };

    socket.on('error', cleanupSockets);
    socket.on('close', () => {
      clientClosed = true;
      if (activeProxyReq) activeProxyReq.destroy();
      if (activeProxySocket) activeProxySocket.destroy();
    });

    const auth = isAuthorized(req);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let upgradeGeneration;
    try {
      const { port, token, generation } = await discover();
      upgradeGeneration = generation;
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
        if (proxyRes.statusCode === 401) invalidateCache(upgradeGeneration, false);
        if (!socket.destroyed) {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          socket.destroy();
        }
      });

      proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
        activeProxySocket = proxySocket;
        proxySocket.on('error', cleanupSockets);
        proxySocket.on('close', cleanupSockets);

        const extraHeaders = sanitizeUpgradeResponseHeaders(proxyRes.headers);
        const hasUpgradeHeader = extraHeaders.some((line) => /^upgrade:/i.test(line));
        const upgradeLine = hasUpgradeHeader ? '' : 'Upgrade: websocket\r\n';
        const headerBlock = extraHeaders.length
          ? `HTTP/1.1 101 Switching Protocols\r\n${upgradeLine}${extraHeaders.join('\r\n')}\r\n\r\n`
          : `HTTP/1.1 101 Switching Protocols\r\n${upgradeLine}\r\n`;
        socket.write(headerBlock);

        if (head && head.length) proxySocket.write(head);
        if (proxyHead && proxyHead.length) socket.write(proxyHead);

        proxySocket.pipe(socket);
        socket.pipe(proxySocket);
      });

      proxyReq.on('error', (err) => {
        console.error('[MiniMax Bot Remote Proxy] Upstream WS upgrade error:', err?.message || err);
        invalidateCache(upgradeGeneration, true);
        if (!clientClosed && !socket.destroyed) {
          try {
            socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          } catch {}
        }
        cleanupSockets();
      });

      proxyReq.end();
    } catch (err) {
      console.error('[MiniMax Bot Remote Proxy] WS upgrade discovery/setup failed:', err?.message || err);
      if (!clientClosed && !socket.destroyed) {
        try {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        } catch {}
      }
      cleanupSockets();
    }
  });
}

module.exports = { attachUpgradeProxy };
