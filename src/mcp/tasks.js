'use strict';

/**
 * tasks.js — 最小可用的 Tasks 扩展实现（io.modelcontextprotocol/tasks 草案）。
 *
 * 目的：让现代 host 不用轮询。流程是
 *   client  initialize 时声明 capabilities.tasks
 *   → send_message 创建一条持久任务，立刻返回 taskId
 *   → 后台轮询 MiniMax，状态变化时通过 notifications/tasks/status 推送
 *   → client 用 tasks/get 看状态、tasks/result 取最终回复
 *
 * 任务落盘在 ~/.minimax-mcp/tasks.json，进程重启不丢。
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { isPlainObject } = require('./validate');

const STORE_PATH = path.join(
  process.env.MINIMAX_MCP_HOME || path.join(os.homedir(), '.minimax-mcp'),
  'tasks.json'
);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled']);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isTaskRecord = isPlainObject;

function quarantineCorruptStore(err) {
  try {
    if (!fs.existsSync(STORE_PATH)) return;
    const stamp = `${Date.now()}.${process.pid}`;
    fs.renameSync(STORE_PATH, `${STORE_PATH}.corrupt.${stamp}`);
    if (process.env.DEBUG_MINIMAX_MCP) {
      console.error(`[tasks] quarantined corrupt store at ${STORE_PATH}.corrupt.${stamp}:`, err?.message || err);
    }
  } catch (quarantineErr) {
    if (process.env.DEBUG_MINIMAX_MCP) {
      console.error('[tasks] failed to quarantine corrupt store:', quarantineErr?.message || quarantineErr);
    }
  }
}

/** working → completed | failed | canceled */
function load() {
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      quarantineCorruptStore(new Error('Store root is not a plain object'));
      return {};
    }
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      clean[k] = v;
    }
    return clean;
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    quarantineCorruptStore(err);
    return {};
  }
}

function save(tasks) {
  const dir = path.dirname(STORE_PATH);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmp = `${STORE_PATH}.${process.pid}.${nonce}.tmp`;
  const payload = `${JSON.stringify(tasks, null, 2)}\n`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    try { fs.fsyncSync(fd); } catch {}
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, STORE_PATH);
  } catch (err) {
    if (fd !== null && fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function readOwnRecord(store, taskId) {
  if (typeof taskId !== 'string' || !taskId || !Object.hasOwn(store, taskId)) return null;
  const record = store[taskId];
  return isTaskRecord(record) ? record : null;
}

function create(meta = {}) {
  const tasks = load();
  const taskId = `task_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
  const now = Date.now();
  tasks[taskId] = {
    taskId,
    status: 'working',
    createdAt: now,
    updatedAt: now,
    sessionId: meta.sessionId || null,
    afterMessageId: meta.afterMessageId || 0,
    messagePreview: meta.messagePreview || '',
    statusMessage: '已提交，等待 MiniMax 处理',
    result: null,
    error: null,
  };
  save(tasks);
  return tasks[taskId];
}

function get(taskId) {
  return readOwnRecord(load(), taskId);
}

function list(limit = 50) {
  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
  return Object.values(load())
    .filter(isTaskRecord)
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
    .slice(0, max);
}

// Poll every active task with valid identifiers; public newest-first pagination must not hide older work.
function listWorking() {
  return Object.values(load()).filter(
    (task) => isTaskRecord(task) &&
      task.status === 'working' &&
      typeof task.taskId === 'string' && task.taskId.length > 0 &&
      typeof task.sessionId === 'string' && task.sessionId.length > 0
  );
}

const ALLOWED_STATUS_TRANSITIONS = {
  working: new Set(['working', 'completed', 'failed', 'canceled']),
  completed: new Set(['completed']),
  failed: new Set(['failed']),
  canceled: new Set(['canceled']),
};

function update(taskId, patch) {
  if (typeof taskId !== 'string' || !taskId || DANGEROUS_KEYS.has(taskId)) return null;
  const tasks = load();
  const t = readOwnRecord(tasks, taskId);
  if (!t) return null;
  if (TERMINAL_STATUSES.has(t.status)) return t;
  const safePatch = {};
  if (isPlainObject(patch)) {
    for (const [k, v] of Object.entries(patch)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      if (k === 'status') {
        const allowed = ALLOWED_STATUS_TRANSITIONS[t.status] || new Set();
        if (!allowed.has(v)) continue;
      }
      safePatch[k] = v;
    }
  }
  Object.assign(t, safePatch, { updatedAt: Date.now() });
  save(tasks);
  return t;
}

function cancel(taskId) {
  const tasks = load();
  const t = readOwnRecord(tasks, taskId);
  if (!t) return null;
  if (TERMINAL_STATUSES.has(t.status)) return t;
  Object.assign(t, { status: 'canceled', statusMessage: '已取消', updatedAt: Date.now() });
  save(tasks);
  return t;
}

/** 清理超过 retainHours 的终态任务，避免无限增长。 */
function prune(retainHours = 72) {
  const parsedHours = Number(retainHours);
  const safeHours = Number.isFinite(parsedHours) && parsedHours >= 0 ? parsedHours : 72;
  const tasks = load();
  const cutoff = Date.now() - safeHours * 3600 * 1000;
  let removed = 0;
  for (const [id, t] of Object.entries(tasks)) {
    // 用 <= ：retainHours=0 的含义是"连刚结束的也清掉"，严格小于会把同一毫秒内结束的任务漏下
    if (isTaskRecord(t) && TERMINAL_STATUSES.has(t.status) && typeof t.updatedAt === 'number' && t.updatedAt <= cutoff) {
      delete tasks[id];
      removed += 1;
    }
  }
  if (removed) save(tasks);
  return removed;
}

module.exports = { STORE_PATH, create, get, list, listWorking, update, cancel, prune };
