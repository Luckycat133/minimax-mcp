'use strict';
/**
 * resume-store.js — 断点续传历史持久化、Bot 注册表读取与受限会话扫描（严格只读 SQLite）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('./db');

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

function saveHistory(history) {
  try {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    writeFileAtomic(historyFilePath(), `${JSON.stringify(history, null, 2)}\n`, 0o600);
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
 * 读取客户端原生自动续传表（若旧库或隔离测试库无此表则安全降级为空 Map，不污染 stderr）。
 */
function loadNativeAutoResumeMap(queryFn = db.query) {
  const map = new Map();
  try {
    if (queryFn === db.query) {
      const exists = queryFn(
        "select name from sqlite_master where type = 'table' and name = 'local_runtime_v2_session_auto_resume' limit 1"
      );
      if (!Array.isArray(exists) || exists.length === 0) return map;
    }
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
 * 扫描当前请求受额度限制 (2056) 或队列暂停而挂起的会话（严格只读 SQLite）。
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

module.exports = {
  loadHistory,
  saveHistory,
  loadBotRegistry,
  loadNativeAutoResumeMap,
  isQuotaErrorText,
  scanQuotaSessions,
};
