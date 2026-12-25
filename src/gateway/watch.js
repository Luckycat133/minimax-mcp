'use strict';
/**
 * watch.js — 主动巡检：比对两次快照，产出事件，并按策略执行低风险动作。
 */

const fs = require('node:fs');
const db = require('./db');
const brief = require('./brief');
const policyMod = require('./policy');
const io = require('./watch-io');

const {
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
} = io;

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

  // 1. 状态迁移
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

  // 2. 新提问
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

  // 3. 卡住的会话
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

  // 4. 出错但没人管的会话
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

  // 5. 后台任务失败
  for (const tf of b.taskFailures) {
    emit(`task_failed:${tf.sessionId}:${tf.failures}`, {
      type: 'task_failed',
      sessionId: tf.sessionId,
      title: tf.description || '',
      detail: `${tf.failures} 个 ${tf.kind} 任务失败：${tf.lastError}`.slice(0, 200),
    });
  }



  // ---------- 6. 额度恢复断点自动续传 ----------
  const runAutoResume = opts.autoResume === true || (opts.autoResume !== false && !opts.briefFn);
  if (runAutoResume && actionBudget > 0 && policy.mode === 'act' && policy.autoResume?.enabled !== false) {
    try {
      const { autoResume } = require('./resume');
      const runner = opts.autoResumeFn || autoResume;
      const rResume = await runner({
        dryRun,
        limit: actionBudget,
        policy,
        idleSeconds: idle === null ? undefined : idle,
        execute,
      });
      if (rResume && Array.isArray(rResume.results)) {
        for (const item of rResume.results) {
          if (item.skipped || item.waitingNative || item.waitingQuota) continue;
          if (!dryRun) actionBudget = Math.max(0, actionBudget - 1);
          actions.push({
            tool: item.tool || 'minimax_agent',
            args: { sessionId: item.sessionId },
            why: item.why || '额度恢复后自动断点续传',
            ...(dryRun ? { planned: true } : { ok: Boolean(item.ok), verified: item.verified }),
          });
          emit(`auto_resume:${item.sessionId}:${now}`, {
            type: 'auto_resume',
            sessionId: item.sessionId,
            title: item.title || '',
            detail: dryRun
              ? `计划自动续传 (${item.type || 'native'})`
              : item.ok
                ? `已自动续传 (${item.type || 'native'})`
                : `自动续传未确认: ${item.error || '未知原因'}`,
          });
          if (!dryRun && !item.ok) {
            needsHuman.push({ sessionId: item.sessionId, title: item.title, reason: item.error || '自动续传失败' });
          }
        }
      }
    } catch (err) {
      if (process.env.DEBUG_MINIMAX_MCP) {
        console.error('[watch] autoResume failed:', err?.message || err);
      }
    }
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
