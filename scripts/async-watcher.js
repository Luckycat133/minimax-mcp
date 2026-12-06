#!/usr/bin/env node
'use strict';

/**
 * async-watcher.js — 可选的任务级监听器（默认只观察，原生恢复优先）
 *
 * 仅在用户需要独立完成回调且现有控制器不提供时使用。2056 不区分五小时与周限制。
 * 默认等待原生恢复；只有显式 --auto-resume 才允许 resume.js 发送兜底续传，
 * 直到任务真正完成 (`idle`)、遇到需人工拍板的问卷 (`QUESTION_PENDING`) 或非限流真报错 (`TASK_ERROR`)
 * 才输出单行 JSON 唤醒上层，而不是反复中断要求点“继续”。
 *
 * 用法：
 *   node scripts/async-watcher.js [sessionId] [maxWaitSeconds] [--after <msgId>] [--auto-resume]
 */

const defaultDb = require('../src/gateway/db');
const defaultGui = require('../src/gateway/gui');
const { cdp: defaultCdp } = require('../src/gateway/cdp');
const defaultResume = require('../src/gateway/resume');
const { sessionQuota } = require('../src/gateway/quota');
const { setTimeout: defaultDelay } = require('node:timers/promises');

function parseArgs(argv) {
  const opts = {
    sessionId: null,
    maxWaitSeconds: 28800, // 默认覆盖完整 5h 重置周期 + 缓冲 (8h)
    afterMessageId: null,
    autoResume: false,
    nativeGraceSeconds: 45,
    offlineGraceSeconds: 60,
    pollMs: 3000,
    quotaPollMs: 20000,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--after' && argv[i + 1] !== undefined) {
      opts.afterMessageId = Number(argv[++i]);
    } else if (a === '--max-wait' && argv[i + 1] !== undefined) {
      opts.maxWaitSeconds = Number(argv[++i]);
    } else if (a === '--auto-resume') {
      opts.autoResume = true;
    } else if (a === '--no-auto-resume') {
      opts.autoResume = false;
    } else if (a === '--grace' && argv[i + 1] !== undefined) {
      opts.nativeGraceSeconds = Number(argv[++i]);
    } else if (!a.startsWith('-')) {
      positional.push(a);
    }
  }
  if (positional[0]) opts.sessionId = positional[0];
  if (positional[1] !== undefined && !Number.isNaN(Number(positional[1]))) {
    opts.maxWaitSeconds = Number(positional[1]);
  }
  return opts;
}

function latestReplyFor(db, sessionId) {
  const res = db.readSession(sessionId, 5, false, undefined, 2000);
  if (!res || !Array.isArray(res.messages)) return null;
  for (let i = res.messages.length - 1; i >= 0; i -= 1) {
    const m = res.messages[i];
    if (m.role === 'assistant' && String(m.content || '').trim()) return m;
  }
  return null;
}

async function watchTask(rawOpts = {}, deps = {}) {
  const opts = {
    maxWaitSeconds: 28800,
    afterMessageId: null,
    autoResume: false,
    nativeGraceSeconds: 45,
    offlineGraceSeconds: 60,
    pollMs: 3000,
    quotaPollMs: 20000,
    ...rawOpts,
  };
  const db = deps.db || defaultDb;
  const gui = deps.gui || defaultGui;
  const cdp = deps.cdp || defaultCdp;
  const resume = deps.resume || defaultResume;
  const delay = deps.delay || defaultDelay;
  const nowFn = deps.nowFn || (() => Date.now());

  const resolvedSid = opts.sessionId
    ? db.resolveSession(opts.sessionId)
    : (db.recentlyTouchedSessions(1)[0] || db.listSessions(1)[0])?.sessionId;

  if (!resolvedSid) {
    throw new Error(opts.sessionId ? `找不到会话或前缀不唯一: ${opts.sessionId}` : '没有可监听的会话');
  }

  const initialMeta = db.sessionMeta(resolvedSid);
  const initialMaxId = db.maxMessageId();
  const initialPendingCount = (db.pending() || []).filter((q) => !opts.sessionId || q.sessionId === resolvedSid).length;
  const startedAt = nowFn();
  const deadline = opts.maxWaitSeconds > 0 ? startedAt + opts.maxWaitSeconds * 1000 : Infinity;

  let currentAfterId = opts.afterMessageId;
  let sawRunning = initialMeta?.status === 'started';
  let sawQuotaPause = initialMeta?.status === 'error' && resume.isQuotaErrorText(initialMeta?.errorMessage);
  let resumedCount = 0;
  let lastResumeAttemptAt = 0;
  let offlineSince = null;

  while (nowFn() < deadline) {
    // 1. 先检查目标会话是否已到达明确可返回的完成态
    const meta = db.sessionMeta(resolvedSid);
    const status = meta?.status || null;
    const errorMsg = meta?.errorMessage || meta?.error || '';

    // 待答问卷优先唤醒，避免阻塞等待
    const currentPending = (db.pending() || []).filter((q) => !opts.sessionId || q.sessionId === resolvedSid);
    if (currentPending.length > (sawRunning || sawQuotaPause ? 0 : initialPendingCount)) {
      const q = currentPending[0];
      return {
        event: 'QUESTION_PENDING',
        requestId: q.requestId,
        sessionId: q.sessionId,
        title: q.title,
        resumedCount,
        elapsedSeconds: Math.round((nowFn() - startedAt) / 1000),
        message: 'MiniMax 出现待回答的人工问卷',
      };
    }

    if (status === 'started') {
      sawRunning = true;
    } else if (status === 'aborted') {
      return {
        event: 'TASK_ABORTED',
        sessionId: resolvedSid,
        title: meta?.title || resolvedSid,
        status,
        resumedCount,
        elapsedSeconds: Math.round((nowFn() - startedAt) / 1000),
        message: `会话「${meta?.title || resolvedSid}」已中止`,
      };
    } else if (status === 'idle') {
      if (currentAfterId !== null) {
        const chk = db.checkResult(resolvedSid, currentAfterId);
        if (chk.done) {
          return {
            event: 'TASK_FINISHED',
            sessionId: resolvedSid,
            title: meta?.title || resolvedSid,
            status: 'idle',
            lastAssistantMessageId: chk.best?.id ?? null,
            result: String(chk.best?.text || '').slice(0, 800),
            resumedCount,
            elapsedSeconds: Math.round((nowFn() - startedAt) / 1000),
            message: `会话「${meta?.title || resolvedSid}」已完成`,
          };
        }
      } else {
        const curMaxId = db.maxMessageId();
        if (sawRunning || sawQuotaPause || curMaxId > initialMaxId) {
          const last = latestReplyFor(db, resolvedSid);
          return {
            event: 'TASK_FINISHED',
            sessionId: resolvedSid,
            title: meta?.title || resolvedSid,
            status: 'idle',
            lastAssistantMessageId: last?.id ?? null,
            result: String(last?.content || '').slice(0, 800),
            resumedCount,
            elapsedSeconds: Math.round((nowFn() - startedAt) / 1000),
            message: `会话「${meta?.title || resolvedSid}」已完成`,
          };
        }
      }
    } else if (status === 'error') {
      const nativeMap = resume.loadNativeAutoResumeMap(db.query);
      const nativeEntry = nativeMap.get(resolvedSid) || null;
      const isQuota = resume.isQuotaErrorText(errorMsg) || Boolean(nativeEntry);
      if (!isQuota) {
        return {
          event: 'TASK_ERROR',
          sessionId: resolvedSid,
          title: meta?.title || resolvedSid,
          status,
          error: errorMsg,
          resumedCount,
          elapsedSeconds: Math.round((nowFn() - startedAt) / 1000),
          message: `会话报错：${errorMsg}`,
        };
      }

      // 命中 2056 / Token Plan 限流：跨重置全自动静默等待并在需要时兜底续传
      sawQuotaPause = true;
      const now = nowFn();
      const cdpUp = await cdp.isAvailable().catch(() => false);
      const appPid = gui.minimaxPid ? gui.minimaxPid() : true;
      if (!cdpUp && !appPid) {
        if (offlineSince === null) offlineSince = now;
        if (now - offlineSince >= opts.offlineGraceSeconds * 1000) {
          return {
            event: 'APP_OFFLINE',
            sessionId: resolvedSid,
            title: meta?.title || resolvedSid,
            status,
            resumedCount,
            elapsedSeconds: Math.round((now - startedAt) / 1000),
            message: 'MiniMax Code 客户端已退出或未运行，无法自动续传，请先启动客户端',
          };
        }
      } else {
        offlineSince = null;
      }
      const quota = cdpUp ? await cdp.getQuotaStatus().catch(() => null) : null;

      const scopedQuota = sessionQuota(quota, { sessionId: resolvedSid, modelName: nativeEntry?.modelName });
      if (scopedQuota.isLimited === false && opts.autoResume) {
        const graceUntil = nativeEntry ? Number(nativeEntry.resumeAtMs || 0) + opts.nativeGraceSeconds * 1000 : 0;

        if (now >= graceUntil && (now - lastResumeAttemptAt >= 60000)) {
          lastResumeAttemptAt = now;
          const r = await resume.autoResume({
            sessionId: resolvedSid,
            dryRun: false,
            ignoreIdle: true,
            explicit: true,
            now,
            cdpDriver: cdp,
            quotaOverride: quota,
            modelName: nativeEntry?.modelName,
            execute: deps.execute,
            activateFn: deps.activateFn,
            queryFn: db.query,
          }).catch(() => null);
          if (r && r.resumedCount > 0) {
            resumedCount += r.resumedCount;
            const sentMsgId = r.results?.[0]?.detail?.messageId;
            if (sentMsgId) currentAfterId = sentMsgId;
          }
        }
      }

      const sleepMs = Math.min(opts.quotaPollMs, Math.max(200, deadline - nowFn()));
      if (sleepMs > 0) await delay(sleepMs);
      continue;
    }

    const sleepMs = Math.min(opts.pollMs, Math.max(100, deadline - nowFn()));
    if (sleepMs > 0) await delay(sleepMs);
  }

  return {
    event: 'TIMEOUT',
    sessionId: resolvedSid,
    resumedCount,
    waitedSeconds: Math.round((nowFn() - startedAt) / 1000),
    message: '等待超时，任务仍未结束',
  };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  watchTask(opts)
    .then((ev) => {
      console.log(JSON.stringify(ev));
      process.exit(ev.event === 'TASK_ERROR' ? 1 : 0);
    })
    .catch((err) => {
      console.error(JSON.stringify({ event: 'ERROR', error: String(err && err.message ? err.message : err) }));
      process.exit(1);
    });
}

module.exports = { parseArgs, watchTask };
