'use strict';

/** handler-legacy.js — MCP 响应包装、旧工具别名归一化、审计分级与唤醒提示。 */

const db = require('../gateway/db');
const ann = require('./annotations');
const { isPlainObject } = require('./validate');

function ok(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false };
}

function fail(message, details = {}) {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message, ...details }) }], isError: true };
}

function errorMessage(err) {
  return err && typeof err.message === 'string' && err.message ? err.message : String(err);
}

function parsePayload(result) {
  try {
    return JSON.parse(result.content[0].text);
  } catch {
    return null;
  }
}

function buildWakeup(cdpUp, quota, brQuotaErrors) {
  if (quota?.isLimited) {
    const rawWait = typeof quota.waitSeconds === 'number' ? quota.waitSeconds : null;
    const wakeAfterSeconds = rawWait !== null ? Math.max(30, rawWait + 30) : 600;
    const wakeAtMs = typeof quota.resetAtMs === 'number'
      ? quota.resetAtMs + 30000
      : Date.now() + wakeAfterSeconds * 1000;
    return {
      shouldSchedule: true,
      reason: 'quota_limited',
      wakeAfterSeconds,
      wakeAtMs,
      wakeAt: db.localTime(wakeAtMs),
      exact: rawWait !== null,
      instruction: rawWait !== null
        ? `不要让用户手动唤醒：请立即给自己设一次性定时唤醒（${wakeAfterSeconds} 秒后，即重置时间 +30 秒缓冲）；醒来后先查 minimax_status 确认 quota.isLimited === false，再续跑任务（Bot 对话用 minimax_bot {action:"resume", target}；原生会话用 minimax_agent 对原 sessionId 续发指令）。`
        : '已触达额度上限但未解析出重置时间：请给自己设 600 秒一次性定时唤醒复查 minimax_status，不要让用户手动唤醒。',
    };
  }
  if (!cdpUp && brQuotaErrors > 0) {
    const wakeAfterSeconds = 600;
    const wakeAtMs = Date.now() + wakeAfterSeconds * 1000;
    return {
      shouldSchedule: true,
      reason: 'cdp_offline_with_quota_errors',
      wakeAfterSeconds,
      wakeAtMs,
      wakeAt: db.localTime(wakeAtMs),
      exact: false,
      instruction: '检测到近期额度受限会话但 CDP 离线，无法读取精确重置时间：请先运行 scripts/launch-with-debug.js 后重查 minimax_status 获取精确 waitSeconds，或先给自己设 600 秒一次性定时唤醒复查；不要让用户手动唤醒。',
    };
  }
  if (cdpUp && quota && !quota.isLimited && brQuotaErrors > 0) {
    return {
      shouldSchedule: false,
      reason: 'quota_available',
      instruction: '当前额度已恢复可用，可直接续跑受限会话（Bot 对话用 minimax_bot {action:"resume", target}；原生会话用 minimax_agent 对原 sessionId 续发指令）。',
    };
  }
  return undefined;
}

const LEGACY_TOOLS = {
  minimax_list_sessions: ['minimax_session', 'list'],
  minimax_read_session: ['minimax_session', 'read'],
  minimax_tail_sessions: ['minimax_session', 'tail'],
  minimax_search: ['minimax_session', 'search'],
  minimax_send_message: ['minimax_agent', 'send'],
  minimax_get_result: ['minimax_agent', 'result'],
  minimax_stop_generation: ['minimax_agent', 'stop'],
  minimax_new_task: ['minimax_agent', 'new'],
  minimax_bot_roster: ['minimax_bot', 'roster'],
  minimax_bot_message: ['minimax_bot'],
  minimax_bot_turn: ['minimax_bot'],
  minimax_pending: ['minimax_questionnaire', 'list'],
  minimax_draft_answer: ['minimax_questionnaire', 'draft'],
  minimax_answer_question: ['minimax_questionnaire', 'answer'],
  minimax_activate: ['minimax_desktop', 'activate'],
  minimax_screenshot: ['minimax_desktop', 'screenshot'],
  minimax_windows: ['minimax_desktop', 'windows'],
};

const ALIASES = {
  minimax_session: { session: 'sessionId', q: 'query' },
  minimax_agent: { session: 'sessionId', text: 'message', content: 'message' },
  minimax_bot: { chatId: 'target' },
  minimax_questionnaire: { id: 'requestId' },
};

function normalizeArgs(name, args, legacyAction, callerName) {
  if (args.action !== undefined && typeof args.action !== 'string') return ['action 必须是字符串'];
  const errors = [];
  for (const [alias, canonical] of Object.entries(ALIASES[name] || {})) {
    if (!Object.hasOwn(args, alias)) continue;
    const value = args[alias];
    if (typeof value !== 'string') {
      errors.push(`${alias} 必须是字符串`);
    } else if (args[canonical] === undefined) {
      args[canonical] = value;
    } else if (args[canonical] !== value) {
      errors.push(`参数 ${canonical} 和旧别名 ${alias} 的值冲突，请只保留 ${canonical}`);
    }
    delete args[alias];
  }
  if (errors.length) return errors;
  if (legacyAction) {
    if (args.action !== undefined && args.action !== legacyAction) {
      return [`该旧工具名只支持 action=${legacyAction}`];
    }
    args.action = legacyAction;
  }

  switch (name) {
    case 'minimax_session':
      if (args.count !== undefined && (!Number.isInteger(args.count) || args.count < 1 || args.count > 20)) {
        return ['count 必须是 1 到 20 的整数'];
      }
      if (args.action === 'tail' || (args.action === undefined && args.count !== undefined &&
          args.sessionId === undefined && args.query === undefined)) {
        args.action = 'list';
        args.limit = args.count ?? args.limit ?? 3;
        args.perSession ??= 2;
      }
      delete args.count;
      args.action ??= args.sessionId !== undefined ? 'read' : args.query !== undefined ? 'search' : 'list';
      break;
    case 'minimax_agent':
      args.action ??= args.message !== undefined || args.send === true || args.newSession === true ? 'send' : 'result';
      if (args.preview === true && args.action !== 'send') return ['preview 仅用于 send'];
      if (args.action === 'stop' && args.sessionId === undefined && callerName !== 'minimax_stop_generation') {
        return ['stop 需要目标 sessionId'];
      }
      break;
    case 'minimax_bot':
      if (args.action === 'resume_pending') args.action = 'resume';
      if (callerName === 'minimax_bot_turn') {
        if (!['cancel', 'resume', 'answer'].includes(args.action)) {
          return ['minimax_bot_turn 需要指定 action 为 cancel、resume 或 answer'];
        }
      } else if (callerName === 'minimax_bot_message') {
        args.action ??= args.text !== undefined ? 'send' : 'read';
        if (!['read', 'send'].includes(args.action)) {
          return ['minimax_bot_message 只支持 action 为 read 或 send'];
        }
      } else {
        args.action ??= args.text !== undefined ? 'send' : args.target !== undefined ? 'read' : 'roster';
      }
      if (args.action === 'answer' && isPlainObject(args.answers)) {
        args.answers = Object.entries(args.answers).map(([stepId, value]) => ({
          stepId,
          selectedOptionIds: typeof value === 'string' ? [value] : value,
        }));
      }
      break;
    case 'minimax_questionnaire':
      if (args.action === 'draft') {
        args.action = 'answer';
        args.preview = true;
      }
      args.action ??= args.requestId !== undefined || args.selections !== undefined || args.preview === false ? 'answer' : 'list';
      if (Array.isArray(args.selections)) {
        args.selections = args.selections.map((selection) => {
          if (!isPlainObject(selection)) return selection;
          const { selectedOptionIds, ...rest } = selection;
          if (rest.optionIds === undefined && selectedOptionIds !== undefined) rest.optionIds = selectedOptionIds;
          if (rest.selectedOther === true && rest.optionIds === undefined) rest.optionIds = [];
          return rest;
        });
      }
      break;
    case 'minimax_desktop':
      args.action ??= args.mode !== undefined || args.width !== undefined ? 'screenshot' : 'activate';
      break;
  }
  return errors;
}

function auditLevel(name, args) {
  switch (name) {
    case 'minimax_agent':
      if (args.action === 'result' || (args.action === 'send' && args.preview)) return 'read';
      return args.action === 'send' && args.send ? 'commit' : 'ui';
    case 'minimax_bot':
      if (['roster', 'read'].includes(args.action)) return 'read';
      return args.action === 'open' ? 'ui' : 'commit';
    case 'minimax_questionnaire':
      return args.action === 'list' || args.preview ? 'read' : 'commit';
    case 'minimax_desktop':
      return args.action === 'windows' ? 'read' : 'ui';
    case 'minimax_watch':
      return args.action === 'status' || (args.action === 'config' && !args.policy) ||
        ((args.action ?? 'tick') === 'tick' && args.dryRun) ? 'read' : 'commit';
    default:
      return ann.levelOf(name);
  }
}

module.exports = {
  ok,
  fail,
  errorMessage,
  parsePayload,
  buildWakeup,
  LEGACY_TOOLS,
  normalizeArgs,
  auditLevel,
};
