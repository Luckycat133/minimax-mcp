/**
 * cdp-scripts.js — 注入 MiniMax Code 渲染进程执行的前端脚本模板。
 */

'use strict';

const CONTROL_CONTEXT = `
  const visible = (el) => Boolean(el?.getClientRects().length && !el.closest('[aria-hidden="true"]'));
  const enabled = (el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const taskHome = () => {
    const home = document.querySelector('[data-testid="mavis-home-content"]');
    return visible(home) ? home : null;
  };
  const activeSession = () => {
    if (taskHome()) return null;
    const rows = [...document.querySelectorAll('[data-shortcut-session-active="true"][data-shortcut-session-target]')];
    const ids = new Set(rows.filter(visible).map(row => row.dataset.shortcutSessionTarget));
    if (ids.size === 1) return ids.values().next().value;
    return window.__MAVIS_SESSION_STORE__?.getState?.()?.activeSessionId || null;
  };
  const sessionRow = (id) => {
    if (!id) return null;
    const key = CSS.escape(id);
    const rows = document.querySelectorAll(
      'button[data-shortcut-session-target="' + key + '"], button[data-session-id="' + key + '"], [data-session-id="' + key + '"] button[aria-current]'
    );
    return [...rows].find(visible) || null;
  };
  const conversation = (sessionId) => {
    const scopes = [...document.querySelectorAll('[data-testid="chat-main-conversation"]:not([data-floating-chat])')];
    const matches = scopes.filter(scope => visible(scope) && scope.querySelector(
      '[data-testid="message-list"][data-chat-selection-session-id="' + CSS.escape(sessionId) + '"]'
    ));
    return matches.length === 1 ? matches[0] : null;
  };
  const scopeFor = (target) => {
    if (target.newSession) return taskHome();
    const id = activeSession();
    if (target.sessionId && id !== target.sessionId) return null;
    return id ? conversation(id) : taskHome();
  };
  const editorIn = (scope) => scope?.querySelector('[data-testid="message-textarea"]');
  const normalize = (value) => String(value ?? '').replace(/\\r\\n?/g, '\\n').trim();
  const editorText = (editor) => normalize(editor.value ?? editor.innerText);
`;

function buildAnswerQuestionScript(requestId, steps) {
  return `(async (requestId, steps) => {
    const byTestId = (scope, id) => scope.querySelector('[data-testid="' + CSS.escape(id) + '"]');
    const card = () => document.querySelector('[data-testid="questionnaire-composer"][data-request-id="' + CSS.escape(requestId) + '"]');
    const usable = (el) => Boolean(el?.getClientRects().length && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
    const pressed = (el) => el?.getAttribute('aria-checked') === 'true';
    const pause = () => new Promise(resolve => setTimeout(resolve, 45));
    const fail = (error) => ({ ok: false, error });
    if (!usable(card()) || !document.hasFocus()) return fail('请在 MiniMax 中打开目标问卷卡片后重试');
    const expectedStep = (root, step) => {
      if (step.options.length) return step.options.every((item) => byTestId(root, 'questionnaire-option-' + step.stepId + '-' + item.optionId));
      return Boolean(byTestId(root, 'questionnaire-others-toggle-' + step.stepId));
    };

    for (let index = 1; index < steps.length; index += 1) {
      const root = card();
      if (!usable(root) || !document.hasFocus()) return fail('目标卡片已切换或 MiniMax 失去焦点');
      const previous = byTestId(root, 'questionnaire-progress-prev');
      if (!usable(previous)) break;
      previous.click();
      await pause();
    }

    for (const [index, step] of steps.entries()) {
      const root = card();
      if (!usable(root) || !document.hasFocus()) return fail('目标卡片已切换或 MiniMax 失去焦点');
      if (!expectedStep(root, step)) return fail('当前步骤与问卷记录不匹配');
      const answer = step.answer;
      if (!answer) {
        const skip = byTestId(root, 'questionnaire-skip');
        if (!usable(skip)) return fail('当前问卷步骤无法跳过');
        skip.click();
        if (index === steps.length - 1) return { ok: true };
        await pause();
        continue;
      }

      const option = (id) => byTestId(root, 'questionnaire-option-' + step.stepId + '-' + id);
      const other = byTestId(root, 'questionnaire-others-toggle-' + step.stepId);
      const selected = new Set(answer.optionIds);
      const relevant = step.options.map((item) => ({ id: item.optionId, button: option(item.optionId) }));
      if (relevant.some(({ button }) => !usable(button))) return fail('当前步骤的选项与问卷记录不匹配');
      if (step.selectionMode === 'single' && !answer.selectedOther) {
        const button = option(answer.optionIds[0]);
        if (!usable(button)) return fail('目标单选项不可用');
        button.click();
        if (index === steps.length - 1) return { ok: true };
        await pause();
        continue;
      }

      for (const { id, button } of relevant) {
        if (pressed(button) === selected.has(id)) continue;
        button.click();
        await pause();
      }
      if (pressed(other) !== answer.selectedOther) {
        if (!usable(other)) return fail('目标步骤的其他选项不可用');
        other.click();
        await pause();
      }
      if (answer.selectedOther) {
        const editor = byTestId(root, 'questionnaire-others-input-' + step.stepId);
        if (!usable(editor) || !editor.isContentEditable) return fail('找不到问卷文本输入框');
        editor.focus();
        const selection = document.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('insertText', false, answer.otherText);
        if (editor.innerText.trim() !== answer.otherText.trim()) return fail('问卷文本写入未确认');
        await pause();
      }
      if (relevant.some(({ id, button }) => pressed(button) !== selected.has(id)) || pressed(other) !== answer.selectedOther) {
        return fail('当前步骤的选项未确认');
      }
      const last = index === steps.length - 1;
      const next = byTestId(root, last ? 'questionnaire-submit' : 'questionnaire-next');
      if (!usable(next) || !document.hasFocus()) return fail('问卷提交或下一步按钮不可用');
      next.click();
      if (last) return { ok: true };
      await pause();
    }
    return fail('未找到提交步骤');
  })(${JSON.stringify(requestId)}, ${JSON.stringify(steps)})`;
}

const QUOTA_STATUS_SCRIPT = `
  (() => {
    const banner = document.querySelector(".usage-limit-banner, [data-testid*='limit']");
    const resetBtn = document.querySelector(".reset-card-use-button");
    const buyBtn = document.querySelector("[data-testid*='buy_credits']");
    const upgradeBtn = document.querySelector("[data-testid*='upgrade']");
    const text = banner ? banner.innerText.trim() : "";
    const mReset = text.match(/(?:将于|reset at)\\s*([^\\s,。]+(?:\\s*[\\d:]+)?)\\s*(?:重置|\\.)/i) || text.match(/将于\\s*([\\d:]+)\\s*重置/);

    let fiberResetAtMs = null;
    if (banner) {
      const fiberKey = Object.keys(banner).find(k => k.startsWith('__reactFiber'));
      if (fiberKey && banner[fiberKey]) {
        let curr = banner[fiberKey];
        for (let depth = 0; curr && depth < 20; depth += 1) {
          if (curr.memoizedProps && typeof curr.memoizedProps.resetAtMs === 'number') {
            fiberResetAtMs = curr.memoizedProps.resetAtMs;
            break;
          }
          curr = curr.return;
        }
      }
    }

    let resetAtMs = fiberResetAtMs;
    const resetAtStr = mReset ? mReset[1] : null;
    if (!resetAtMs && resetAtStr) {
      try {
        const mCnDate = resetAtStr.match(/^(\\d{1,2})月(\\d{1,2})日\\s*(\\d{1,2}):(\\d{2})$/);
        if (mCnDate) {
          const now = new Date();
          const target = new Date(now.getFullYear(), Number(mCnDate[1]) - 1, Number(mCnDate[2]), Number(mCnDate[3]), Number(mCnDate[4]), 0, 0);
          if (target.getTime() < now.getTime() - 86400000) target.setFullYear(target.getFullYear() + 1);
          resetAtMs = target.getTime();
        } else if (/^\\d{1,2}:\\d{2}$/.test(resetAtStr)) {
          const now = new Date();
          const [h, m] = resetAtStr.split(':').map(Number);
          const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
          if (target.getTime() < now.getTime() - 60000) target.setDate(target.getDate() + 1);
          resetAtMs = target.getTime();
        } else {
          const parsed = Date.parse(resetAtStr);
          if (!isNaN(parsed)) resetAtMs = parsed;
        }
      } catch {}
    }

    const quotaEl = document.querySelector("[aria-label*='限额']");
    const quotaAria = quotaEl ? (quotaEl.getAttribute("aria-label") || "") : "";
    const m5h = quotaAria.match(/5\\s*小时限额\\s*剩余\\s*(\\d+(?:\\.\\d+)?)%/);
    const mWk = quotaAria.match(/周限额\\s*剩余\\s*(\\d+(?:\\.\\d+)?)%/);
    const fiveHourRemainingPct = m5h ? Number(m5h[1]) : null;
    const weeklyRemainingPct = mWk ? Number(mWk[1]) : null;
    const isAriaLimited = (fiveHourRemainingPct !== null && fiveHourRemainingPct <= 0) ||
      (weeklyRemainingPct !== null && weeklyRemainingPct <= 0);

    const isHardLimited = Boolean(resetBtn) || isAriaLimited || /已达到?[^。\\n]{0,12}上限/.test(text) || /usage limit reached/i.test(text);
    const isLimited = isHardLimited ? true
      : fiveHourRemainingPct !== null && weeklyRemainingPct !== null ? false : null;
    const waitSeconds = resetAtMs ? Math.max(0, Math.ceil((resetAtMs - Date.now()) / 1000)) : null;

    return {
      status: isLimited === null ? 'unknown' : isLimited ? 'limited' : 'available',
      isLimited,
      source: 'ui',
      scope: 'visible-account-ui',
      observedAtMs: Date.now(),
      isApproachingLimit: Boolean(banner) && !isHardLimited,
      fiveHourRemainingPct,
      weeklyRemainingPct,
      quotaAria: quotaAria || null,
      resetAt: resetAtStr,
      resetAtMs,
      waitSeconds,
      hasResetCard: Boolean(resetBtn && !resetBtn.disabled),
      canBuyCredits: Boolean(buyBtn),
      canUpgrade: Boolean(upgradeBtn),
      bannerSummary: (text || quotaAria).replace(/\\s+/g, " ").slice(0, 100)
    };
  })()
`;

module.exports = {
  CONTROL_CONTEXT,
  buildAnswerQuestionScript,
  QUOTA_STATUS_SCRIPT,
};
