'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { cdp } = require('./cdp');
const gui = require('./gui');

const CDP_UNAVAILABLE = 'MiniMax CDP 未连接。请启用 CDP 后再控制会话';

function requireFront() {
  if (gui.activeApp()?.app !== gui.APP) {
    throw new Error('MiniMax Code 不在前台。先调用 minimax_agent({action:"activate"}) 再重试');
  }
}

async function requireCdp(message = CDP_UNAVAILABLE) {
  if (!await cdp.isAvailable()) throw new Error(message);
}

function checkStop(ctx, message = '客户端已取消操作') {
  if (ctx?.shouldStop?.()) throw new Error(message);
}

function requireSuccess(result, fallback) {
  if (result?.ok !== true) throw new Error(result?.error || fallback);
  return result;
}

async function waitForTarget({ sessionId = null, newSession = false, requireComposer = true } = {}) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const state = await cdp.controlContext(sessionId);
    if (state?.windowFocused === false) throw new Error('MiniMax 窗口已失去前台焦点，等待目标会话已停止');
    const matched = newSession ? state?.newTaskOpen : state?.activeSessionId === sessionId;
    if (matched && (!requireComposer || state?.composerReady)) return state;
    if (attempt < 11) await delay(150);
  }
  throw new Error('MiniMax 未确认目标会话，操作已停止');
}

async function switchToSession(sessionId, { requireComposer = true, switchError = '切换会话失败' } = {}) {
  requireFront();
  requireSuccess(await cdp.switchSession(sessionId), switchError);
  return waitForTarget({ sessionId, requireComposer });
}

async function verifyFocus(checkRenderer) {
  if (gui.activeApp()?.app !== gui.APP) return false;
  if (!checkRenderer) return true;
  const context = await cdp.controlContext().catch(() => null);
  return context?.windowFocused === true;
}

async function activateDesktop() {
  const checkRenderer = await cdp.isAvailable();
  if (await verifyFocus(checkRenderer)) return { activated: true, via: 'already-focused' };

  // CDP can focus a page without activating its macOS application.
  gui.openApp();
  if (checkRenderer) await cdp.bringToFront();
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await verifyFocus(checkRenderer)) return { activated: true, via: 'gui-open', window: gui.mainWindow() };
    if (attempt < 5) await delay(150);
  }
  throw new Error('MiniMax 窗口未取得前台焦点。请切到 MiniMax Code 后重试');
}

module.exports = {
  CDP_UNAVAILABLE,
  activateDesktop,
  requireFront,
  requireCdp,
  checkStop,
  requireSuccess,
  waitForTarget,
  switchToSession,
};
