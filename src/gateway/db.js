'use strict';

/**
 * db.js — MiniMax Code 本地状态只读访问层（会话、搜索、问卷与任务查询）。
 */

const core = require('./db-core');
const turns = require('./db-turns');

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
  extractFocusSnippet,
  escapeLike,
} = core;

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

// Used only with fixed, in-module SQL column names. Nested CASE avoids
// evaluating JSON functions on malformed rows regardless of WHERE evaluation order.
function messageText(column = 'data_json') {
  return `case when json_valid(${column}) then
    case when json_type(${column}, '$.msg_content') = 'text'
      then json_extract(${column}, '$.msg_content') end
    end`;
}

function firstUserText(sessionColumn) {
  const text = messageText();
  return `(select ${text} from local_runtime_message_rows
    where session_id = ${sessionColumn} and role = 'user' and ${text} is not null
    order by id limit 1)`;
}

function listSessions(limit = 20) {
  const rows = query(
    "with recent as (select session_id, count(*) as messages, max(created_at_ms) as lastActivityMs " +
    "from local_runtime_message_rows group by session_id order by lastActivityMs desc, session_id limit ?) " +
    "select recent.*, datetime(lastActivityMs/1000,'unixepoch','localtime') as lastActivity, " +
    `${firstUserText('recent.session_id')} as firstUserMessage ` +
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

function search(queryText, limit = 20, includeTitles = true) {
  const q = String(queryText ?? '').trim();
  if (!q) throw new Error('搜索关键词不能为空');
  const pattern = `%${escapeLike(q)}%`;

  const hits = [];
  if (includeTitles) {
    const titleRows = query(
      'select session_id, title, status, updated_at_ms from local_runtime_sessions ' +
      "where archived = 0 and title like ? escape '\\' " +
      'order by updated_at_ms desc limit ?',
      [pattern, Math.max(1, Math.min(limit, 20))]
    );
    for (const r of titleRows) {
      hits.push({
        kind: 'session',
        sessionId: r.session_id,
        title: r.title || '',
        status: r.status,
        time: localTime(r.updated_at_ms),
        snippet: extractFocusSnippet(r.title, q, 80),
      });
    }
  }

  const remaining = limit - hits.length;
  if (!remaining) return hits;
  const text = messageText();
  const rows = query(
    `select session_id, role, created_at_ms, ${text} as content
     from local_runtime_message_rows where (${text}) like ? escape '\\'
     order by id desc limit ?`,
    [pattern, remaining]
  );
  for (const r of rows) {
    hits.push({
      kind: 'message',
      sessionId: r.session_id,
      role: r.role,
      time: localTime(r.created_at_ms),
      snippet: extractFocusSnippet(r.content, q, 80),
    });
  }
  return hits;
}

function pending() {
  const rows = query(
    "select request_id, session_id, agent_name, status, " +
    "datetime(created_at/1000,'unixepoch','localtime') as createdAt, request_json " +
    "from questionnaire_requests where status='pending' order by created_at desc limit 50"
  );
  return rows.map((r) => {
    const j = safeParse(r.request_json);
    const question = j && typeof j === 'object'
      ? (j.question || j.prompt || j.title || clip(JSON.stringify(j), 200))
      : '';
    return {
      requestId: r.request_id,
      sessionId: r.session_id,
      agent: r.agent_name,
      createdAt: r.createdAt,
      question: clip(question, 400),
    };
  });
}

function tasks(limit = 20, statusFilter = null) {
  const rows = query(
    "select task_id, owner_session_id, kind, status, " +
    "datetime(created_at_ms/1000,'unixepoch','localtime') as createdAt, " +
    "datetime(updated_at_ms/1000,'unixepoch','localtime') as updatedAt " +
    "from local_runtime_background_tasks " +
    (statusFilter ? 'where status=? ' : '') +
    'order by updated_at_ms desc limit ?',
    statusFilter ? [statusFilter, limit] : [limit]
  );
  return rows.map((r) => ({
    taskId: r.task_id,
    sessionId: r.owner_session_id,
    kind: r.kind,
    status: r.status,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

function recentlyTouchedSessions(limit = 3) {
  const rows = query(
    'select session_id, title, status, updated_at_ms ' +
    'from local_runtime_sessions where archived = 0 ' +
    'order by updated_at_ms desc limit ?',
    [limit]
  );
  return rows.map((r) => ({
    sessionId: r.session_id,
    title: r.title || '',
    status: r.status,
    lastActivityMs: Number(r.updated_at_ms),
  }));
}

function sessionMeta(sessionId) {
  const row = one(
    `SELECT s.session_id, s.title, s.status, s.error_message, s.updated_at_ms, s.archived,
            ${firstUserText('target.id')} AS first_user_message
     FROM (SELECT ? AS id) target
     LEFT JOIN local_runtime_sessions s ON s.session_id = target.id LIMIT 1`,
    [sessionId]
  );
  const firstUserMessage = clip(row?.first_user_message, 80);
  if (!row || row.session_id == null) {
    return { sessionId, title: '', firstUserMessage, status: null };
  }
  return {
    sessionId: row.session_id,
    title: row.title || '',
    status: row.status,
    errorMessage: row.error_message || '',
    archived: Number(row.archived || 0),
    lastActivityMs: Number(row.updated_at_ms),
    firstUserMessage,
  };
}

function questionnaireDetail(requestId) {
  const row = one(
    'select request_id, session_id, agent_name, status, request_json, ' +
    "datetime(created_at/1000,'unixepoch','localtime') as createdAt, reply_payload " +
    'from questionnaire_requests where request_id = ?',
    [requestId]
  );
  if (!row) return null;
  const raw = safeParse(row.request_json);
  const parsed = raw && typeof raw === 'object' ? raw : {};
  const steps = (Array.isArray(parsed.steps) ? parsed.steps : []).map((s) => ({
    stepId: s.id,
    question: s.question || '',
    selectionMode: s.selectionMode || 'single',
    required: s.required !== false,
    allowOther: s.allowOther === true,
    options: (Array.isArray(s.options) ? s.options : []).map((o) => ({
      optionId: o.id,
      label: o.label || '',
      description: o.description || '',
      recommended: o.recommended === true,
    })),
  }));
  return {
    requestId: row.request_id,
    sessionId: row.session_id,
    agent: row.agent_name,
    status: row.status,
    createdAt: row.createdAt,
    title: parsed.title || '',
    replaceComposer: parsed.presentation?.replaceComposer === true,
    steps,
    answered: row.reply_payload ? safeParse(row.reply_payload) : null,
  };
}

function suggestAnswer(detail) {
  if (!detail) return null;
  const answers = detail.steps.map((s) => {
    const picked = s.options.filter((o) => o.recommended).map((o) => o.optionId);
    let fallback = picked.length ? picked : (s.options[0] ? [s.options[0].optionId] : []);
    if (s.selectionMode === 'single') fallback = fallback.slice(0, 1);
    return { stepId: s.stepId, selectedOptionIds: fallback, selectedOther: false };
  }).filter((answer, index) => answer.selectedOptionIds.length || detail.steps[index].required !== false);
  return {
    basis: '取每步 recommended 标记的选项；没有标记就取第一个',
    answers,
    replyPayload: {
      schemaVersion: 2,
      requestId: detail.requestId,
      answers,
    },
  };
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
