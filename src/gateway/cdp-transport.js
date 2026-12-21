/**
 * cdp-transport.js — MiniMax Code CDP WebSocket/HTTP 传输与端口发现基类。
 */

'use strict';

const http = require('node:http');

const DEFAULT_CDP_PORTS = [9223, 9222, 9224];
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_PROBE_BYTES = 4 * 1024 * 1024;

class MiniMaxCDPTransport {
  constructor(options = {}) {
    this.port = options.port || Number(process.env.MINIMAX_CDP_PORT) || 9223;
    this.ports = options.ports || DEFAULT_CDP_PORTS;
    this.matchesTarget = options.matchesTarget || ((target) =>
      target.type === 'page' && /\/archon\/?(?:[?#]|$)/.test(target.url));
    this.targetName = options.targetName || 'MiniMax Code';
    this._ws = null;
    this._connecting = null;
    this._reqId = 1;
    this._targetInfo = null;
    this._idleTimer = null;
    this._pendingRequests = 0;
    this._inflightCleanup = new Set();
  }

  _clearInflightRequests() {
    for (const cleanup of [...this._inflightCleanup]) {
      cleanup();
    }
    this._inflightCleanup.clear();
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _resetIdleTimer() {
    this._clearIdleTimer();
    if (this._pendingRequests > 0) return;
    this._idleTimer = setTimeout(() => this.close(), 3500);
    if (typeof this._idleTimer.unref === 'function') {
      this._idleTimer.unref();
    }
  }

  async probePort(port) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const req = http.get(`http://127.0.0.1:${port}/json/list`, { timeout: 1500 }, (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_PROBE_BYTES) {
            req.destroy();
            finish({ ok: false, port });
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (settled) return;
          try {
            const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
            const list = JSON.parse(raw);
            if (Array.isArray(list)) {
              finish({ ok: true, port, list });
              return;
            }
          } catch (err) {
            if (process.env.DEBUG_MINIMAX_MCP) {
              console.error(`[CDP] probePort(${port}) parse failed:`, err?.message || err);
            }
          }
          finish({ ok: false, port });
        });
        res.on('error', () => finish({ ok: false, port }));
      });
      req.on('error', () => finish({ ok: false, port }));
      req.on('timeout', () => {
        req.destroy();
        finish({ ok: false, port });
      });
    });
  }

  async discover() {
    const candidatePorts = [this.port, ...this.ports.filter((p) => p !== this.port)];
    for (const port of candidatePorts) {
      const probe = await this.probePort(port);
      if (!probe.ok) continue;

      const targets = probe.list.filter((target) => target.url && this.matchesTarget(target));
      if (targets.length) {
        this.port = port;
        const target = targets.find((candidate) => candidate.id === this._targetInfo?.id) || targets[0];
        this._targetInfo = target;
        return { ok: true, port, target };
      }
    }
    return { ok: false, error: `${this.targetName} renderer not found` };
  }

  async isAvailable() {
    const discovery = await this.discover();
    return discovery.ok;
  }

  async connect() {
    if (!this._connecting) {
      this._connecting = this._connect().finally(() => { this._connecting = null; });
    }
    return this._connecting;
  }

  async _connect() {
    if (this._ws?.readyState === WebSocket.OPEN) return this._ws;

    const discovery = await this.discover();
    if (!discovery.ok) throw new Error(`CDP discovery failed: ${discovery.error}`);
    const wsUrl = discovery.target.webSocketDebuggerUrl;
    if (!wsUrl) {
      throw new Error('No webSocketDebuggerUrl found on target');
    }

    this.close();
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('CDP WebSocket connection timeout'));
      }, DEFAULT_TIMEOUT_MS);

      ws.onopen = () => {
        clearTimeout(timer);
        this._ws = ws;
        resolve(ws);
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket connection failed for ${this.targetName}`));
      };

      ws.onclose = () => {
        if (this._ws === ws) this._ws = null;
      };
    });
  }

  async send(method, params = {}) {
    this._clearIdleTimer();
    this._pendingRequests += 1;
    try {
      const ws = await this.connect();
      const id = this._reqId++;
      return await new Promise((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer);
          ws.removeEventListener('message', onMessage);
          ws.removeEventListener('close', onClose);
          this._inflightCleanup.delete(cleanup);
        };
        const cleanup = () => {
          finish();
          reject(new Error(`CDP request cancelled during ${method} (id=${id})`));
        };
        const onClose = () => {
          finish();
          reject(new Error(`CDP connection closed during ${method}`));
        };
        const onMessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data.id !== id) return;
            finish();
            if (data.error) reject(new Error(`CDP error: ${JSON.stringify(data.error)}`));
            else resolve(data.result);
          } catch (error) {
            finish();
            reject(error);
          }
        };
        const timer = setTimeout(() => {
          finish();
          reject(new Error(`CDP request timeout for ${method} (id=${id})`));
        }, DEFAULT_TIMEOUT_MS);

        this._inflightCleanup.add(cleanup);
        ws.addEventListener('message', onMessage);
        ws.addEventListener('close', onClose);
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          finish();
          reject(error);
        }
      });
    } finally {
      this._pendingRequests -= 1;
      this._resetIdleTimer();
    }
  }

  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.text || res.exceptionDetails.exception?.description || 'CDP evaluation exception';
      throw new Error(`CDP evaluate failed: ${desc}`);
    }
    return res?.result ? res.result.value : null;
  }

  close() {
    this._clearIdleTimer();
    this._clearInflightRequests();
    if (this._ws) {
      try { this._ws.close(); } catch {}
      this._ws = null;
    }
  }
}

module.exports = { MiniMaxCDPTransport, DEFAULT_CDP_PORTS, DEFAULT_TIMEOUT_MS };
