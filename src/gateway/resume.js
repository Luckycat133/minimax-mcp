'use strict';
/**
 * resume.js — 全自动断点续传（严格只读 SQLite，通过真实 CDP/Agent/Bot 控制恢复）
 *
 * 原则：
 *  1. 绝不直接写 SQLite（遵循 AGENTS.md 硬规则 #1），状态恢复只通过官方前端/Bot 接口触发。
 *  2. 只针对近期可见的根会话（parent_session_id IS NULL，非 peek/cron）或显式指定 sessionId，
 *     不复活历史遗留的古早错误会话或内部子代理任务。
 *  3. 尊重 MiniMax 客户端原生的 local_runtime_v2_session_auto_resume：在 resume_at_ms + grace window
 *     内静默让原生优先恢复，仅在原生未拉起时兜底触发续传。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('./db');
const { cdp } = require('./cdp');
const policyMod = require('./policy');
const { activateDesktop } = require('./desktop');

const BOT_STATE_PATH = path.join(os.homedir(), '.minimax', 'v2', 'plugin-data', 'liveboards', 'minimax-bot', 'state.json');

function stateDir() {
  return process.env.MINIMAX_MCP_HOME || path.join(os.homedir(), '.minimax-mcp');
}

function historyFilePath() {
  return path.join(stateDir(), 'resume-history.json');
}

function loadHistory() {
  try {
    const raw = JSON.parse(fs.readFileSync(historyFilePath(), 'utf8'));
    if (raw && typeof raw === 'object') {
      return {
        lastResetCheck: Number(raw.lastResetCheck || 0),
        resumed: raw.resumed && typeof raw.resumed === 'object' ? raw.resumed : {},
      };
    }
  } catch { /* ignore */ }
  return { lastResetCheck: 0, resumed: {} };
}

function saveHistory(history) {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(historyFilePath(), `${JSON.stringify(history, null, 2)}\n`);
  } catch { /* 持久化失败不阻断主流程 */ }
}

function loadBotRegistry(botStatePath = BOT_STATE_PATH) {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(botStatePath, 'utf8'));
    const chats = Array.isArray(raw.chats) ? raw.chats : [];
    const byChatId = new Map(chats.map((c) => [c.id, c]));
    for (const [scope, subMap] of Object.entries(raw.sessions || {})) {
      if (!subMap || typeof subMap !== 'object') continue;
      for (const [botId, sub] of Object.entries(subMap)) {
        if (sub && sub.sessionId) {
          map.set(sub.sessionId, {
            scope,
            botId,
            pending: Boolean(byChatId.get(scope)?.pending?.length),
          });
        }
      }
    }
  } catch { /* ignore */ }
  return map;
}

/**
 * 读取客户端原生自动续传表（若旧库或隔离测试库无此表则安全降级为空 Map）。
 */
function loadNativeAutoResumeMap(queryFn = db.query) {
  const map = new Map();
  try {
    const rows = queryFn(
      'select session_id, turn_id, resume_at_ms, interrupted_at_ms, auto_retry_count, model_name, updated_at_ms ' +
      'from local_runtime_v2_session_auto_resume'
    );
    for (const r of rows) {
      map.set(r.session_id, {
        turnId: r.turn_id,
        resumeAtMs: Number(r.resume_at_ms || 0),
        interruptedAtMs: Number(r.interrupted_at_ms || 0),
        autoRetryCount: Number(r.auto_retry_count || 0),
        modelName: r.model_name || null,
        updatedAtMs: Number(r.updated_at_ms || 0),
      });
    }
  } catch { /* 缺表时兼容 */ }
  return map;
}

function isQuotaErrorText(msg) {
  return /(2056|42212|Token Plan|用量上限|usage limit)/i.test(String(msg || ''));
}

/**
 * 扫描当前因额度耗尽 (2056) 或队列暂停而挂起的会话（严格只读 SQLite）。
 */
function scanQuotaSessions(opts = {}) {
  const { sessionId = null, limit = 50, queryFn = db.query, botStatePath = BOT_STATE_PATH } = opts;
  const botMap = loadBotRegistry(botStatePath);
  const nativeMap = loadNativeAutoResumeMap(queryFn);

  const whereClause = sessionId
    ? 's.session_id = ?'
    : "s.archived = 0 and coalesce(s.visibility, 'visible') <> 'hidden' and coalesce(s.session_kind, 'unknown') not in ('peek', 'cron') and s.parent_session_id is null";
  const params = sessionId ? [sessionId, limit] : [limit];

  let rows;
  try {
    rows = queryFn(
      'select s.session_id, s.title, s.session_kind, s.parent_session_id, s.status, s.error_message, s.updated_at_ms, ' +
      '(select cause from local_runtime_queue_pauses qp where qp.session_id = s.session_id limit 1) as pause_cause, ' +
      '(select paused_at_ms from local_runtime_queue_pauses qp where qp.session_id = s.session_id limit 1) as pause_time_ms, ' +
      "(select count(*) from local_runtime_queue_items qi where qi.session_id = s.session_id and qi.status = 'queued') as queued_count " +
      `from local_runtime_sessions s where ${whereClause} ` +
      'order by s.updated_at_ms desc limit ?',
      params
    );
  } catch {
    // 兼容极简测试表结构（缺 parent_session_id / visibility 等列）
    const fallbackWhere = sessionId ? 's.session_id = ?' : 'coalesce(s.archived, 0) = 0';
    rows = queryFn(
      'select s.session_id, s.title, s.status, s.error_message, s.updated_at_ms ' +
      `from local_runtime_sessions s where ${fallbackWhere} order by s.updated_at_ms desc limit ?`,
      params
    );
  }

  const results = [];
  for (const r of rows) {
    const quotaError = r.status === 'error' && isQuotaErrorText(r.error_message);
    const hasQueuePause = Boolean(r.pause_cause) || Number(r.queued_count || 0) > 0;
    if (!quotaError && !hasQueuePause) continue;

    const botInfo = botMap.get(r.session_id) || null;
    const type = botInfo ? 'bot' : (r.session_kind === 'channel' ? 'channel' : 'native');
    results.push({
      sessionId: r.session_id,
      title: r.title || '(无标题)',
      type,
      status: r.status,
      errorMessage: r.error_message || '',
      updatedAtMs: Number(r.updated_at_ms || 0),
      pausedAtMs: r.pause_time_ms ? Number(r.pause_time_ms) : null,
      pauseCause: r.pause_cause || null,
      queuedCount: Number(r.queued_count || 0),
      hasQueuePause,
      isQuotaError: quotaError,
      isChildSession: Boolean(r.parent_session_id),
      nativeAutoResume: nativeMap.get(r.session_id) || null,
      botInfo,
    });
  }
  return results;
}

/**
 * 在额度恢复后按策略自动续传挂起会话。
 */
async function autoResume(opts = {}) {
  const {
    sessionId = null,
    dryRun = false,
    limit = 2,
    policy: rawPolicy = {},
    idleSeconds = undefined,
    ignoreIdle = false,
    explicit = Boolean(sessionId),
    now = Date.now(),
    cdpDriver = cdp,
    execute = null,
    activateFn = activateDesktop,
    botClient = null,
    queryFn = db.query,
    history = loadHistory(),
    quotaOverride = null,
  } = opts;

  const policy = {
    ...policyMod.DEFAULT_POLICY,
    ...rawPolicy,
    autoResume: { ...policyMod.DEFAULT_POLICY.autoResume, ...(rawPolicy.autoResume || {}) },
  };
  const resumeCfg = policy.autoResume;

  const candidates = scanQuotaSessions({ sessionId, limit: sessionId ? 1 : 30, queryFn });
  if (!candidates.length) {
    return { ok: true, dryRun, quotaAvailable: null, resumedCount: 0, skippedCount: 0, waitingCount: 0, results: [] };
  }

  let quota = quotaOverride;
  if (!quota) {
    const cdpUp = await cdpDriver.isAvailable().catch(() => false);
    if (!cdpUp) {
      return {
        ok: true,
        dryRun,
        quotaAvailable: null,
        error: 'CDP 离线，暂无法确认额度是否恢复',
        resumedCount: 0,
        skippedCount: 0,
        waitingCount: 0,
        results: [],
      };
    }
    quota = await cdpDriver.getQuotaStatus().catch(() => null);
  }

  if (!quota || quota.isLimited) {
    return {
      ok: true,
      dryRun,
      quotaAvailable: false,
      quotaStatus: quota || null,
      resumedCount: 0,
      skippedCount: 0,
      waitingCount: candidates.length,
      results: [],
    };
  }

  const results = [];
  let resumedCount = 0;
  let skippedCount = 0;
  let waitingCount = 0;
  let activated = false;

  let hasActiveRunning = Boolean(opts.hasActiveRunning);
  if (!explicit && opts.hasActiveRunning === undefined) {
    try {
      const runningRows = queryFn(
        "select count(*) as n from local_runtime_sessions where archived = 0 and parent_session_id is null and status = 'started'"
      );
      hasActiveRunning = Number(runningRows?.[0]?.n || 0) > 0;
    } catch { /* 兼容极简测试表 */ }
  }

  const bot = botClient || require('./bot').botClient;
  const runTool = execute || require('../mcp/handler').callTool;

  for (const s of candidates) {
    if (resumedCount >= limit) break;

    const lastResumedAt = Number(history.resumed[s.sessionId] || 0);
    const hasNewActivity = Boolean(
      (s.updatedAtMs && lastResumedAt && s.updatedAtMs > lastResumedAt) ||
      (s.pausedAtMs && lastResumedAt && s.pausedAtMs > lastResumedAt)
    );
    const lastResumeMinutes = lastResumedAt ? Math.round((now - lastResumedAt) / 60000) : undefined;

    const decision = policyMod.decideResume(
      { ...s, hasNewActivity },
      { policy, idleSeconds, ignoreIdle, explicit, hasActiveRunning, lastResumeMinutes, now }
    );

    if (decision.action === 'wait_native') {
      waitingCount += 1;
      results.push({
        sessionId: s.sessionId,
        title: s.title,
        type: s.type,
        waitingNative: true,
        waitSeconds: decision.waitSeconds,
        why: decision.why,
      });
      continue;
    }

    if (decision.action !== 'auto_resume') {
      skippedCount += 1;
      results.push({
        sessionId: s.sessionId,
        title: s.title,
        type: s.type,
        skipped: true,
        why: decision.why,
      });
      continue;
    }

    if (dryRun) {
      resumedCount += 1;
      results.push({
        sessionId: s.sessionId,
        title: s.title,
        type: s.type,
        tool: s.type === 'bot' ? 'minimax_bot' : 'minimax_agent',
        planned: true,
        why: decision.why,
      });
      continue;
    }

    try {
      let ok = false;
      let verified = null;
      let detail = null;
      let error = null;

      if (s.type === 'bot' && s.botInfo?.scope) {
        const res = await bot.resumePending(s.botInfo.scope);
        ok = Boolean(res && !res.error);
        verified = ok;
        detail = res;
      } else {
        if (!activated && typeof activateFn === 'function') {
          await activateFn();
          activated = true;
        }
        const toolRes = await runTool('minimax_agent', {
          sessionId: s.sessionId,
          message: resumeCfg.message,
          send: true,
          force: true,
        });
        const payload = parseToolPayload(toolRes);
        ok = toolRes?.isError !== true && payload?.verified !== false;
        verified = payload?.verified ?? ok;
        detail = payload;
        if (!ok) error = payload?.error || payload?.note || '续传消息未确认';
      }

      history.resumed[s.sessionId] = now;
      if (ok) resumedCount += 1;
      results.push({
        sessionId: s.sessionId,
        title: s.title,
        type: s.type,
        tool: s.type === 'bot' ? 'minimax_bot' : 'minimax_agent',
        ok,
        verified,
        why: decision.why,
        ...(error ? { error } : {}),
        detail,
      });
    } catch (err) {
      history.resumed[s.sessionId] = now;
      results.push({
        sessionId: s.sessionId,
        title: s.title,
        type: s.type,
        tool: s.type === 'bot' ? 'minimax_bot' : 'minimax_agent',
        ok: false,
        verified: false,
        why: decision.why,
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  if (!dryRun && results.some((r) => !r.skipped && !r.waitingNative)) {
    history.lastResetCheck = now;
    saveHistory(history);
  }

  return {
    ok: true,
    dryRun,
    quotaAvailable: true,
    quotaStatus: quota,
    resumedCount,
    skippedCount,
    waitingCount,
    results,
  };
}

function parseToolPayload(res) {
  try {
    return JSON.parse(res.content[0].text);
  } catch {
    return null;
  }
}

module.exports = {
  scanQuotaSessions,
  autoResume,
  loadHistory,
  saveHistory,
  loadNativeAutoResumeMap,
  isQuotaErrorText,
};
