'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { projectQuota, readOfficialQuota, localAccount, sessionQuota } = require('../src/gateway/quota');
const { MiniMaxCDPDriver } = require('../src/gateway/cdp');

const NOW = 1796520000000;
function body(five = 0, weekly = 80) {
  return { model_remains: [{
    model_name: 'general', current_interval_remaining_percent: five,
    current_weekly_remaining_percent: weekly,
    current_interval_total_count: 0, current_interval_usage_count: 0,
    remains_time: 120000, weekly_remains_time: 3600000,
  }] };
}

test('five-hour exhaustion keeps weekly balance and millisecond reset separate', () => {
  const q = projectQuota(body(), NOW);
  assert.equal(q.isLimited, true);
  assert.equal(q.weeklyRemainingPct, 80);
  assert.equal(q.windows.weekly.status, 'available');
  assert.equal(q.resetAtMs, NOW + 120000);
  assert.equal(q.waitSeconds, 120);
  assert.equal(q.scope, 'general');
  assert.equal(q.current_interval_total_count, undefined);
});

test('both blocked windows wait for the later reset', () => {
  const q = projectQuota(body(0, 0), NOW);
  assert.equal(q.resetAtMs, NOW + 3600000);
});

test('missing percentages and placeholder capacities do not prove availability or exhaustion', () => {
  const raw = body(undefined, undefined);
  delete raw.model_remains[0].current_interval_remaining_percent;
  delete raw.model_remains[0].current_weekly_remaining_percent;
  assert.equal(projectQuota(raw, NOW).isLimited, null);
  raw.model_remains[0].current_interval_total_count = -1;
  assert.equal(projectQuota(raw, NOW).isLimited, null);
  raw.model_remains[0].current_weekly_remaining_percent = 80;
  assert.equal(projectQuota(raw, NOW).isLimited, null);
  raw.model_remains[0].current_interval_status = 3;
  assert.equal(projectQuota(raw, NOW).isLimited, false);
  assert.equal(projectQuota(raw, NOW).windows.fiveHour.remainingPercent, 'unlimited');
});

test('media quota cannot be mistaken for text quota', () => {
  const raw = body(100, 100);
  raw.model_remains[0].model_name = 'video';
  assert.equal(projectQuota(raw, NOW).isLimited, null);
});

test('M Plan M4 and Scale use weekly quota; legacy Plus and missing context stay unknown', () => {
  const q = { ...projectQuota(body(), NOW), plan: { subscriptionType: 'm_plan', tier: 'Build' } };
  const target = { sessionId: 'fixture', modelName: 'minimax/MiniMax-M4' };
  assert.equal(q.isLimited, true); // General observation is deliberately unchanged.
  assert.equal(sessionQuota(q, target).isLimited, false);
  assert.deepEqual(sessionQuota(q, target).applicableWindows, ['weekly']);
  assert.equal(sessionQuota(q, { ...target, modelName: 'MiniMax-M3.1-Flash' }).isLimited, true);
  assert.equal(sessionQuota({ ...q, plan: { subscriptionType: 'm-plan', tier: 'Scale' } }, { ...target, modelName: 'MiniMax-M3.1-Flash' }).isLimited, false);
  assert.equal(sessionQuota({ ...q, plan: { subscriptionType: 'token_plan', tier: 'Plus' } }, target).isLimited, null);
  assert.equal(sessionQuota({ ...q, plan: { tier: 'Build' } }, target).isLimited, null);
  assert.equal(sessionQuota(q, { sessionId: 'fixture' }).isLimited, null);
  assert.equal(sessionQuota(q, { ...target, modelName: 'unknown-provider-model' }).isLimited, null);
  assert.equal(sessionQuota({ isLimited: false }, target).isLimited, null);
});

test('session-scoped evidence is bound to its target and model', () => {
  const q = { scope: 'session', sessionId: 'one', modelName: 'MiniMax-M4', isLimited: false };
  assert.equal(sessionQuota(q, { sessionId: 'one', modelName: 'MiniMax-M4' }).isLimited, false);
  assert.equal(sessionQuota(q, { sessionId: 'two', modelName: 'MiniMax-M4' }).isLimited, null);
  assert.equal(sessionQuota(q, { sessionId: 'one', modelName: 'MiniMax-M3.1-Flash' }).isLimited, null);
});

test('resume evaluates the session model instead of using the general boolean as a global gate', async () => {
  const { autoResume } = require('../src/gateway/resume');
  const q = { ...projectQuota(body(), NOW), plan: { subscriptionType: 'm_plan', tier: 'Build' } };
  for (const [modelName, plan, expected] of [
    ['MiniMax-M4', q.plan, false],
    ['MiniMax-M3.1-Flash', q.plan, true],
    ['MiniMax-M4', { subscriptionType: 'token_plan', tier: 'Plus' }, null],
    [null, q.plan, null],
  ]) {
    const result = await autoResume({
      sessionId: 'fixture', explicit: true, ignoreIdle: true, dryRun: true, now: NOW,
      quotaOverride: { ...q, plan }, history: { resumed: {} },
      queryFn: (sql) => sql.includes('from local_runtime_v2_session_auto_resume')
        ? [{ session_id: 'fixture', model_name: modelName, resume_at_ms: NOW - 100000 }]
        : [{ session_id: 'fixture', status: 'error', error_message: '2056', updated_at_ms: NOW }],
      activateFn: async () => { throw new Error('No live control in fixture'); },
      execute: async () => { throw new Error('No live requests in fixture'); },
    });
    assert.equal(result.quotaAvailable, expected === null ? null : !expected);
    assert.equal(result.resumedCount, expected === false ? 1 : 0);
    if (expected !== false) assert.equal(result.results[0].quotaEligibility.isLimited, expected);
  }
});

test('brief reports a restricted request without claiming that the plan is exhausted', () => {
  const db = require('../src/gateway/db');
  const before = { query: db.query, pending: db.pending };
  try {
    db.pending = () => [];
    db.query = (sql) => sql.includes('from local_runtime_sessions s')
      ? [{ session_id: 'fixture', status: 'error', error_message: 'HTTP429 usage_limit 2056', updated_at_ms: NOW }]
      : [];
    const value = require('../src/gateway/brief').brief({ now: NOW });
    assert.equal(value.items[0].kind, 'quota_error');
    assert.ok(!/耗尽|用尽/.test(value.items[0].why));
    assert.equal(value.items[0].suggestedCall.tool, 'minimax_status');
  } finally { Object.assign(db, before); }
});

for (const region of ['cn', 'en']) test(`${region} official account reader uses only read endpoints and whitelists output`, async () => {
  const calls = [];
  const responses = [
    { data: { userInfo: { realUserID: 'fixture-user' } } },
    { data: { workspaces: [{ workspace_type: 0, workspace_id: 'fixture-workspace', has_token_plan: true, op_group_id: 'fixture-group' }] } },
    { data: { has_token_plan: true, subscription_type: 'm_plan', token_plan_tier: 'Build', token_plan_combo_id: 'build-monthly', api_key: 'secret-must-not-escape' } },
    { ...body(), api_key: 'secret-must-not-escape' },
  ];
  const q = await readOfficialQuota({
    account: { region, accessToken: 'fixture-token' }, nowFn: () => NOW,
    fetchImpl: async (url, init) => {
      calls.push({ path: url.pathname, method: init.method });
      const origin = calls.length === 4
        ? region === 'cn' ? 'https://www.minimaxi.com' : 'https://platform.minimax.io'
        : region === 'cn' ? 'https://agent.minimax.cn' : 'https://agent.minimax.io';
      assert.equal(url.origin, origin);
      if (calls.length < 4) {
        assert.equal(url.searchParams.get('region'), region);
        assert.equal(url.searchParams.get('lang'), region === 'cn' ? 'zh' : 'en');
      }
      assert.ok(init.signal instanceof AbortSignal);
      return { ok: true, json: async () => responses.shift() };
    },
  });
  assert.equal(q.isLimited, true);
  assert.deepEqual(q.plan, { subscriptionType: 'm_plan', tier: 'Build', comboId: 'build-monthly' });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map((x) => x.path), [
    '/v1/api/user/info', '/matrix/api/v1/user/get_user_extra_info',
    '/matrix/api/v1/commerce/get_membership_info', '/v1/api/openplatform/coding_plan/remains',
  ]);
  assert.ok(!JSON.stringify(q).includes('secret'));
  assert.ok(!JSON.stringify(q).includes('fixture-'));
});

test('request errors are unknown and never leak request credentials or server bodies', async () => {
  const q = await readOfficialQuota({
    account: { region: 'cn', accessToken: 'fixture-token' }, nowFn: () => NOW,
    fetchImpl: async () => { throw new Error('Authorization: fixture-token api_key=secret'); },
  });
  assert.equal(q.isLimited, null);
  assert.equal(q.reason, 'quota-request-unavailable');
  assert.ok(!JSON.stringify(q).includes('fixture-token'));
});

test('multiple valid stored accounts require a known identity rather than choosing the first', () => {
  const row = { accessToken: 'fixture', expiresAtMs: NOW + 1000 };
  assert.equal(localAccount({ now: NOW, readFile: () => JSON.stringify({ records: { one: row } }) }), null);
  const account = localAccount({ now: NOW, readFile: (file) => {
    if (file.includes('/en/')) throw new Error('ENOENT');
    return JSON.stringify({ records: { one: row } });
  } });
  assert.equal(account.region, 'cn');
});

async function uiQuota(elements) {
  const driver = new MiniMaxCDPDriver();
  driver.evaluate = async (script) => vm.runInNewContext(script, {
    document: { querySelector: (selector) => elements[selector] || null },
  });
  return driver.getUiQuotaStatus();
}

test('absent and soft-limit UI banners do not establish restored quota', async () => {
  assert.equal((await uiQuota({})).isLimited, null);
  assert.equal((await uiQuota({ '.usage-limit-banner, [data-testid*=\'limit\']': { innerText: '即将达到用量上限' } })).isLimited, null);
  const q = await uiQuota({ "[aria-label*='限额']": { getAttribute: () => '5小时限额 剩余 0% 周限额 剩余 80%' } });
  assert.equal(q.isLimited, true);
  assert.equal(q.weeklyRemainingPct, 80);
});

test('optional observer does not send fallback requests by default or when quota is unknown', async () => {
  const { parseArgs, watchTask } = require('../scripts/async-watcher');
  assert.equal(parseArgs(['fixture']).autoResume, false);
  assert.equal(parseArgs(['fixture', '--auto-resume']).autoResume, true);
  for (const opts of [{}, { autoResume: true }]) {
    let clock = NOW;
    let sends = 0;
    const event = await watchTask({ sessionId: 'fixture', maxWaitSeconds: 1, ...opts }, {
      nowFn: () => clock, delay: async () => { clock += 2000; },
      db: {
        resolveSession: (id) => id, sessionMeta: () => ({ status: 'error', errorMessage: '2056' }),
        maxMessageId: () => 1, pending: () => [], query: () => [],
      },
      cdp: { isAvailable: async () => true, getQuotaStatus: async () => ({ isLimited: opts.autoResume ? null : false }) },
      gui: { minimaxPid: () => 1 },
      resume: { isQuotaErrorText: () => true, loadNativeAutoResumeMap: () => new Map(), autoResume: async () => { sends += 1; } },
    });
    assert.equal(event.event, 'TIMEOUT');
    assert.equal(sends, 0);
  }
});

test('observer uses session applicability, allowing verified M Plan M4 despite general five-hour limit', async () => {
  const { watchTask } = require('../scripts/async-watcher');
  const q = { ...projectQuota(body(), NOW), plan: { subscriptionType: 'm_plan', tier: 'Build' } };
  for (const [plan, modelName, expectedCalls] of [
    [q.plan, 'MiniMax-M4', 1],
    [{ subscriptionType: 'token_plan', tier: 'Plus' }, 'MiniMax-M4', 0],
    [q.plan, null, 0],
  ]) {
    let clock = NOW;
    let calls = 0;
    const event = await watchTask({ sessionId: 'fixture', maxWaitSeconds: 1, autoResume: true, nativeGraceSeconds: 0 }, {
      nowFn: () => clock, delay: async () => { clock += 2000; },
      db: {
        resolveSession: (id) => id, sessionMeta: () => ({ status: 'error', errorMessage: '2056' }),
        maxMessageId: () => 1, pending: () => [], query: () => [],
      },
      cdp: { isAvailable: async () => true, getQuotaStatus: async () => ({ ...q, plan }) },
      gui: { minimaxPid: () => 1 },
      resume: {
        isQuotaErrorText: () => true,
        loadNativeAutoResumeMap: () => new Map([['fixture', { modelName, resumeAtMs: NOW - 100000 }]]),
        autoResume: async () => { calls += 1; return { resumedCount: 0 }; },
      },
    });
    assert.equal(event.event, 'TIMEOUT');
    assert.equal(calls, expectedCalls);
  }
});

test('conflicting general balances stay unknown in either row order, only for the affected window', () => {
  const exhausted = body(0, 80).model_remains[0];
  const other = { ...body(90, 80).model_remains[0], model_name: 'General' };
  const forward = projectQuota({ model_remains: [other, exhausted] }, NOW);
  assert.deepEqual(forward, projectQuota({ model_remains: [exhausted, other] }, NOW));
  assert.equal(forward.isLimited, null);
  assert.equal(forward.fiveHourRemainingPct, null);
  assert.equal(forward.windows.fiveHour.status, 'unknown');
  assert.equal(forward.weeklyRemainingPct, 80);
  const m = { ...forward, plan: { subscriptionType: 'm_plan', tier: 'Build' } };
  assert.equal(sessionQuota(m, { modelName: 'MiniMax-M3.1-Flash' }).isLimited, null);
  assert.equal(sessionQuota(m, { modelName: 'MiniMax-M4' }).isLimited, false);
});

test('duplicate general rows preserve agreed limits but do not invent a reset time', () => {
  const item = body(0, 80).model_remains[0];
  const duplicate = (overrides) => projectQuota({ model_remains: [item, { ...item, ...overrides }] }, NOW);
  assert.deepEqual(duplicate({}), projectQuota(body(), NOW));
  assert.equal(duplicate({ current_interval_status: 3 }).isLimited, null);
  const changed = duplicate({ remains_time: 60000 });
  assert.equal(changed.isLimited, true);
  assert.equal(changed.resetAtMs, null);
  assert.equal(changed.waitSeconds, null);
  const weekly = duplicate({ current_weekly_remaining_percent: 0 });
  assert.equal(weekly.isLimited, true);
  assert.equal(weekly.windows.weekly.status, 'unknown');
});

function legacyPercent(remaining, total, kind = 'interval') {
  const item = body(0, 80).model_remains[0];
  delete item[`current_${kind}_remaining_percent`];
  item[`current_${kind}_usage_count`] = remaining;
  item[`current_${kind}_total_count`] = total;
  return item;
}

test('exact legacy and explicit percentages agree in both row orders', () => {
  const check = (legacy, modern, expected, kind = 'interval') => {
    const key = kind === 'weekly' ? 'weekly' : 'fiveHour';
    const read = (...model_remains) => projectQuota({ model_remains }, NOW);
    const forward = read(legacy, modern);
    assert.deepEqual(forward, read(modern, legacy));
    assert.equal(forward.windows[key].remainingPercent, expected);
    assert.equal(forward.windows[key].status, expected === 0 ? 'limited' : 'available');
  };
  for (let p = 0; p <= 100; p++) check(legacyPercent(p, 100), body(p, 80).model_remains[0], p);
  check(legacyPercent(0.58, 2), body(29, 80).model_remains[0], 29);
  check(legacyPercent(725, 1e4), body(7.25, 80).model_remains[0], 7.25);
  check(legacyPercent(7.25e-8, 1e4), body(7.25e-10, 80).model_remains[0], 7.25e-10);
  check(legacyPercent(29, 100, 'weekly'), body(0, 29).model_remains[0], 29, 'weekly');
  check(legacyPercent(Number.MIN_VALUE, 100), body(Number.MIN_VALUE, 80).model_remains[0], Number.MIN_VALUE);
  check(legacyPercent(1.2e308, 1.5e308), body(80, 80).model_remains[0], 80);
  check(legacyPercent(725, 1e4), legacyPercent(29, 400), 7.25);
});

test('exact quota agreement never merges distinct values after float rounding', () => {
  const modern = (p) => body(p, 80).model_remains[0];
  const read = (...model_remains) => projectQuota({ model_remains }, NOW);
  const conflict = (a, b) => {
    const forward = read(a, b);
    assert.deepEqual(forward, read(b, a));
    assert.equal(forward.isLimited, null);
    assert.equal(forward.windows.fiveHour.status, 'unknown');
    assert.equal(forward.fiveHourRemainingPct, null);
  };
  conflict(legacyPercent(29, 100), modern(28.999999999999996));
  conflict(legacyPercent(29, 100), modern(29.000000000000004));
  conflict(legacyPercent(1, 3), modern(33.33333333333333));
  conflict(legacyPercent(9007199254740892, Number.MAX_SAFE_INTEGER),
    legacyPercent(9007199254740893, Number.MAX_SAFE_INTEGER));
  conflict(modern(0), modern(Number.MIN_VALUE));
  conflict(legacyPercent(0, 100), legacyPercent(Number.MIN_VALUE, Number.MAX_VALUE));
  const tiny = read(legacyPercent(Number.MIN_VALUE, Number.MAX_VALUE));
  assert.equal(tiny.windows.fiveHour.status, 'available');
  assert.equal(tiny.fiveHourRemainingPct, null, 'unrepresentably small positive is not zero');
  assert.equal(read(legacyPercent(0, Number.MAX_VALUE)).windows.fiveHour.status, 'limited');
});
