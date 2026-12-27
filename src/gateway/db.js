'use strict';

/**
 * db.js — MiniMax Code 本地状态只读访问层（会话、搜索、问卷与任务查询）。
 */

const core = require('./db-core');
const turns = require('./db-turns');
const queries = require('./db-queries');

const {
  DB_PATH,
  dbExists,
  safeParse,
  query,
  one,
  optionalCount,
  localTime,
  compactText,
  clip,
  escapeLike,
} = core;

const {
  messageText,
  search,
  pending,
  tasks,
  recentlyTouchedSessions,
  sessionMeta,
  questionnaireDetail,
  suggestAnswer,
} = queries;

function status() {
  if (!dbExists()) {
    return { dbPath: DB_PATH, dbFound: false, running: false };
  }
  const row = one(
    'select count(distinct session_id) as sessions, count(*) as messages, ' +
    'max(created_at_ms) as lastActivityMs from local_runtime_message_rows'
  );
  const running = one('select count(*) as n from local_runtime_background_tasks where ended_at_ms is null');
  return {
    dbPath: DB_PATH,
    dbFound: true,
    sessions: Number(row?.sessions || 0),
    messages: Number(row?.messages || 0),
    lastActivity: localTime(row?.lastActivityMs),
    runningTasks: Number(running?.n || 0),
    pausedQueues: optionalCount('select count(*) as n from local_runtime_queue_pauses'),
    queuedItems: optionalCount("select count(*) as n from local_runtime_queue_items where status = 'queued'"),
  };
}

function listSessions(limit = 20) {
  const rows = query(
    "with recent as (select session_id, count(*) as messages, max(created_at_ms) as lastActivityMs " +
    "from local_runtime_message_rows group by session_id order by lastActivityMs desc, session_id limit ?) " +
    "select recent.*, datetime(lastActivityMs/1000,'unixepoch','localtime') as lastActivity, " +
    `${queries.firstUserText('recent.session_id')} as firstUserMessage ` +
    "from recent order by lastActivityMs desc, session_id",
    [limit]
  );
  return rows.map((r, i) => ({
    index: i + 1,
    sessionId: r.session_id,
    messages: Number(r.messages),
    lastActivity: r.lastActivity,
    lastActivityMs: Number(r.lastActivityMs),
    firstUserMessage: clip(r.firstUserMessage, 90),
  }));
}

/** Read the latest message once per active session. Queue tables are only needed by brief. */
function recentSessionActivity(limit, includeQueue = false) {
  const summary = includeQueue
    ? `(SELECT cause FROM local_runtime_queue_pauses WHERE session_id = s.session_id) AS queue_pause_cause,
       (SELECT count(*) FROM local_runtime_queue_items WHERE session_id = s.session_id AND status = 'queued') AS queued_items,
       (SELECT count(*) FROM local_runtime_message_rows WHERE session_id = s.session_id) AS msgs`
    : 'm.id AS last_id';
  return module.exports.query(
    `SELECT s.session_id, s.title, s.status, s.updated_at_ms, s.error_message, ${summary},
            m.role AS last_role, m.created_at_ms AS last_ms,
            substr(${messageText('m.data_json')}, 1, 200) AS last_text
     from local_runtime_sessions s
     LEFT JOIN local_runtime_message_rows m ON m.session_id = s.session_id AND m.id = (
       SELECT id FROM local_runtime_message_rows WHERE session_id = s.session_id ORDER BY id DESC LIMIT 1
     )
     WHERE s.archived = 0 ORDER BY s.updated_at_ms DESC LIMIT ?`,
    [limit]
  );
}

function sessionNotFoundMessage(sessionArg) {
  return `找不到会话或前缀不唯一: ${sessionArg}。请使用完整 sessionId`;
}

function resolveSession(arg) {
  if (arg === undefined || arg === null || arg === '') return null;
  const asString = String(arg).trim();
  if (!asString) return null;
  if (/^\d+$/.test(asString)) {
    const idx = Number(asString);
    if (idx < 1 || idx > 500) return null;
    return listSessions(idx)[idx - 1]?.sessionId || null;
  }
  const exact = one(
    "select session_id from local_runtime_sessions where session_id = ? " +
    "union select session_id from local_runtime_message_rows where session_id = ? limit 1",
    [asString, asString]
  );
  if (exact) return exact.session_id;
  const prefix = `${escapeLike(asString)}%`;
  const matches = query(
    "select session_id from local_runtime_sessions where session_id like ? escape '\\' " +
    "union select session_id from local_runtime_message_rows where session_id like ? escape '\\' limit 2",
    [prefix, prefix]
  );
  return matches.length === 1 ? matches[0].session_id : null;
}

function requireSession(sessionId, { allowUndefined = false } = {}) {
  if (sessionId === undefined && allowUndefined) return null;
  const sid = resolveSession(sessionId);
  if (!sid) throw new Error(sessionNotFoundMessage(sessionId));
  return sid;
}

function readSession(sessionArg, limit = 30, includeThinking = false, before = null, maxChars = 0) {
  const sid = resolveSession(sessionArg);
  if (!sid) return { error: sessionNotFoundMessage(sessionArg) };
  return readSessionMessages(sid, limit, includeThinking, before, maxChars);
}

function limitMessageText(message, field, maxChars) {
  const text = message[field];
  if (!maxChars || typeof text !== 'string' || text.length <= maxChars) return;
  let chars = 0;
  let end = 0;
  for (const char of text) {
    chars += 1;
    if (chars <= maxChars) end += char.length;
  }
  if (chars <= maxChars) return;
  message[field] = text.slice(0, end);
  message[field + 'Chars'] = chars;
  message[field + 'Truncated'] = true;
}

function readSessionMessages(sid, limit, includeThinking = false, before = null, maxChars = 0) {
  const withThinking = includeThinking === true;
  const useBefore = Number.isFinite(Number(before)) && Number(before) > 0;
  // Keep bounded text previews inside SQLite: CLI output has a fixed byte
  // budget, even when the caller only wants a few code points of a large row.
  const bounded = Number.isSafeInteger(maxChars) && maxChars > 0 && maxChars < 2147483647;
  const fields = withThinking ? ['content', 'thinking'] : ['content'];
  // SQLite TEXT length/substr and CLI JSON output stop at an embedded NUL.
  // Quote only those strings before the CLI boundary and preview them in JS.
  const markNul = fields.map(field =>
    `typeof(${field})='text' and instr(${field},char(0)) > 0 as ${field}Nul`).join(', ');
  const selectFields = fields.flatMap(field => {
    const preview = bounded ? `when typeof(${field})='text' then substr(${field},1,?) ` : '';
    const projections = [
      `case when ${field}Nul then json_quote(${field}) ${preview}else ${field} end as ${field}`,
      `${field}Nul`,
    ];
    if (bounded) projections.push(
      `case when not ${field}Nul and typeof(${field})='text' then length(${field}) end as ${field}Chars`
    );
    return projections;
  }).join(', ');
  const rows = query(
    // Probe one extra ID, not one extra payload. A large previous message must
    // not consume the sqlite3 output budget of the visible page.
    "with ids as (select session_id, id from local_runtime_message_rows where session_id=? " +
    (useBefore ? 'and id < ? ' : '') +
    "order by id desc limit ?), page as (select * from ids order by id desc limit ?), payload as (" +
    "select m.id, m.role, m.created_at_ms, (select count(*) from ids) as probedCount, " +
    "case when json_valid(data_json) then json_extract(data_json,'$.msg_content') end as content, " +
    (withThinking ? "case when json_valid(data_json) then json_extract(data_json,'$.thinking_content') end as thinking, " : '') +
    "case when json_valid(data_json) then json_extract(data_json,'$.tool_calls') end as toolCalls " +
    "from page join local_runtime_message_rows m using (session_id, id)), " +
    `marked as (select *, ${markNul} from payload) ` +
    `select id, role, created_at_ms, probedCount, toolCalls, ${selectFields} from marked order by id desc`,
    [sid, ...(useBefore ? [Number(before)] : []), limit + 1, limit, ...(bounded ? fields.map(() => maxChars) : [])]
  );
  const hasMore = Number(rows[0]?.probedCount ?? 0) > limit;
  const messages = rows.reverse().map((r) => {
    for (const field of fields) {
      if (r[field + 'Nul']) r[field] = JSON.parse(r[field]);
    }
    const m = {
      id: Number(r.id),
      role: r.role,
      time: localTime(r.created_at_ms),
      content: typeof r.content === 'string' ? r.content : String(r.content ?? ''),
    };
    const calls = safeParse(r.toolCalls);
    if (Array.isArray(calls)) {
      m.tools = calls.map((c) => c?.tool_name).filter(Boolean);
    }
    if (withThinking && r.thinking) m.thinking = r.thinking;
    for (const field of fields) {
      if (bounded && r[field + 'Chars'] > maxChars) {
        m[field + 'Chars'] = r[field + 'Chars'];
        m[field + 'Truncated'] = true;
      } else {
        // Non-text legacy payloads retain their original conversion rules.
        limitMessageText(m, field, maxChars);
      }
    }
    return m;
  });
  return {
    sessionId: sid,
    returned: messages.length,
    oldestId: messages.length ? messages[0].id : null,
    hasMore,
    messages,
  };
}

function tailSessions(count = 3, perSession = 2, maxChars = 0) {
  return listSessions(count).map((s) => ({
    ...s,
    latest: readSessionMessages(s.sessionId, perSession, false, null, maxChars).messages,
  }));
}

module.exports = {
  DB_PATH,
  dbExists,
  safeParse,
  query,
  status,
  listSessions,
  recentSessionActivity,
  recentlyTouchedSessions,
  sessionMeta,
  resolveSession,
  requireSession,
  readSession,
  tailSessions,
  search,
  pending,
  questionnaireDetail,
  suggestAnswer,
  tasks,
  localTime,
  compactText,
  clip,
  ...turns,
};