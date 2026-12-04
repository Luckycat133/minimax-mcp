'use strict';
/**
 * watch.js — 主动巡检：比对两次快照，产出事件，并按策略执行低风险动作。
 *
 * 为什么是"轮询 + 快照 diff"而不是监听：
 * MiniMax 没有对外事件接口，能读的只有 SQLite。所以只能在服务端做 diff，
 * 把"状态变化"还原成事件。好处是无侵入，坏处是精度取决于轮询间隔。
 *
 * 事件与动作分开记录：
 *   events   —— 发生了什么（只读事实）
 *   actions  —— 我做了什么（可审计的动作，带策略判定理由）
 *
 * 状态落盘在 ~/.minimax-mcp/watch-state.json，所以进程重启不会重复报同一件事。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const db = require('./db');
const brief = require('./brief');
const policyMod = require('./policy');

const DIR = process.env.MINIMAX_MCP_HOME || path.join(os.homedir(), '.minimax-mcp');
const STATE_FILE = path.join(DIR, 'watch-state.json');
const EVENT_FILE = path.join(DIR, 'events.jsonl');
const REPORT_FILE = path.join(DIR, 'report.md');
const POLICY_FILE = path.join(DIR, 'policy.json');
const MAX_EVENT_BYTES = 1024 * 1024;
const EMIT_TTL_MS = 24 * 3600 * 1000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
    return JSON.parse(result.content[0].text);
  } catch {
    return null;
  }
}

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
}

/**
 * 人离开多久了（秒）。用 HIDIdleTime 读系统级输入闲置时间。
 * 读不到就返回 null——调用方按"人在"处理，宁可不自动动。
 */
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

/**
 * 读持久化的策略。定时任务（launchd）没法带参数，所以策略必须能落到文件里，
 * 否则"主动巡检"就只能靠环境变量配，改一次要重装 plist。
 */
function loadPolicy() {
  return readJsonObject(POLICY_FILE);
}

/** 合并写入策略（只覆盖给出的字段）。 */
function savePolicy(patch = {}) {
  const current = loadPolicy();
  const clean = stripNullish(patch);
  const merged = { ...current, ...clean };
  if (isPlainObject(patch.autoNudge)) {
    merged.autoNudge = { ...stripNullish(current.autoNudge), ...stripNullish(patch.autoNudge) };
  }
  ensureDir();
  fs.writeFileSync(POLICY_FILE, `${JSON.stringify(merged, null, 2)}\n`);
  return merged;
}

/** 生效策略 = 默认 ← 文件 ← 本次调用。 */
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
    fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 1)}\n`);
  } catch {
    /* 状态写不进去不该让巡检失败 */
  }
}

/** 当前每个会话的关键状态。只取需要的字段，避免把整库拖进内存。 */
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

/**
 * 写一份人能直接读的 report.md。
 * 保留这个是因为之前的巡检器就是产出 report.md，换掉之后不能让人突然少个东西看。
 */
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
    fs.writeFileSync(REPORT_FILE, `${lines.join('\n')}\n`);
  } catch {
    /* 报告写不进去不影响巡检 */
  }
}

function appendEvents(list) {
  if (!list.length) return;
  try {
    ensureDir();
    try {
      if (fs.statSync(EVENT_FILE).size > MAX_EVENT_BYTES) fs.renameSync(EVENT_FILE, `${EVENT_FILE}.1`);
    } catch { /* 首次写 */ }
    fs.appendFileSync(EVENT_FILE, `${list.map((e) => JSON.stringify(e)).join('\n')}\n`);
  } catch {
    /* 事件写不进去不影响巡检 */
  }
}

/** 读事件队列，since 可以是时间戳（ms）或 ISO 时间。 */
function readEvents(since, limit = 50) {
  let cutoff = null;
  if (since !== undefined && since !== null && since !== '') {
    const t = typeof since === 'number' ? since : Date.parse(String(since));
    if (Number.isNaN(t)) {
      throw new Error(`since 不是合法时间：${JSON.stringify(since)}；用 ISO 时间或毫秒时间戳`);
    }
    cutoff = t;
  }

  let rows = [];
  try {
    const text = fs.readFileSync(EVENT_FILE, 'utf8');
    rows = text.trim().split('\n').filter(Boolean).map((l) => db.safeParse(l)).filter(Boolean);
  } catch {
    return { events: [], count: 0, total: 0 };
  }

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

/**
 * 跑一轮巡检。
 * 返回 {at, idleSeconds, events, actions, needsHuman, counts}
 */
async function tick(opts = {}) {
  const policy = effectivePolicy(opts.policy);
  const execute = opts.execute || (() => ({ skipped: true, reason: '没有注入执行器' }));
  const parsePayload = opts.parsePayload || defaultParsePayload;
  const dryRun = opts.dryRun === true;
  const now = Date.now();
  const at = new Date(now).toISOString();
  const idle = idleSeconds();
  const effectiveIdle = idle === null ? undefined : idle;

  const state = loadState();
  const prev = state.sessions;
  const cur = snapshot();
  const emitted = pruneEmitted(state.emitted, now);

  const events = [];
  const actions = [];
  const needsHuman = [];
  let actionBudget = policy.maxActionsPerTick;

  const emit = (key, fields) => {
    if (emitted[key]) return false;
    emitted[key] = now;
    events.push({ at, ...fields });
    return true;
  };

  const runAutoAction = async ({
    tool, summaryArgs, execArgs, why, sessionId, requestId,
    eventKey, eventTitle, okDetail, failDetail, fallbackReason, includeStatus = false, onPayload,
  }) => {
    const humanBase = requestId ? { sessionId, requestId } : { sessionId };
    if (actionBudget <= 0) {
      needsHuman.push({ ...humanBase, reason: '本轮自动动作额度用完了' });
      return;
    }
    if (dryRun) {
      actions.push({ tool, args: summaryArgs, planned: true, why });
      return;
    }
    const res = await execute(tool, execArgs);
    actionBudget -= 1;
    const payload = parsePayload(res);
    const verified = payload?.verified === true;
    onPayload?.(payload);
    actions.push({
      tool,
      args: summaryArgs,
      why,
      ok: verified,
      verified,
      ...(includeStatus ? { status: payload ? payload.status : null } : {}),
    });
    if (!verified) {
      needsHuman.push({ ...humanBase, reason: payload?.error || payload?.note || fallbackReason });
    }
    emit(eventKey, {
      type: 'auto_action',
      sessionId,
      title: eventTitle,
      detail: verified ? okDetail : failDetail,
      ...(requestId ? { requestId } : {}),
    });
  };

  const briefFn = opts.briefFn || brief.brief;
  const b = briefFn({
    stalledMinutes: opts.stalledMinutes,
    finishedMinutes: opts.finishedMinutes,
    limit: 300,
  });
  const pendingBySession = new Map(db.pending().map((q) => [q.sessionId, q]));

  // ---------- 1. 状态迁移 ----------
  for (const [sid, s] of cur) {
    const p = prev[sid];
    if (!p || p.status === s.status) continue;

    if (s.status === 'error') {
      emit(`error:${sid}:${s.lastId || 0}`, {
        type: 'error',
        sessionId: sid,
        title: s.title || s.lastText.slice(0, 40),
        detail: s.errorMessage.slice(0, 200),
      });
    } else if (p.status === 'error' && (s.status === 'idle' || s.status === 'started')) {
      emit(`recovered:${sid}:${now}`, {
        type: 'recovered',
        sessionId: sid,
        title: s.title || '',
        detail: `从 error 恢复到 ${s.status}`,
      });
    }
    if (p.status === 'started' && s.status !== 'started' && s.lastRole === 'assistant') {
      emit(`finished:${sid}:${s.lastId || 0}`, {
        type: 'finished',
        sessionId: sid,
        title: s.title || '',
        detail: s.lastText.slice(0, 160),
      });
    }
  }

  // ---------- 2. 新提问 ----------
  for (const [sid, q] of pendingBySession) {
    const detail = db.questionnaireDetail(q.requestId);
    const decision = policyMod.decideQuestion(detail, { policy, idleSeconds: effectiveIdle });
    const isNew = !prev[sid] || !(prev[sid].pendingIds || []).includes(q.requestId);

    if (isNew) {
      emit(`question:${q.requestId}`, {
        type: 'question',
        sessionId: sid,
        title: q.question.slice(0, 80),
        detail: `风险=${decision.risk.level}；${decision.why}`,
        requestId: q.requestId,
        risk: decision.risk.level,
        riskReasons: decision.risk.reasons,
      });
    }

    if (decision.action === 'auto_answer') {
      await runAutoAction({
        tool: 'minimax_answer_question',
        summaryArgs: { requestId: q.requestId },
        execArgs: { requestId: q.requestId, preview: false, force: true },
        why: decision.why,
        sessionId: sid,
        requestId: q.requestId,
        eventKey: `auto_answer:${q.requestId}`,
        eventTitle: q.question.slice(0, 60),
        okDetail: '问卷已代答并入库',
        failDetail: '问卷提交未确认',
        fallbackReason: '问卷提交待确认',
        includeStatus: true,
      });
    } else if (decision.action === 'ask_human') {
      needsHuman.push({
        sessionId: sid,
        requestId: q.requestId,
        title: q.question.slice(0, 80),
        risk: decision.risk.level,
        reasons: decision.risk.reasons,
        why: decision.why,
      });
    }
  }

  // ---------- 3. 卡住的会话 ----------
  for (const item of b.items) {
    if (item.kind !== 'stalled') continue;
    const s = cur.get(item.sessionId);
    if (!s || pendingBySession.has(item.sessionId)) continue;

    emit(`stalled:${item.sessionId}:${s.lastId || 0}`, {
      type: 'stalled',
      sessionId: item.sessionId,
      title: s.title || '',
      detail: `末条是你的指令，${item.age}没人回`,
    });

    const lastNudge = prev[item.sessionId]?.nudgedAt
      ? Math.round((now - prev[item.sessionId].nudgedAt) / 60000)
      : undefined;
    const decision = policyMod.decideNudge(s, {
      policy,
      idleSeconds: effectiveIdle,
      lastNudgeMinutes: lastNudge,
    });
    if (decision.action !== 'auto_nudge') {
      if (decision.why && !/冷却中/.test(decision.why)) {
        needsHuman.push({ sessionId: item.sessionId, reason: decision.why });
      }
      continue;
    }

    await runAutoAction({
      tool: 'minimax_send_message',
      summaryArgs: { sessionId: item.sessionId },
      execArgs: { sessionId: item.sessionId, message: policy.autoNudge.message, send: true },
      why: decision.why,
      sessionId: item.sessionId,
      eventKey: `auto_nudge:${item.sessionId}:${s.lastId || 0}`,
      eventTitle: s.title || '',
      okDetail: '催促消息已入库',
      failDetail: '催促消息未确认',
      fallbackReason: '催促消息待确认',
      onPayload: (payload) => {
        if (payload?.sessionId) {
          if (!state.sessions[payload.sessionId]) state.sessions[payload.sessionId] = {};
          state.sessions[payload.sessionId].nudgedAt = now;
        }
      },
    });
  }

  // ---------- 4. 出错但没人管的会话 ----------
  for (const item of b.items) {
    if (item.kind !== 'error') continue;
    needsHuman.push({
      sessionId: item.sessionId,
      title: item.title,
      risk: 'n/a',
      why: item.why,
      next: item.next,
      handled: false,
    });
  }

  // ---------- 5. 后台任务失败 ----------
  for (const tf of b.taskFailures) {
    emit(`task_failed:${tf.sessionId}:${tf.failures}`, {
      type: 'task_failed',
      sessionId: tf.sessionId,
      title: tf.description || '',
      detail: `${tf.failures} 个 ${tf.kind} 任务失败：${tf.lastError}`.slice(0, 200),
    });
  }

  // ---------- 保存状态 ----------
  const nextSessions = {};
  for (const [sid, s] of cur) {
    const pendingItem = pendingBySession.get(sid);
    nextSessions[sid] = {
      status: s.status,
      lastId: s.lastId,
      lastRole: s.lastRole,
      lastMs: s.lastMs,
      pendingIds: pendingItem ? [pendingItem.requestId] : [],
      nudgedAt: state.sessions[sid]?.nudgedAt || null,
    };
  }
  const nextState = {
    version: 1,
    lastTick: now,
    sessions: nextSessions,
    emitted,
    lastRun: {
      at,
      idleSeconds: idle,
      events: events.length,
      actions: actions.length,
      needsHuman: needsHuman.length,
    },
  };
  saveState(nextState);
  appendEvents(events);

  const counts = events.reduce((acc, e) => {
    acc[e.type] = (acc[e.type] || 0) + 1;
    return acc;
  }, {});

  const result = {
    at,
    idleSeconds: idle,
    policy: { mode: policy.mode, riskCeiling: policy.riskCeiling, minIdleSeconds: policy.minIdleSeconds },
    dryRun,
    counts,
    events,
    actions,
    needsHuman,
    statePath: STATE_FILE,
    eventPath: EVENT_FILE,
    reportPath: REPORT_FILE,
  };
  writeReport(result, b);
  return result;
}

/** 只读：当前巡检状态（不跑新一轮）。 */
function status() {
  const st = loadState();
  return {
    statePath: STATE_FILE,
    eventPath: EVENT_FILE,
    policyPath: POLICY_FILE,
    policy: effectivePolicy(),
    lastRun: st.lastRun,
    trackedSessions: Object.keys(st.sessions).length,
    idleSeconds: idleSeconds(),
  };
}

/** 清掉状态（下次 tick 会重新建立基线，不产生事件）。 */
function reset() {
  try { fs.rmSync(STATE_FILE, { force: true }); } catch { /* 忽略 */ }
  return { reset: true, statePath: STATE_FILE };
}

module.exports = {
  tick,
  status,
  reset,
  readEvents,
  idleSeconds,
  snapshot,
  loadPolicy,
  savePolicy,
  effectivePolicy,
  loadState,
  STATE_FILE,
  EVENT_FILE,
  REPORT_FILE,
  POLICY_FILE,
};
