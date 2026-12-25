/**
 * cdp-transport.js — MiniMax Code CDP WebSocket/HTTP 传输与端口发现基类。
 */

'use strict';

const http = require('node:http');

const DEFAULT_CDP_PORTS = [9223, 9222, 9224];
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_PROBE_BYTES = 4 * 1024 * 1024;

function decodeWsPayload(payload) {
  if (typeof payload === 'string') return payload;
  if (Buffer.isBuffer(payload)) return payload.toString('utf8');
  if (payload instanceof ArrayBuffer) return Buffer.from(payload).toString('utf8');
  if (ArrayBuffer.isView(payload)) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
  }
  return String(payload ?? '');
}

class MiniMaxCDPTransport {
  constructor(options = {}) {
    this.port = options.port || Number(process.env.MINIMAX_CDP_PORT) || 9223;
    this.ports = options.ports || DEFAULT_CDP_PORTS;
    this.matchesTarget = options.matchesTarget || ((target) =>
      target.type === 'page' && /\/archon\/?(?:[?#]|$)/.test(target.url));
    this.targetName = options.targetName || 'MiniMax Code';
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    this._wsImpl = options.WebSocket || globalThis.WebSocket;
    this._ws = null;
    this._activeSocket = null;
    this._connecting = null;
    this._epoch = 0;
    this._reqId = 1;
    this._targetInfo = null;
    this._idleTimer = null;
    this._pendingRequests = 0;
    this.lastError = null;
    this._inflightCleanup = new Set();
  }

  _clearInflightRequests() {
    for (const cleanup of [...this._inflightCleanup]) {
      cleanup();
    }
    this._inflightCleanup.clear();
  }

  _recordError(stage, error) {
    const message = error && error.message ? error.message : String(error);
    this.lastError = { stage, message };
    if (process.env.MINIMAX_MCP_DEBUG === '1' || process.env.DEBUG_MINIMAX_MCP) {
      process.stderr.write(`[minimax-mcp:cdp:${stage}] ${message}\n`);
    }
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _resetIdleTimer() {
    this._clearIdleTimer();
    if (this._pendingRequests > 0 || !this._ws) return;
    this._idleTimer = setTimeout(() => this.close(), 3500);
    if (typeof this._idleTimer.unref === 'function') {
      this._idleTimer.unref();
    }
  }

  _disposeSockets() {
    const active = this._activeSocket;
    this._activeSocket = null;
    const current = this._ws;
    this._ws = null;
    if (active) {
      try {
        active.close();
      } catch (error) {
        this._recordError('dispose.activeSocket', error);
      }
    }
    if (current && current !== active) {
      try {
        current.close();
      } catch (error) {
        this._recordError('dispose.ws', error);
      }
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
        if (res.statusCode !== 200) {
          res.resume();
          finish({ ok: false, port, statusCode: res.statusCode });
          return;
        }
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
          } catch (error) {
            this._recordError('probePort.parse', error);
          }
          finish({ ok: false, port });
        });
        res.on('error', (error) => {
          this._recordError('probePort.response', error);
          finish({ ok: false, port });
        });
      });
      req.on('error', (error) => {
        this._recordError('probePort.request', error);
        finish({ ok: false, port });
      });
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
      const p = this._connect().finally(() => {
        if (this._connecting === p) this._connecting = null;
      });
      this._connecting = p;
    }
    return this._connecting;
  }

  async _connect() {
    const WS = this._wsImpl;
    const openState = WS && typeof WS.OPEN === 'number' ? WS.OPEN : 1;
    if (this._ws?.readyState === openState) return this._ws;

    const connectEpoch = this._epoch;
    const discovery = await this.discover();
    if (this._epoch !== connectEpoch) {
      throw new Error('CDP transport closed during discovery');
    }
    if (!discovery.ok) throw new Error(`CDP discovery failed: ${discovery.error}`);
    const wsUrl = discovery.target.webSocketDebuggerUrl;
    if (!wsUrl) {
      throw new Error('No webSocketDebuggerUrl found on target');
    }
    if (typeof WS !== 'function') {
      throw new Error('WebSocket client implementation unavailable');
    }

    this._clearIdleTimer();
    this._disposeSockets();

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WS(wsUrl);
      this._activeSocket = ws;

      const clearHandshake = () => {
        clearTimeout(timer);
        if (this._activeSocket === ws) {
          this._activeSocket = null;
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearHandshake();
        try {
          ws.close();
        } catch (closeErr) {
          this._recordError('connect.failClose', closeErr);
        }
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(new Error('CDP WebSocket connection timeout'));
      }, this.timeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      ws.onopen = () => {
        if (settled || this._epoch !== connectEpoch) {
          fail(new Error('CDP transport closed during handshake'));
          return;
        }
        settled = true;
        clearHandshake();
        this._ws = ws;
        resolve(ws);
      };

      ws.onerror = (event) => {
        this._recordError('connect.onerror', event?.error || new Error('WebSocket handshake error'));
        fail(new Error(`CDP WebSocket connection failed for ${this.targetName}`));
      };

      ws.onclose = () => {
        if (this._ws === ws) this._ws = null;
        if (!settled) {
          fail(new Error(`CDP WebSocket closed before open for ${this.targetName}`));
        }
      };
    });
  }

  async send(method, params = {}) {
    this._clearIdleTimer();
    this._pendingRequests += 1;
    try {
      const sendEpoch = this._epoch;
      const ws = await this.connect();
      if (this._epoch !== sendEpoch) {
        throw new Error(`CDP transport closed before sending ${method}`);
      }
      const id = this._reqId++;
      return await new Promise((resolve, reject) => {
        let settled = false;
        const finish = () => {
          if (settled) return false;
          settled = true;
          clearTimeout(timer);
          ws.removeEventListener('message', onMessage);
          ws.removeEventListener('close', onClose);
          ws.removeEventListener('error', onError);
          this._inflightCleanup.delete(cleanup);
          return true;
        };
        const cleanup = () => {
          if (!finish()) return;
          reject(new Error(`CDP request cancelled during ${method} (id=${id})`));
        };
        const onClose = () => {
          if (!finish()) return;
          reject(new Error(`CDP connection closed during ${method}`));
        };
        const onError = (event) => {
          if (!finish()) return;
          const err = event?.error instanceof Error
            ? event.error
            : new Error(`CDP socket error during ${method}`);
          this._recordError('send.socketError', err);
          reject(err);
        };
        const onMessage = (event) => {
          if (settled) return;
          try {
            const data = JSON.parse(decodeWsPayload(event.data));
            if (!data || data.id !== id) return;
            if (!finish()) return;
            if (data.error) reject(new Error(`CDP error: ${JSON.stringify(data.error)}`));
            else resolve(data.result);
          } catch (error) {
            this._recordError('send.parse', error);
            if (!finish()) return;
            reject(error);
          }
        };
        const timer = setTimeout(() => {
          if (!finish()) return;
          reject(new Error(`CDP request timeout for ${method} (id=${id})`));
        }, this.timeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }

        this._inflightCleanup.add(cleanup);
        ws.addEventListener('message', onMessage);
        ws.addEventListener('close', onClose);
        ws.addEventListener('error', onError);
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          this._recordError('send.write', error);
          if (finish()) reject(error);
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
    this._epoch += 1;
    this._connecting = null;
    this._clearIdleTimer();
    this._clearInflightRequests();
    this._disposeSockets();
  }
}

module.exports = { MiniMaxCDPTransport, DEFAULT_CDP_PORTS, DEFAULT_TIMEOUT_MS };
