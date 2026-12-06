/**
 * cdp.js — MiniMax Code Chrome DevTools Protocol (CDP) Driver
 *
 * Provides direct, zero-permission, DOM-level control over MiniMax Code.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { MiniMaxCDPTransport } = require('./cdp-transport');
const { CONTROL_CONTEXT, buildAnswerQuestionScript, QUOTA_STATUS_SCRIPT } = require('./cdp-scripts');

class MiniMaxCDPDriver extends MiniMaxCDPTransport {
  async evaluateControl(body, args = {}) {
    return this.evaluate(`(async (args) => { ${CONTROL_CONTEXT} ${body} })(${JSON.stringify(args)})`);
  }

  async controlContext(sessionId = null) {
    return this.evaluateControl(`
      const activeSessionId = activeSession();
      const scope = activeSessionId ? conversation(activeSessionId) : taskHome();
      return {
        activeSessionId,
        targetAvailable: args.sessionId ? activeSessionId === args.sessionId || Boolean(sessionRow(args.sessionId)) : null,
        newTaskOpen: Boolean(taskHome()),
        composerReady: visible(editorIn(scope)),
        windowFocused: document.hasFocus(),
      };
    `, { sessionId });
  }

  async typeMessage(text, { append = false, ...target } = {}) {
    return this.evaluateControl(`
      if (!document.hasFocus()) return { ok: false, error: 'MiniMax 会话窗口没有焦点' };
      const editor = editorIn(scopeFor(args));
      if (!visible(editor)) return { ok: false, error: '找不到目标会话的输入框' };
      const expected = normalize(args.append ? (editor.value ?? editor.innerText) + args.text : args.text);
      editor.focus();
      if (editor.matches('textarea, input')) {
        const proto = editor.matches('textarea') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setValue = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setValue.call(editor, args.append ? editor.value + args.text : args.text);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (editor.isContentEditable) {
        const selection = document.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        if (args.append) range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        if (args.text) document.execCommand('insertText', false, args.text);
        else if (!args.append) document.execCommand('delete', false);
      } else {
        return { ok: false, error: '目标输入框不可编辑' };
      }
      const currentText = editorText(editor);
      return currentText === expected ? { ok: true, currentText } : { ok: false, error: '输入框内容与草稿不一致' };
    `, { ...target, text, append });
  }

  async switchSession(sessionId) {
    if (!sessionId) throw new Error('sessionId 不能为空');
    const select = (expand) => this.evaluateControl(`
      if (!document.hasFocus()) return { ok: false, error: 'MiniMax 会话窗口没有焦点' };
      if (activeSession() === args.sessionId) return { ok: true, via: 'current-session' };
      const row = sessionRow(args.sessionId);
      if (!row && args.expand) {
        const toggle = document.querySelector('[data-testid="mavis-sidebar-expand"]');
        if (enabled(toggle)) {
          toggle.click();
          return { expanded: true };
        }
      }
      if (!enabled(row)) return { ok: false, error: '目标会话未出现在 MiniMax 侧栏。请在 MiniMax 打开该会话后重试' };
      row.click();
      return { ok: true, via: 'sidebar' };
    `, { sessionId, expand });
    const result = await select(true);
    if (!result?.expanded) return result;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return select(false);
  }

  async newTask() {
    return this.evaluateControl(`
      if (!document.hasFocus()) return { ok: false, error: 'MiniMax 会话窗口没有焦点' };
      const selector = '[data-testid="mavis-new-task"], [data-testid="sidebar-shortcut-task.new"]';
      const button = [...document.querySelectorAll(selector)].find(enabled);
      if (button) {
        button.click();
        return { ok: true, via: 'new-task-button' };
      }
      if (taskHome()) return { ok: true, via: 'current-home' };
      return { ok: false, error: '找不到新建任务按钮' };
    `);
  }

  async sendMessage(text, target) {
    return this.evaluateControl(`
      if (!document.hasFocus()) return { ok: false, error: 'MiniMax 会话窗口没有焦点' };
      const scope = scopeFor(args);
      const editor = editorIn(scope);
      if (!visible(editor) || editorText(editor) !== normalize(args.text)) {
        return { ok: false, error: '会话或草稿已变化，已取消发送' };
      }
      const button = scope.querySelector('[data-testid="send-button"]');
      if (!enabled(button)) {
        return { ok: false, error: '目标会话的发送按钮不可用' };
      }
      button.click();
      return { ok: true };
    `, { ...target, text });
  }

  async stopGeneration({ sessionId, turnId }) {
    return this.evaluate(`(async ({ sessionId, turnId }) => {
      if (!document.hasFocus()) return { ok: false, error: 'MiniMax 会话窗口没有焦点' };
      if (location.protocol !== 'app:' || location.hostname !== '.') {
        return { ok: false, error: '当前 MiniMax 版本的窗口没有可验证的停止接口' };
      }
      const response = await fetch('/minimax-desktop/api/v1/session/' + encodeURIComponent(sessionId) + '/abort', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turn_id: turnId, reason: 'user_stop' }),
        signal: AbortSignal.timeout(3500), redirect: 'error',
      });
      return { ok: response.ok, status: response.status };
    })(${JSON.stringify({ sessionId, turnId })})`);
  }

  async openMiniApp(pluginId, sessionId) {
    return this.evaluateControl(`
      if (!document.hasFocus()) return { success: false, code: 'window_not_focused' };
      const id = activeSession();
      if (!id || (args.sessionId && args.sessionId !== id)) return { success: false, code: 'session_not_active' };
      if (typeof window.miniAppAPI?.open !== 'function') return { success: false, code: 'unsupported' };
      return await window.miniAppAPI.open({ sessionId: id, pluginId: args.pluginId });
    `, { pluginId, sessionId });
  }

  async answerQuestion(requestId, steps) {
    return this.evaluate(buildAnswerQuestionScript(requestId, steps));
  }

  async captureScreenshot(outputPath = null) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const buf = Buffer.from(res.data, 'base64');
    if (outputPath) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, buf);
      return { path: outputPath, bytes: buf.length };
    }
    return { data: buf, bytes: buf.length };
  }

  async bringToFront() {
    try {
      await this.send('Page.bringToFront');
      await this.evaluate('window.focus()');
      return { ok: true, via: 'cdp' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  /** Official account percentages first; the UI is a labelled fallback only. */
  async getQuotaStatus({ includeUi = true } = {}) {
    const { readOfficialQuota } = require('./quota');
    const official = await readOfficialQuota();
    if (official.isLimited !== null || !includeUi) return official;
    try {
      const ui = await this.getUiQuotaStatus();
      return ui.isLimited === null ? official : { ...ui, officialReason: official.reason || 'incomplete-windows' };
    } catch (_) { return official; }
  }

  /** Get scoped quota evidence from the currently visible UI, not its absence. */
  async getUiQuotaStatus() {
    return this.evaluate(QUOTA_STATUS_SCRIPT);
  }

  async _evaluateCheckin(chunkPrefix, requestExpr, fallbackError, bodyScript) {
    return this.evaluate(`
      (async () => {
        try {
          let req = null;
          window.webpackChunk_N_E.push([[${JSON.stringify(chunkPrefix)} + Date.now()], {}, (r) => { req = r; }]);
          if (!req) return { ok: false, error: "webpack require not found" };
          const axios = req("98304").ZP;
          const res = await ${requestExpr};
          const raw = res.data?.data;
          if (!raw) return { ok: false, error: res.data?.base_resp?.status_msg || ${JSON.stringify(fallbackError)} };
          ${bodyScript}
        } catch (err) {
          return { ok: false, error: err.message };
        }
      })()
    `);
  }

  async getCheckinStatus() {
    return this._evaluateCheckin(
      'checkin_status_',
      'axios.get("/minimax-cloud/api/v1/signin/status", { showToast: false })',
      '获取签到数据失败',
      `const days = raw.days || [];
       const today = days.find(d => d.is_today);
       return {
         ok: true,
         scene: raw.scene,
         today: today || null,
         claimable: today ? today.status === 2 : false,
         claimed: today ? today.status === 3 : false,
         days,
       };`
    );
  }

  async claimCheckin() {
    return this._evaluateCheckin(
      'checkin_claim_',
      'axios.post("/minimax-cloud/api/v1/signin/claim", {}, { showToast: false })',
      '签到失败',
      `return {
         ok: true,
         claimId: raw.claim_id,
         claimResult: raw.claim_result,
         dayNo: raw.day_no,
         points: raw.points,
         expireAtMs: raw.expire_at_ms,
         panel: raw.panel,
       };`
    );
  }
}

const defaultDriver = new MiniMaxCDPDriver();

module.exports = {
  MiniMaxCDPDriver,
  cdp: defaultDriver,
};
