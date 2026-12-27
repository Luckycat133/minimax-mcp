'use strict';

/**
 * db-queries.js — MiniMax Code 本地状态只读查询与问卷解析辅助。
 */

const core = require('./db-core');

const {
  safeParse,
  query,
  one,
  localTime,
  clip,
  extractFocusSnippet,
  escapeLike,
} = core;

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
  messageText,
  firstUserText,
  search,
  pending,
  tasks,
  recentlyTouchedSessions,
  sessionMeta,
  questionnaireDetail,
  suggestAnswer,
};
