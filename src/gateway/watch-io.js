'use strict';
/**
 * watch-io.js — 主动巡检的策略持久化、状态读写、快照采集与事件/报告落盘。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const db = require('./db');
const policyMod = require('./policy');

const DIR = process.env.MINIMAX_MCP_HOME || path.join(os.homedir(), '.minimax-mcp');
const STATE_FILE = path.join(DIR, 'watch-state.json');
const EVENT_FILE = path.join(DIR, 'events.jsonl');
const PREVIOUS_EVENT_FILE = EVENT_FILE + '.1';
const REPORT_FILE = path.join(DIR, 'report.md');
const POLICY_FILE = path.join(DIR, 'policy.json');
const MAX_EVENT_BYTES = 1024 * 1024;
const EMIT_TTL_MS = 24 * 3600 * 1000;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasDangerousKeys(obj) {
  if (!isPlainObject(obj)) return false;
  return Object.prototype.hasOwnProperty.call(obj, '__proto__')
    || Object.prototype.hasOwnProperty.call(obj, 'constructor')
    || Object.prototype.hasOwnProperty.call(obj, 'prototype');
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${suffix}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    try { fs.chmodSync(tmpPath, mode); } catch {}
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function stripNullish(obj) {
  if (!isPlainObject(obj)) return {};
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

function readJsonObject(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function defaultParsePayload(result) {
  try {
    const content = result && Array.isArray(result.content) ? result.content : null;
    const text = content && content[0] && typeof content[0].text === 'string' ? content[0].text : null;
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function idleSeconds() {
  try {
    const out = execFileSync('ioreg', ['-c', 'IOHIDSystem'], {
      encoding: 'utf8', timeout: 8000, maxBuffer: 4 * 1024 * 1024,
    });
    const m = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
    return m ? Math.floor(Number(m[1]) / 1e9) : null;
  } catch {
    return null;
  }
}

function loadPolicy() {
  let bytes;
  try {
    bytes = fs.readFileSync(POLICY_FILE);
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`无法读取巡检配置 policy.json（${err.code || '读取失败'}）。请检查文件后重试。`, { cause: err });
  }

  let policy;
  try {
    // Accept one leading UTF-8 BOM, but never replace undecodable bytes in an existing file.
    policy = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (err) {
    throw new Error('巡检配置 policy.json 不是有效的 UTF-8 JSON。请修复文件后重试。', { cause: err });
  }
  if (!isPlainObject(policy)) {
    throw new Error('巡检配置 policy.json 的根必须是 JSON 对象。请修复文件后重试。');
  }
  return policy;
}

function savePolicy(patch = {}) {
  const current = loadPolicy();
  const clean = stripNullish(patch);
  const merged = { ...current, ...clean };
  if (isPlainObject(patch.autoNudge)) {
    merged.autoNudge = { ...stripNullish(current.autoNudge), ...stripNullish(patch.autoNudge) };
  }
  if (isPlainObject(patch.autoResume)) {
    merged.autoResume = { ...stripNullish(current.autoResume), ...stripNullish(patch.autoResume) };
  }
  ensureDir();
  writeFileAtomic(POLICY_FILE, `${JSON.stringify(merged, null, 2)}\n`);
  return merged;
}

function effectivePolicy(overrides = {}) {
  const given = stripNullish(overrides);
  const fromFile = stripNullish(loadPolicy());
  return {
    ...policyMod.DEFAULT_POLICY,
    ...fromFile,
    ...given,
    autoNudge: {
      ...policyMod.DEFAULT_POLICY.autoNudge,
      ...stripNullish(fromFile.autoNudge),
      ...stripNullish(given.autoNudge),
    },
    autoResume: {
      ...policyMod.DEFAULT_POLICY.autoResume,
      ...stripNullish(fromFile.autoResume),
      ...stripNullish(given.autoResume),
    },
  };
}

function loadState() {
  const raw = readJsonObject(STATE_FILE);
  return {
    version: 1,
    ...raw,
    lastTick: typeof raw.lastTick === 'number' ? raw.lastTick : 0,
    sessions: isPlainObject(raw.sessions) ? raw.sessions : {},
    emitted: isPlainObject(raw.emitted) ? raw.emitted : {},
    lastRun: isPlainObject(raw.lastRun) ? raw.lastRun : null,
  };
}

function saveState(state) {
  try {
    ensureDir();
    writeFileAtomic(STATE_FILE, `${JSON.stringify(state, null, 1)}\n`);
    return true;
  } catch (err) {
    if (process.env.DEBUG_MINIMAX_MCP) {
      console.error('[watch-io] failed to save state:', err?.message || err);
    }
    return false;
  }
}

function snapshot() {
  const map = new Map();
  for (const r of db.recentSessionActivity(300)) {
    map.set(r.session_id, {
      sessionId: r.session_id,
      title: r.title || '',
      status: r.status,
      updatedAtMs: Number(r.updated_at_ms || 0),
      errorMessage: r.error_message || '',
      lastId: r.last_id ? Number(r.last_id) : null,
      lastRole: r.last_role || null,
      lastMs: r.last_ms ? Number(r.last_ms) : null,
      lastText: db.compactText(r.last_text, 160),
    });
  }
  return map;
}

function writeReport(result, briefData) {
  try {
    ensureDir();
    const lines = [
      '# MiniMax 巡检报告',
      '',
      `生成时间：${result.at}　|　人已离开：${result.idleSeconds ?? '未知'} 秒　|　策略：${result.policy.mode} / 上限 ${result.policy.riskCeiling}`,
      '',
      `**${briefData.headline}**`,
      '',
    ];

    if (result.needsHuman.length) {
      lines.push('## 需要你处理');
      for (const n of result.needsHuman) {
        lines.push(`- ${n.title || n.sessionId}${n.risk ? `（风险 ${n.risk}）` : ''} — ${n.why || n.reason || ''}`);
      }
      lines.push('');
    }
    if (result.actions.length) {
      lines.push('## 我自动做了');
      for (const a of result.actions) {
        lines.push(`- ${a.tool} ${a.planned ? '(仅计划)' : a.ok ? '✓' : '✗'} — ${a.why || ''}${a.verified !== undefined && a.verified !== null ? `（数据库核对：${a.verified}）` : ''}`);
      }
      lines.push('');
    }
    if (result.events.length) {
      lines.push('## 本轮变化');
      for (const e of result.events) {
        lines.push(`- \`${e.type}\` ${e.title || ''} — ${(e.detail || '').slice(0, 120)}`);
      }
      lines.push('');
    }
    if (briefData.items.length) {
      lines.push('## 全量待办（按优先级）');
      for (const it of briefData.items) {
        lines.push(`- [${it.kind}] ${it.title} — ${it.why}`);
      }
      lines.push('');
    }
    writeFileAtomic(REPORT_FILE, `${lines.join('\n')}\n`);
  } catch {
    /* 报告写不进去不影响巡检 */
  }
}

const LOCK_RETRY_MS = 10;
const LOCK_STALE_MS = 30000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function withEventLock(fn) {
  const lockPath = `${EVENT_FILE}.lock`;
  const deadline = Date.now() + 5000;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.writeFileSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        let ownerDead = false;
        try {
          const rawPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
          ownerDead = !isPidAlive(rawPid);
        } catch { /* unreadable or missing pid */ }
        if (ownerDead || Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock removed between stat and unlink */ }
      if (Date.now() >= deadline) throw new Error('Timed out acquiring events lock');
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function appendEvents(list) {
  if (!list.length) return;
  try {
    ensureDir();
    withEventLock(() => {
      try {
        if (fs.statSync(EVENT_FILE).size > MAX_EVENT_BYTES) fs.renameSync(EVENT_FILE, PREVIOUS_EVENT_FILE);
      } catch { /* 首次写 */ }
      const records = `${list.map((e) => JSON.stringify(e)).join('\n')}\n`;
      const fd = fs.openSync(EVENT_FILE, 'a+');
      try {
        const size = fs.fstatSync(fd).size;
        const tail = Buffer.alloc(1);
        // An interrupted write can leave an incomplete or unterminated line.
        const needsLF = size > 0 && fs.readSync(fd, tail, 0, 1, size - 1) === 1 && tail[0] !== 0x0a;
        fs.appendFileSync(fd, needsLF ? `\n${records}` : records);
      } finally {
        fs.closeSync(fd);
      }
    });
  } catch {
    /* 事件写不进去不影响巡检 */
  }
}

function readEvents(since, limit = 50) {
  let cutoff = null;
  if (since !== undefined && since !== null && since !== '') {
    const t = typeof since === 'number' ? since : Date.parse(String(since));
    if (Number.isNaN(t)) {
      throw new Error(`since 不是合法时间：${JSON.stringify(since)}；用 ISO 时间或毫秒时间戳`);
    }
    cutoff = t;
  }

  // Retention is one rotated segment plus the current segment, oldest first.
  // A missing segment (fresh install, or just after rotation) must not hide the other.
  const rows = [PREVIOUS_EVENT_FILE, EVENT_FILE].flatMap((file) => {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text.trim().split('\n').filter(Boolean).map((line) => db.safeParse(line)).filter(Boolean);
    } catch {
      return [];
    }
  });

  const filtered = cutoff === null ? rows : rows.filter((e) => Date.parse(e.at) >= cutoff);
  return { events: filtered.slice(-limit), count: filtered.length, total: rows.length };
}

function pruneEmitted(emitted, now) {
  const out = {};
  for (const [k, ts] of Object.entries(emitted)) {
    if (now - Number(ts) < EMIT_TTL_MS) out[k] = ts;
  }
  return out;
}

module.exports = {
  STATE_FILE,
  EVENT_FILE,
  REPORT_FILE,
  POLICY_FILE,
  defaultParsePayload,
  idleSeconds,
  loadPolicy,
  savePolicy,
  effectivePolicy,
  loadState,
  saveState,
  snapshot,
  writeReport,
  appendEvents,
  readEvents,
  pruneEmitted,
};
