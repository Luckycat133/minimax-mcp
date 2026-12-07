'use strict';

// Read-only account requests. Never return credentials, membership bodies or counts
// whose 0/-1 placeholders cannot establish the plan's absolute capacity.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const ORIGINS = {
  cn: ['https://agent.minimax.cn', 'https://www.minimaxi.com'],
  en: ['https://agent.minimax.io', 'https://platform.minimax.io'],
};
const record = (x) => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const md5 = (x) => createHash('md5').update(x).digest('hex');

function summarizeWindows(windows, keys, now) {
  const values = keys.map((key) => windows[key] || { status: 'unknown' });
  const limited = values.filter((x) => x.status === 'limited');
  const known = values.every((x) => ['available', 'limited', 'unlimited'].includes(x.status));
  const isLimited = limited.length ? true : known ? false : null;
  const resets = limited.map((x) => x.resetAtMs).filter(finite);
  const resetAtMs = limited.length && resets.length === limited.length ? Math.max(...resets) : null;
  return {
    status: isLimited === null ? 'unknown' : isLimited ? 'limited' : 'available',
    isLimited, resetAtMs,
    waitSeconds: resetAtMs === null ? null : Math.max(0, Math.ceil((resetAtMs - now) / 1000)),
  };
}

// General account observations do not decide a session's applicable windows.
// Rules verified against MiniMax's M Plan usage-rules / token-plan-notice on
// 2026-12-06. Legacy Plus/Max/Ultra retain their own terms: do not infer M Plan.
function sessionQuota(quota, { sessionId, modelName } = {}) {
  const model = typeof modelName === 'string' ? modelName.split('/').pop().toLowerCase() : null;
  const base = { scope: 'session', sessionId: sessionId || null, modelName: modelName || null };
  const undecided = (reason) => ({ ...base, status: 'unknown', isLimited: null, reason });
  if (!quota) return undecided('quota-unavailable');
  // Explicit, already session-scoped evidence remains supported by the internal
  // runner, including injected transports. An unscoped boolean is not evidence.
  if (quota.scope === 'session' && quota.sessionId === sessionId &&
      (!quota.modelName || typeof quota.modelName === 'string' && quota.modelName.split('/').pop().toLowerCase() === model)) {
    return { ...base, status: quota.isLimited === true ? 'limited' : quota.isLimited === false ? 'available' : 'unknown', isLimited: quota.isLimited ?? null };
  }
  if (quota.source !== 'official-api' || quota.scope !== 'general') return undecided('model-quota-applicability-unavailable');
  if (!model || !/^minimax-m\d/i.test(model)) return undecided('model-unavailable');
  const type = String(quota.plan?.subscriptionType || '').toLowerCase().replace(/[ _-]/g, '');
  const tier = String(quota.plan?.tier || '').toLowerCase();
  // Require an explicit plan-family fact; neither the selected model nor an
  // ambiguous legacy tier establishes that a subscription was upgraded.
  if (type !== 'mplan') return undecided('plan-applicability-unavailable');
  if (!['go', 'explore', 'build', 'scale'].includes(tier)) return undecided('plan-tier-unavailable');
  const keys = tier === 'scale' || /^minimax-m4(?:$|-)/.test(model)
    ? ['weekly'] : ['fiveHour', 'weekly'];
  return {
    ...base, ...summarizeWindows(quota.windows || {}, keys, quota.observedAtMs || Date.now()),
    source: 'official-api', applicableWindows: keys, applicabilitySource: 'm-plan-usage-rules-2026-12-06',
  };
}

function unknown(reason, now = Date.now()) {
  return {
    status: 'unknown', isLimited: null, source: null,
    observedAtMs: now, reason,
    fiveHourRemainingPct: null, weeklyRemainingPct: null,
    resetAtMs: null, waitSeconds: null,
  };
}

function quotaWindow(item, kind, now) {
  const prefix = `current_${kind}`;
  const unlimited = item[`${prefix}_status`] === 3;
  let percent = item[`${prefix}_remaining_percent`];
  if (percent === undefined) {
    const total = item[`${prefix}_total_count`];
    const remaining = item[`${prefix}_usage_count`];
    // The legacy "usage_count" field means remaining, unlike SDK used_percent.
    percent = finite(total) && total > 0 && finite(remaining)
      ? remaining / total * 100 : null;
  }
  if (!finite(percent) || percent < 0 || percent > 100) percent = null;
  const duration = item[kind === 'interval' ? 'remains_time' : 'weekly_remains_time'];
  const resetAtMs = finite(duration) && duration >= 0 ? now + duration : null;
  return {
    remainingPercent: unlimited ? 'unlimited' : percent,
    status: unlimited ? 'unlimited' : percent === null ? 'unknown' : percent === 0 ? 'limited' : 'available',
    resetAtMs,
  };
}

function projectQuota(body, now = Date.now()) {
  const data = record(record(body).data || body);
  const item = (Array.isArray(data.model_remains) ? data.model_remains : [])
    .find((x) => typeof record(x).model_name === 'string' && x.model_name.toLowerCase() === 'general');
  if (!item) return unknown('text-quota-unavailable', now);
  const fiveHour = quotaWindow(item, 'interval', now);
  const weekly = quotaWindow(item, 'weekly', now);
  return {
    ...summarizeWindows({ fiveHour, weekly }, ['fiveHour', 'weekly'], now),
    source: 'official-api', observedAtMs: now, scope: 'general',
    windows: { fiveHour, weekly },
    fiveHourRemainingPct: finite(fiveHour.remainingPercent) ? fiveHour.remainingPercent : null,
    weeklyRemainingPct: finite(weekly.remainingPercent) ? weekly.remainingPercent : null,
  };
}

// Refuse ambiguous accounts instead of silently selecting the first auth record.
function localAccount({ readFile = fs.readFileSync, home = os.homedir(), now = Date.now() } = {}) {
  const accounts = [];
  for (const region of Object.keys(ORIGINS)) {
    let auth;
    try {
      auth = JSON.parse(readFile(path.join(home, '.minimax', 'auth', 'prod', region, 'mcode-public', 'auth.json'), 'utf8'));
    } catch (_) { continue; }
    for (const value of Object.values(record(auth.records))) {
      const row = record(value);
      if (typeof row.accessToken !== 'string' || !row.accessToken.trim()) continue;
      if (finite(row.expiresAtMs) && row.expiresAtMs <= now) continue;
      accounts.push({ region, accessToken: row.accessToken.trim() });
    }
  }
  return accounts.length === 1 ? accounts[0] : null;
}

async function readOfficialQuota(options = {}) {
  const nowFn = options.nowFn || Date.now;
  const fetchImpl = options.fetchImpl || fetch;
  const account = options.account || localAccount({ ...options, now: nowFn() });
  if (!account || !ORIGINS[account.region]) return unknown('account-unavailable-or-ambiguous', nowFn());
  const [matrixOrigin, openOrigin] = ORIGINS[account.region];
  const request = async (url, init) => {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('quota-request-unavailable');
    const body = record(await response.json());
    const code = body.statusInfo?.code ?? body.base_resp?.status_code;
    if (code !== undefined && code !== 0) throw new Error('quota-request-unavailable');
    return body;
  };
  const matrix = async (route, payload, userId = '0') => {
    const now = nowFn();
    const url = new URL(route, matrixOrigin);
    url.search = new URLSearchParams({
      device_platform: 'web', biz_id: '3', app_id: '3001', version_code: '22201',
      unix: String(now), timezone_offset: String(-new Date(now).getTimezoneOffset() * 60),
      sys_language: account.region === 'cn' ? 'zh' : 'en', lang: account.region === 'cn' ? 'zh' : 'en',
      device_id: '0', user_id: userId, client: 'desktop', region: account.region, is_desktop: '1',
    }).toString();
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const second = Math.floor(now / 1000);
    return request(url, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        Accept: 'application/json', 'Content-Type': 'application/json',
        Authorization: `Bearer ${account.accessToken}`,
        yy: md5(`${encodeURIComponent(`${url.pathname}${url.search}`)}_${body || '{}'}${md5(String(now))}ooui`),
        'x-timestamp': String(second), 'x-signature': md5(`${second}I*7Cf%WZ#S&%1RlZJ&C2${body}`),
      },
      ...(body ? { body } : {}),
    });
  };
  try {
    const info = await matrix('/v1/api/user/info');
    const user = record((info.data || info).userInfo || (info.data || info).user_info);
    const userId = user.realUserID || user.real_user_id;
    if (typeof userId !== 'string' || !userId) return unknown('account-identity-unavailable', nowFn());
    const extra = await matrix('/matrix/api/v1/user/get_user_extra_info', {}, userId);
    const workspace = (record(extra.data || extra).workspaces || [])
      .find((x) => record(x).workspace_type === 0 && x.workspace_id !== undefined);
    if (!workspace) return unknown('personal-workspace-unavailable', nowFn());
    const membership = await matrix('/matrix/api/v1/commerce/get_membership_info', { workspace_id: workspace.workspace_id }, userId);
    const plan = record(membership.data || membership);
    if (workspace.has_token_plan !== true && plan.has_token_plan !== true) return unknown('subscription-unavailable', nowFn());
    const groupId = workspace.op_group_id || plan.op_group_id;
    if (typeof groupId !== 'string' || !groupId) return unknown('subscription-unavailable', nowFn());
    const url = new URL('/v1/api/openplatform/coding_plan/remains', openOrigin);
    url.search = new URLSearchParams({ business: 'Agent', device_platform: 'desktop' }).toString();
    const body = await request(url, { method: 'GET', headers: {
      Accept: 'application/json', Authorization: `Bearer ${account.accessToken}`, 'X-Group-Id': groupId,
    } });
    const facts = {};
    for (const [key, field] of Object.entries({ subscriptionType: 'subscription_type', tier: 'token_plan_tier', comboId: 'token_plan_combo_id' })) {
      const value = plan[field] ?? workspace[field];
      if (typeof value === 'string' && value.trim()) facts[key] = value.trim();
    }
    return { ...projectQuota(body, nowFn()), plan: facts };
  } catch (_) {
    // Errors can contain signed URLs, headers or response payloads. Keep only this reason.
    return unknown('quota-request-unavailable', nowFn());
  }
}

module.exports = { readOfficialQuota, projectQuota, localAccount, unknown, sessionQuota };
