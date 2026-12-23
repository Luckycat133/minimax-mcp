'use strict';

/** MCP 参数校验、工具分发、错误转换与审计。 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const db = require('../gateway/db');
const gui = require('../gateway/gui');
const agent = require('../gateway/agent');
const questions = require('../gateway/questions');
const { cdp } = require('../gateway/cdp');
const qn = require('./questionnaire');
const brief = require('../gateway/brief');
const audit = require('../gateway/audit');
const ann = require('./annotations');
const { validateArgs, isPlainObject } = require('./validate');
const { ALL_TOOLS } = require('./tools');
const watch = require('../gateway/watch');
const tasks = require('./tasks');
const {
  ok,
  fail,
  errorMessage,
  parsePayload,
  buildWakeup,
  LEGACY_TOOLS,
  normalizeArgs,
  auditLevel,
} = require('./protocol');

/** 客户端是否协商了 Tasks 扩展。由 stdio-server 在 initialize 时设置。 */
let tasksEnabled = false;
function setTasksEnabled(v) { tasksEnabled = v === true; }

const READONLY = new Set(Object.keys(ann.LEVEL).filter((name) => ann.levelOf(name) === 'read'));

async function dispatch(name, args = {}, ctx = null) {
  try {
    switch (name) {
      case 'minimax_brief':
        return ok(brief.brief({
          stalledMinutes: args.stalledMinutes,
          activeMinutes: args.activeMinutes,
          finishedMinutes: args.finishedMinutes,
          limit: args.limit,
        }));

      case 'minimax_status': {
        const s = db.status();
        const pid = gui.minimaxPid();
        s.app = { running: Boolean(pid), pid: pid || null };
        const cdpUp = await cdp.isAvailable();
        s.cdp = { online: cdpUp, port: cdp.port };
        s.quota = await cdp.getQuotaStatus({ includeUi: cdpUp });
        if (!cdpUp && s.app.running) {
          s.cdp.hint = 'MiniMax 正在运行但 CDP 未连接；官方额度查询不依赖 CDP。需要启用调试时先确认没有在途任务，避免重启干扰当前会话。';
        } else if (!cdpUp) {
          s.cdp.hint = 'MiniMax Code 尚未运行。';
        }

        let brQuotaErrors = 0;
        if (args.includeBrief !== false) {
          try {
            const br = brief.brief({ limit: 20 });
            brQuotaErrors = br.counts.quota_error || 0;
            s.attention = {
              headline: br.headline,
              pendingQuestions: br.pendingQuestions,
              stalledSessions: br.counts.stalled || 0,
              quotaErrorSessions: brQuotaErrors,
            };
          } catch (err) {
            if (process.env.DEBUG_MINIMAX_MCP) {
              console.error('[handler] brief attention failed:', err?.message || err);
            }
          }
        }

        // A read is not authorization to install observers, resume work or schedule
        // another request. Native pending plans are evidence, not proof of a live daemon.
        const plans = require('../gateway/resume').loadNativeAutoResumeMap();
        s.recovery = { nativePendingPlans: plans.size };
        if (s.quota.isLimited === true || brQuotaErrors > 0) {
          const liveQuotaLimited = s.quota.isLimited === true;
          const reason = liveQuotaLimited
            ? 'quota_limited'
            : brQuotaErrors > 0
              ? 'historical_quota_error'
              : s.quota.isLimited === false
                ? 'quota_available'
                : 'quota_unknown';
          s.wakeup = {
            shouldSchedule: false,
            reason,
            liveQuotaLimited,
            historicalQuotaErrors: brQuotaErrors,
            resetAtMs: s.quota.resetAtMs,
            waitSeconds: s.quota.waitSeconds,
            instruction: '区分五小时和周额度；2056 不证明周额度耗尽。保留原任务并尊重用户暂停；已存在的原生恢复由客户端负责，不据此新建定时器、追加指导或重复派发。',
          };
        }
        return ok(s);
      }

      case 'minimax_watch': {
        const action = args.action || 'tick';
        if (action === 'status') return ok(watch.status());
        if (action === 'reset') return ok(watch.reset());
        if (action === 'config') {
          const saved = args.policy ? watch.savePolicy(args.policy) : watch.loadPolicy();
          return ok({
            policyPath: watch.POLICY_FILE,
            saved: Boolean(args.policy),
            policy: watch.effectivePolicy(),
            file: saved,
          });
        }
        return ok(await watch.tick({
          policy: args.policy,
          dryRun: args.dryRun === true,
          stalledMinutes: args.stalledMinutes,
          finishedMinutes: args.finishedMinutes,
          execute: (tool, toolArgs) => callTool(tool, toolArgs, ctx),
          parsePayload,
        }));
      }

      case 'minimax_events':
        return ok(watch.readEvents(args.since, args.limit ?? 50));

      case 'minimax_tasks':
        return ok({ tasks: db.tasks(args.limit ?? 20, args.status ?? null) });

      case 'minimax_session': {
        if (args.action === 'list') {
          if (args.perSession !== undefined) {
            const limit = args.limit ?? 3;
            if (limit > 20) return fail('带 perSession 的列表最多采样 20 个会话');
            return ok({ sessions: db.tailSessions(limit, args.perSession, args.maxChars ?? 4000) });
          }
          return ok({ sessions: db.listSessions(args.limit ?? 20) });
        }
        if (args.action === 'read') {
          if (!args.sessionId?.trim()) return fail('read 需要 sessionId');
          const r = db.readSession(args.sessionId, args.limit ?? 30, args.includeThinking, args.before, args.maxChars ?? 4000);
          return r.error ? fail(r.error) : ok(r);
        }
        return ok({ hits: db.search(args.query, args.limit ?? 20) });
      }

      case 'minimax_agent': {
        if (args.action === 'activate') return ok(await agent.activate(ctx));
        if (args.action === 'new') return ok(await agent.newTask(ctx));
        if (args.action === 'stop') return ok(await agent.stop(args, ctx));

        if (args.action === 'result') {
          const sid = args.sessionId === undefined
            ? (db.recentlyTouchedSessions(1)[0] || db.listSessions(1)[0])?.sessionId
            : db.resolveSession(args.sessionId);
          if (!sid) return fail('找不到会话。请用 minimax_session 获取完整 sessionId');
          const result = await db.waitForResult(sid, args.afterMessageId ?? 0, args.timeoutSeconds, 3000, ctx?.shouldStop);
          if (args.sessionId === undefined) result.note = [result.note, '当前显示最近活跃会话'].filter(Boolean).join('。');
          return ok(result);
        }

        const sent = await agent.send(args, ctx);
        if (sent.verified && tasksEnabled) {
          try {
            const task = tasks.create({ sessionId: sent.sessionId, afterMessageId: sent.messageId, messagePreview: args.message.slice(0, 80) });
            sent.taskId = task.taskId;
          } catch {
            sent.note = '消息已入库。请用 minimax_agent 查询结果';
          }
        }
        return ok(sent);
      }

      case 'minimax_bot': {
        const { botClient } = require('../gateway/bot');
        const { action, target } = args;

        if (action === 'roster') return ok(botClient.getRoster());
        if (action === 'open') return ok(await agent.control(() => botClient.open(args.sessionId, ctx)));

        if (action !== 'read' && !target?.trim()) return fail('Bot 写入需要明确的 target，请先用 roster 查看名称或 chatId');
        const resolved = botClient.resolveTarget(target, args.mode, { exact: action !== 'read' });

        if (action === 'read') {
          const res = await botClient.listMessages(resolved.chatId, args.limit || 20);
          return ok({ target: resolved, ...res });
        }
        if (action === 'send') {
          if (!args.text?.trim()) return fail('send 需要非空 text');
          const sendText = resolved.prefix ? `${resolved.prefix}${args.text}` : args.text;
          const res = await botClient.sendMessage(resolved.chatId, sendText, args.clientMessageId);
          return ok({ target: resolved, text: sendText, ...res });
        }
        if (action === 'cancel') return ok({ target: resolved, action, ...(await botClient.cancelTurn(resolved.chatId)) });
        if (action === 'resume') return ok({ target: resolved, action, ...(await botClient.resumePending(resolved.chatId)) });
        if (action === 'answer') {
          if (!args.messageId || !args.answers) {
            return fail('action=answer 时 messageId 和 answers 均不能为空');
          }
          const res = await botClient.answerQuestion(resolved.chatId, args.messageId, args.answers);
          return ok({ target: resolved, action, ...res });
        }

        return fail(`未知 Bot 操作类型: ${action}`);
      }

      case 'minimax_questionnaire': {
        if (args.action === 'list') return ok({ pending: db.pending() });
        if (!args.requestId?.trim()) return fail('answer 需要 requestId');
        const detail = db.questionnaireDetail(args.requestId);
        if (!detail) return fail(`找不到提问: ${args.requestId}`);
        if (detail.status !== 'pending') {
          if (!args.preview) return fail(`提问状态为 ${detail.status}，无法提交`);
          return ok({ preview: true, requestId: detail.requestId, status: detail.status, answered: detail.answered });
        }

        const suggestion = db.suggestAnswer(detail);
        const response = {
          requestId: detail.requestId, sessionId: detail.sessionId, title: detail.title, status: detail.status,
          steps: detail.steps, suggestion,
        };
        const raw = args.selections ?? qn.fromSuggestion(suggestion);
        const { answers, errors } = qn.normalizeSelections(detail, raw);
        if (errors.length || !answers.length) {
          if (args.preview && args.selections === undefined) return ok({ ...response, preview: true, selectionErrors: errors });
          return fail(errors.join('\n') || '请提供问卷答案');
        }

        if (args.preview) {
          return ok({
            ...response, preview: true,
            wouldSubmit: qn.buildReplyPayload(detail, answers),
            clickPlan: qn.clickPlan(detail, answers),
          });
        }
        if (!args.force) return fail('问卷提交需要 preview:false 和 force:true');
        return ok(await questions.submit(detail, answers, ctx));
      }

      case 'minimax_desktop': {
        const { action } = args;

        if (action === 'windows') {
          const onScreen = gui.appWindows();
          const all = gui.windowsAll().filter((w) => w.app === gui.APP);
          const hidden = all.filter((w) => !onScreen.some((o) => o.pid === w.pid && o.x === w.x));
          return ok({
            onScreenCount: onScreen.length,
            windows: onScreen,
            hiddenOrOtherSpace: hidden.map(({ pid, x, y, width, height, title }) => ({ pid, x, y, width, height, title })),
          });
        }

        if (action === 'screenshot') {
          const region = args.mode === 'region'
            ? { x: args.x, y: args.y, width: args.width, height: args.height }
            : null;
          if (args.mode === 'region' && (!region || [region.x, region.y, region.width, region.height].some((v) => typeof v !== 'number') || region.width <= 0 || region.height <= 0)) {
            return fail('mode=region 需要同时提供合法的 x/y/width/height');
          }

          if (await cdp.isAvailable() && args.mode !== 'region') {
            try {
              const outDir = process.env.MINIMAX_MCP_HOME
                ? path.join(process.env.MINIMAX_MCP_HOME, 'screenshots')
                : path.join(os.tmpdir(), 'minimax-mcp', 'screenshots');
              fs.mkdirSync(outDir, { recursive: true });
              const safe = gui.safeShotName(args.name, 'minimax');
              const targetPath = path.join(outDir, `${safe}_${Date.now()}.png`);
              const res = await cdp.captureScreenshot(targetPath);
              if (res?.path) return ok({ path: res.path, bytes: res.bytes, via: 'cdp' });
            } catch (err) {
              if (process.env.DEBUG_MINIMAX_MCP) {
                console.error('[handler] cdp screenshot fallback:', err?.message || err);
              }
            }
          }
          return ok(gui.screenshot(args.name || 'minimax', args.mode || 'screen', region));
        }

        if (action === 'activate') {
          let debug;
          if (args.relaunchWithDebug) {
            const relaunch = typeof agent.relaunchWithDebug === 'function'
              ? agent.relaunchWithDebug
              : () => require(path.join(__dirname, '..', '..', 'scripts', 'launch-with-debug')).launchWithDebug();
            debug = await relaunch();
            if (!debug.ok) return fail(`挂载调试端口重启失败: ${debug.error}`);
          }
          const activated = await agent.activate(ctx);
          return debug ? ok({ ...activated, relaunchWithDebug: true, cdp: debug, window: gui.mainWindow() }) : ok(activated);
        }

        return fail(`未知桌面操作: ${action}`);
      }

      default:
        return fail(`未知工具: ${name}`);
    }
  } catch (err) {
    return fail(errorMessage(err));
  }
}

const TOOL_BY_NAME = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]));
const LEGACY_AGENT_FIELDS = { at: { type: 'string' }, quietSeconds: { type: 'integer', minimum: 0 } };

async function callTool(name, args = {}, ctx = null) {
  const started = Date.now();
  const callerName = name;
  const legacy = Object.hasOwn(LEGACY_TOOLS, name) ? LEGACY_TOOLS[name] : null;
  if (legacy) [name] = legacy;
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) return fail(`未知工具: ${name}`);
  if (!isPlainObject(args)) return fail('参数必须是对象');

  args = { ...args };
  const normalizationErrors = normalizeArgs(name, args, legacy?.[1], callerName);
  if (normalizationErrors.length) return fail(normalizationErrors.join('\n'));
  const schema = name === 'minimax_agent'
    ? { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, ...LEGACY_AGENT_FIELDS } }
    : tool.inputSchema;
  const validation = validateArgs({ inputSchema: schema }, args);
  if (!validation.ok) return fail(`参数不合法，未执行：\n- ${validation.errors.join('\n- ')}`);
  args = validation.args;

  const level = auditLevel(name, args);
  const operationId = level === 'commit' ? audit.admit({ tool: callerName, level, args }) : null;
  if (level === 'commit' && !operationId) {
    return fail('审计日志不可写，已阻止提交。修复本地审计日志后再调用。', {
      code: 'AUDIT_UNAVAILABLE',
      executed: false,
    });
  }

  const result = await dispatch(name, args, ctx);
  if (level !== 'read') {
    const payload = parsePayload(result);
    const recorded = audit.record({
      tool: callerName, level, args, ms: Date.now() - started,
      ...(operationId ? { phase: 'outcome', operationId } : {}),
    const okFlag = result.isError === true
      ? false
      : payload?.verified === false
        ? false
        : payload?.verified === true
          ? true
          : null;
    const recorded = audit.record({
      tool: callerName, level, args, ms: Date.now() - started,
      ...(operationId ? { phase: 'outcome', operationId } : {}),
      ok: okFlag,
      target: payload && (payload.inputAt || payload.clicked || payload.sessionId)
        ? { at: payload.inputAt, clicked: payload.clicked, sessionId: payload.sessionId }
        : undefined,
      error: result.isError ? payload?.error : undefined,
    });
    if (operationId && !recorded) {
      return {
        ...result,
        content: [{ type: 'text', text: JSON.stringify({
          ...payload, audit: { state: 'outcome-unavailable', operationId },
        }) }],
      };
    }
  }
  return result;
}

function isKnownTool(name) {
  return TOOL_BY_NAME.has(name) || Object.hasOwn(LEGACY_TOOLS, name);
}

module.exports = { callTool, isKnownTool, LEGACY_TOOLS, READONLY, setTasksEnabled, parsePayload, errorMessage };
