'use strict';

/**
 * db-turns.js — 轮次状态核对、用户消息入库确认与结果等待。
 */

const { setTimeout: delay } = require('node:timers/promises');
const { query, one, localTime } = require('./db-core');

let hasTurnReceipts = false;

function supportsTurnReceipts() {
  if (!hasTurnReceipts) {
    const schema = one(`
      select exists(select 1 from sqlite_master where name = 'local_runtime_turn_ingress')
        and exists(select 1 from pragma_table_info('local_runtime_message_rows') where name = 'turn_id') as supported
    `);
    hasTurnReceipts = Boolean(schema?.supported);
  }
  return hasTurnReceipts;
}

function activeTurn(sessionId) {
  if (!supportsTurnReceipts() || !one("select 1 from sqlite_master where name = 'local_runtime_session_locks'")) {
    throw new Error('当前 MiniMax 数据库不支持按轮次核对停止结果');
  }
  return one(`
    select t.turn_id as turnId from local_runtime_turn_ingress t
    join local_runtime_session_locks l on l.session_id = t.session_id
    where t.session_id = ? and t.status = 'accepted'
      and l.owner_kind = 'turn' and l.expires_at_ms > ?
    order by t.accepted_sequence desc limit 1
  `, [sessionId, Date.now()]);
}

function turnOutcome(sessionId, turnId) {
  return one(`
    select status, completed_at_ms as completedAtMs from local_runtime_turn_ingress
    where session_id = ? and turn_id = ?
  `, [sessionId, turnId]);
}

function turnForMessage(sessionId, messageId) {
  return one(`
    select t.turn_id as turnId, t.status from local_runtime_message_rows m
    join local_runtime_turn_ingress t on t.session_id = m.session_id and t.turn_id = m.turn_id
    where m.session_id = ? and m.id = ? and m.role = 'user'
  `, [sessionId, messageId]);
}

/** 单次检查，不在轮询器内等待。 */
function checkResult(sessionId, afterMessageId) {
  const turnStatus = afterMessageId > 0 && supportsTurnReceipts() ? `(
    select i.status from local_runtime_message_rows m
    join local_runtime_turn_ingress i on m.session_id = i.session_id and i.turn_id = m.turn_id
    where m.session_id = t.session_id and m.id = t.after_id and m.role = 'user'
  )` : 'null';
  const state = one(`
    with target(session_id, after_id) as (values (?, ?)),
    next_turn as (
      select m.id from local_runtime_message_rows m, target t
      where t.after_id > 0 and m.session_id = t.session_id and m.role = 'user' and m.id > t.after_id
      order by m.id limit 1
    ),
    latest as (
      select m.id from local_runtime_message_rows m, target t
      where m.session_id = t.session_id and m.id > t.after_id
        and m.id < coalesce((select id from next_turn), 9223372036854775807)
      order by m.id desc limit 1
    ),
    reply_candidates as (
      select m.id, case when json_valid(m.data_json) then
        case when json_type(m.data_json,'$.msg_content') = 'text'
          then json_extract(m.data_json,'$.msg_content') end
      end as text
      from local_runtime_message_rows m, target t
      where m.session_id = t.session_id and m.role = 'assistant' and m.id <= (select id from latest)
        and m.id > max(t.after_id, coalesce((
          select max(u.id) from local_runtime_message_rows u
          where u.session_id = t.session_id and u.role = 'user' and u.id <= (select id from latest)
        ), 0))
    ),
    reply as (
      select id, text from reply_candidates
      -- Skip malformed/non-text/blank rows before LIMIT 1 so a bad trailer cannot hide a reply.
      where trim(text, char(
          9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,
          8232,8233,8239,8287,12288,65279
        )) <> ''
      order by id desc limit 1
    )
    select s.status, s.error_message, ${turnStatus} as turnStatus,
      (select id from latest) as lastSeen,
      (select id from next_turn) as nextTurn,
      (select id from reply) as replyId,
      (select text from reply) as replyText
    from target t left join local_runtime_sessions s on s.session_id = t.session_id
  `, [sessionId, afterMessageId]);
  const text = String(state.replyText ?? '').trim();
  const best = text ? { id: Number(state.replyId), text } : null;
  const { nextTurn } = state;
  const aborted = state.turnStatus === 'aborted' || (state.status === 'aborted' && !nextTurn && !state.turnStatus);
  return {
    status: aborted ? 'aborted' : state.status,
    aborted,
    error: state.status === 'error' && !nextTurn ? state.error_message : null,
    lastSeen: state.lastSeen ?? afterMessageId,
    best,
    superseded: !aborted && Boolean(nextTurn && !best),
    done: !aborted && (state.status === 'idle' || Boolean(nextTurn)) && Boolean(best),
  };
}

/** 等一个会话跑完（异步实现，避免阻塞事件循环）。 */
async function waitForResult(sessionId, afterMessageId, timeoutSeconds = 300, intervalMs = 3000, shouldStop = null) {
  const started = Date.now();
  const deadline = started + timeoutSeconds * 1000;
  let state = checkResult(sessionId, afterMessageId);
  while (!state.done && !state.superseded && !state.aborted && state.status !== 'error' && Date.now() < deadline && !shouldStop?.()) {
    await delay(Math.max(0, Math.min(intervalMs, deadline - Date.now())));
    if (shouldStop?.()) break;
    state = checkResult(sessionId, afterMessageId);
  }
  const cancelled = shouldStop?.() === true;
  const done = state.done && !cancelled;
  const note = cancelled ? '客户端已取消等待'
    : state.superseded ? '会话已进入下一轮，本轮没有可确认的助手回复'
      : state.aborted ? '轮次已停止'
        : state.status === 'error' ? '会话执行失败'
          : state.status === 'idle' ? '当前轮次还没有可返回的助手回复'
            : '当前轮次还未完成';
  return {
    done,
    sessionId,
    waitedSeconds: Math.round((Date.now() - started) / 1000),
    lastAssistantMessageId: state.best?.id ?? null,
    result: state.best?.text ?? null,
    status: state.status,
    ...(done ? { waitedAt: localTime(Date.now()) } : { note }),
    ...(cancelled ? { cancelled } : {}),
    ...(state.error ? { error: state.error } : {}),
  };
}

/** 取当前最大消息 id，用于发送后判断有没有真的入库。 */
function maxMessageId() {
  const row = one('select coalesce(max(id),0) as m from local_runtime_message_rows');
  return Number(row?.m || 0);
}

const normalizeMessageText = (value) => String(value ?? '').replace(/\r\n?/g, '\n').trim();

/** 在本次提交的基线之后核对完整正文和目标会话。 */
async function waitForUserMessage(afterId, message, { sessionId, newSession, tries = 16, intervalMs = 500 } = {}) {
  const needle = normalizeMessageText(message);
  for (let i = 0; i < tries; i += 1) {
    const rows = query(
      "select id, session_id, case when json_valid(data_json) then " +
      "case when json_type(data_json,'$.msg_content') = 'text' " +
      "then json_extract(data_json,'$.msg_content') end end as content " +
      "from local_runtime_message_rows where role='user' and id > ? " +
      (sessionId ? 'and session_id = ? ' : '') +
      (newSession ? 'and not exists (select 1 from local_runtime_message_rows older ' +
        'where older.session_id = local_runtime_message_rows.session_id and older.id <= ?) ' : '') +
      'order by id',
      [afterId, ...(sessionId ? [sessionId] : []), ...(newSession ? [afterId] : [])]
    );
    const hits = rows.filter((row) => typeof row.content === 'string' && normalizeMessageText(row.content) === needle);
    if (hits.length === 1) {
      return { ok: true, messageId: Number(hits[0].id), sessionId: hits[0].session_id };
    }
    if (hits.length > 1) break;
    if (i < tries - 1) await delay(intervalMs);
  }
  return { ok: false };
}

module.exports = {
  activeTurn,
  turnOutcome,
  turnForMessage,
  checkResult,
  waitForResult,
  maxMessageId,
  waitForUserMessage,
};
