'use strict';

/**
 * stdio-server.js — 换行分隔 JSON-RPC 2.0 over stdio。
 * 实现 MCP 2024-11-05 必需方法：initialize / tools/list / tools/call / ping。
 */

const { TOOLS } = require('./tools');
const { SERVER_INFO, PROTOCOL_VERSIONS } = require('./contract');
const { callTool, isKnownTool, setTasksEnabled, errorMessage } = require('./handler');
const { isPlainObject } = require('./validate');
const tasks = require('./tasks');

let tasksEnabled = false;
let pollerStarted = false;

/** 旧 Tasks 草案的 experimental 能力键：客户端须在此键显式选入，服务端回告同一键。 */
const EXPERIMENTAL_TASKS = 'io.modelcontextprotocol/tasks';

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_SIZE = 128;

/**
 * 有界 UTF-8 行解码器：按 Buffer 累积，避免跨 chunk 拆分多字节 CJK/emoji 损坏，
 * 超出 maxLineBytes 时丢弃并跳过到下一个 \n，防止单行无换行载荷打爆内存。
 */
class StdioLineDecoder {
  constructor({ maxLineBytes = DEFAULT_MAX_LINE_BYTES, onLine, onError } = {}) {
    this.maxLineBytes = maxLineBytes;
    this.onLine = onLine;
    this.onError = onError;
    this.chunks = [];
    this.bytes = 0;
    this.skipUntilNewline = false;
  }

  _emitLine(buf) {
    const clean = buf.length > 0 && buf[buf.length - 1] === 0x0d
      ? buf.subarray(0, buf.length - 1)
      : buf;
    const text = clean.toString('utf8');
    if (typeof this.onLine === 'function') this.onLine(text);
  }

  _emitOversized() {
    this.chunks = [];
    this.bytes = 0;
    this.skipUntilNewline = true;
    if (typeof this.onError === 'function') {
      this.onError(new Error('请求体积超过上限'));
    }
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;

    while (offset < buf.length) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        const part = buf.subarray(offset);
        if (this.skipUntilNewline) return;
        // Allow up to 1 extra byte in buffer in case it is a trailing \r right before \n in next chunk.
        if (this.bytes + part.length > this.maxLineBytes + 1) {
          this._emitOversized();
          return;
        }
        this.chunks.push(part);
        this.bytes += part.length;
        return;
      }

      const part = buf.subarray(offset, nlIdx);
      offset = nlIdx + 1;

      if (this.skipUntilNewline) {
        this.skipUntilNewline = false;
        this.chunks = [];
        this.bytes = 0;
        continue;
      }

      const rawBuf = this.chunks.length === 0
        ? part
        : Buffer.concat([...this.chunks, part], this.bytes + part.length);
      this.chunks = [];
      this.bytes = 0;

      const lineBuf = rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === 0x0d
        ? rawBuf.subarray(0, rawBuf.length - 1)
        : rawBuf;
      if (lineBuf.length > this.maxLineBytes) {
        if (typeof this.onError === 'function') {
          this.onError(new Error('请求体积超过上限'));
        }
        continue;
      }

      this._emitLine(lineBuf);
    }
  }

  flush() {
    if (this.skipUntilNewline) {
      this.skipUntilNewline = false;
      this.chunks = [];
      this.bytes = 0;
      return;
    }
    if (this.bytes > 0) {
      const rawBuf = Buffer.concat(this.chunks, this.bytes);
      this.chunks = [];
      this.bytes = 0;
      const lineBuf = rawBuf.length > 0 && rawBuf[rawBuf.length - 1] === 0x0d
        ? rawBuf.subarray(0, rawBuf.length - 1)
        : rawBuf;
      if (lineBuf.length > this.maxLineBytes) {
        if (typeof this.onError === 'function') {
          this.onError(new Error('请求体积超过上限'));
        }
        return;
      }
      this._emitLine(lineBuf);
    }
  }
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function writeJson(payload) {
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    /* 客户端已经断开，写不进去就算了 */
  }
}

/**
 * 立刻把通知写到 stdout。
 * stdout.write 对单次调用是原子的，直接写就行。
 */
function emit(method, params) {
  writeJson({ jsonrpc: '2.0', method, params });
}

function negotiateProtocol(requested) {
  if (!requested) return PROTOCOL_VERSIONS[0];
  if (PROTOCOL_VERSIONS.includes(requested)) return requested;
  return PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1];
}

/**
 * 轮询所有 working 任务，状态一变就发 notifications/tasks/status。
 * 用 checkResult 做单次检查，不空转阻塞事件循环。
 */
function startTaskPoller() {
  if (pollerStarted) return;
  pollerStarted = true;
  const tick = () => {
    const db = require('../gateway/db');
    for (const t of tasks.listWorking()) {
      try {
        const r = db.checkResult(t.sessionId, t.afterMessageId || 0);
        // A later user message closes this reply window. Idle alone can still recover.
        if (!r.done && !r.aborted && !r.superseded) continue;
        const status = r.aborted ? 'canceled' : r.superseded ? 'failed' : 'completed';
        const statusMessage = r.aborted ? 'MiniMax 轮次已停止'
          : r.superseded ? '会话已进入下一轮，本轮没有可确认的助手回复' : 'MiniMax 已跑完';
        const saved = tasks.update(t.taskId, {
          status, statusMessage, result: r.best?.text ?? null,
          ...(r.superseded ? { error: statusMessage } : {}),
        });
        if (saved) emit('notifications/tasks/status', { taskId: t.taskId, status, statusMessage });
      } catch {
        // A transient database/storage failure is not a task outcome. Keep the
        // last durable state and retry next tick without terminating stdio.
      }
    }
    try { tasks.prune(72); } catch { /* Retry maintenance on the next tick. */ }
  };
  const timer = setInterval(tick, 15000);
  timer.unref();
}

/**
 * 正在执行的请求，用于支持 notifications/cancelled。
 * key 是 JSON-RPC 的 id，值是 {cancelled:boolean}。
 */
const inflight = new Map();

function cancelFlag(id) {
  if (id === undefined || id === null) return null;
  if (!inflight.has(id)) inflight.set(id, { cancelled: false });
  return inflight.get(id);
}

const CTX = {
  emit,
  shouldStop: () => false,
};

async function handle(message, ctx = CTX) {
  if (!isPlainObject(message) || typeof message.method !== 'string') {
    return rpcError(isPlainObject(message) && message.id !== undefined ? message.id : null, -32600, '无效的 JSON-RPC 请求');
  }
  const { id, method, params } = message;

  if (method === 'initialize') {
    tasksEnabled = isPlainObject(params?.capabilities?.experimental?.[EXPERIMENTAL_TASKS]);
    setTasksEnabled(tasksEnabled);
    return rpcResult(id, {
      protocolVersion: negotiateProtocol(params?.protocolVersion),
      capabilities: {
        tools: { listChanged: false },
        ...(tasksEnabled ? { experimental: { [EXPERIMENTAL_TASKS]: {} } } : {}),
      },
      serverInfo: {
        name: SERVER_INFO.name,
        version: SERVER_INFO.version,
        title: SERVER_INFO.title,
      },
    });
  }

  if (method === 'notifications/initialized' || method === 'initialized') {
    if (tasksEnabled) startTaskPoller();
    return null;
  }
  if (method === 'ping') return rpcResult(id, {});
  if (method === 'tools/list') return rpcResult(id, { tools: TOOLS });

  if (method === 'tools/call') {
    const name = params?.name;
    if (!name) return rpcError(id, -32602, '缺少 params.name');
    if (!isKnownTool(name)) return rpcError(id, -32602, `未知工具: ${name}`);

    const flag = cancelFlag(id);
    const reqCtx = { ...ctx, shouldStop: () => Boolean(flag?.cancelled) };
    try {
      return rpcResult(id, await callTool(name, params?.arguments, reqCtx));
    } finally {
      if (id !== undefined && id !== null) inflight.delete(id);
    }
  }

  if (method === 'notifications/cancelled') {
    const flag = inflight.get(params?.requestId);
    if (flag) flag.cancelled = true;
    return null;
  }

  // ---- 旧 Tasks 草案 ----
  if (tasksEnabled) {
    if (method === 'tasks/list') {
      return rpcResult(id, { tasks: tasks.list(params?.limit) });
    }
    if (method === 'tasks/get' || method === 'tasks/result' || method === 'tasks/cancel') {
      const taskId = params?.taskId;
      const t = method === 'tasks/cancel' ? tasks.cancel(taskId) : tasks.get(taskId);
      if (!t) return rpcError(id, -32001, `任务不存在: ${taskId}`);
      if (method !== 'tasks/result') return rpcResult(id, t);
      if (t.status === 'working') return rpcError(id, -32002, '任务还在跑，没有结果');
      return rpcResult(id, {
        content: [{ type: 'text', text: t.result || t.error || '' }],
        isError: t.status === 'failed',
      });
    }
  }

  return rpcError(id, -32601, `方法不存在: ${method}`);
}

function startStdioServer() {
  const dispatchLine = (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      writeJson(rpcError(null, -32700, 'JSON 解析失败'));
      return;
    }
    if (Array.isArray(message) && message.length === 0) {
      writeJson(rpcError(null, -32600, '无效的 JSON-RPC 批处理请求'));
      return;
    }
    if (Array.isArray(message) && message.length > MAX_BATCH_SIZE) {
      writeJson(rpcError(null, -32600, 'JSON-RPC 批处理请求数量超过上限'));
      return;
    }
    const batch = Array.isArray(message) ? message : [message];
    for (const m of batch) {
      Promise.resolve()
        .then(() => handle(m))
        .then((res) => {
          if (res) writeJson(res);
        })
        .catch((err) => {
          const id = isPlainObject(m) && m.id !== undefined ? m.id : null;
          writeJson(rpcError(id, -32603, errorMessage(err)));
        });
    }
  };

  const decoder = new StdioLineDecoder({
    onLine: dispatchLine,
    onError: () => writeJson(rpcError(null, -32600, '请求体积超过上限')),
  });

  process.stdin.on('data', (chunk) => decoder.push(chunk));
  process.stdin.on('end', () => {
    decoder.flush();
    process.exit(0);
  });
  process.stdin.on('close', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
}

module.exports = { startStdioServer, handle, negotiateProtocol, emit, inflight, StdioLineDecoder, MAX_BATCH_SIZE };
