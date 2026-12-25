'use strict';
/**
 * edge.test.js — 边界与回归测试。
 */

const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { mock } = require('node:test');
const childProcess = require('node:child_process');
const { createRuntimeFixture } = require('./helpers/runtime-db');
const { createSuite, parsePayload: payload } = require('./helpers/check-runner');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-mcp-test-'));
process.on('exit', () => fs.rmSync(TMP_HOME, { recursive: true, force: true }));
const fixture = createRuntimeFixture(TMP_HOME);
const prevEnv = {
  MINIMAX_MCP_HOME: process.env.MINIMAX_MCP_HOME,
  MINIMAX_DB_PATH: process.env.MINIMAX_DB_PATH,
  MINIMAX_SQLITE_BIN: process.env.MINIMAX_SQLITE_BIN,
};
process.env.MINIMAX_MCP_HOME = TMP_HOME;
process.env.MINIMAX_DB_PATH = fixture.dbPath;
process.env.MINIMAX_SQLITE_BIN = 'sqlite3';
process.on('exit', () => {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const execFileSync = childProcess.execFileSync;
mock.method(childProcess, 'execFileSync', (command, args, options) => {
  if (command === 'ioreg') return '"HIDIdleTime" = 600000000000';
  assert.equal(command, 'sqlite3', 'unexpected desktop command');
  assert.deepStrictEqual(args.slice(0, 3), ['-readonly', '-json', fixture.dbPath]);
  return execFileSync(command, args, options);
});
mock.method(require('../src/gateway/cdp').cdp, 'isAvailable', async () => false);

const ROOT = path.join(__dirname, '..');
const db = require(path.join(ROOT, 'src/gateway/db'));
const qn = require(path.join(ROOT, 'src/mcp/questionnaire'));
const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
const watch = require(path.join(ROOT, 'src/gateway/watch'));
const { emit, handle } = require(path.join(ROOT, 'src/mcp/stdio-server'));
const { validateArgs } = require(path.join(ROOT, 'src/mcp/validate'));

const { check, run } = createSuite();

check('SQL 字面量里的 ? 不会被当成占位符', () => {
  const rows = db.query("select '?' as a, ? as b, 'x?y' as c", ['hello']);
  assert.strictEqual(rows[0].a, '?');
  assert.strictEqual(rows[0].b, 'hello');
  assert.strictEqual(rows[0].c, 'x?y');
});

check('占位符数量与参数不一致会报错', () => {
  assert.throws(() => db.query('select ? as a, ? as b', ['only-one']), /占位符/);
  assert.throws(() => db.query('select 1', ['extra']), /占位符/);
});

check('字符串参数里的单引号被正确转义', () => {
  const rows = db.query('select ? as v', ["O'Brien"]);
  assert.strictEqual(rows[0].v, "O'Brien");
});

check('注入式参数不会改变语义', () => {
  const rows = db.query('select ? as v', ["' OR 1=1 --"]);
  assert.strictEqual(rows[0].v, "' OR 1=1 --");
});

check('checkResult 对不存在的会话不崩', () => {
  const r = db.checkResult('mvs_does_not_exist', 0);
  assert.strictEqual(r.done, false);
  assert.strictEqual(r.status, null);
});

check('checkResult 结构完整', () => {
  const sid = db.listSessions(1)[0]?.sessionId;
  assert.ok(sid, '至少应该有一个会话');
  const r = db.checkResult(sid, 0);
  for (const k of ['status', 'lastSeen', 'best', 'done']) {
    assert.ok(k in r, `缺字段 ${k}`);
  }
  assert.strictEqual(typeof r.done, 'boolean');
  const meta = db.sessionMeta(sid);
  assert.ok('errorMessage' in meta, 'sessionMeta 必须返回 errorMessage 供 watcher 识别 2056');
});

check('get_result 对不存在的 sessionId 报错，不静默换成别的会话', async () => {
  const res = await callTool('minimax_get_result', { sessionId: 'mvs_nope', timeoutSeconds: 1 });
  assert.strictEqual(res.isError, true, '必须报错');
  assert.ok(/找不到会话/.test(payload(res).error), payload(res).error);
});

check('at 格式不对要报错，不能变成 NaN 点出去', async () => {
  for (const bad of ['abc', '12,abc', '1,2,3', '', ' -1,5']) {
    const res = await callTool('minimax_send_message', { message: 'x', at: bad, preview: true });
    assert.strictEqual(res.isError, true, `"${bad}" 应该被拒绝`);
  }
});

check('合法 at 能通过校验', async () => {
  const res = await callTool('minimax_send_message', { message: 'x', at: ' 640 , 880 ', preview: true });
  assert.strictEqual(res.isError, false, payload(res).error);
  const p = payload(res);
  assert.strictEqual(p.preview, true);
  assert.strictEqual(p.inputAt.x, 640);
});

check('selections 传成字符串或含数组项不崩，报可读错误', () => {
  const detail = {
    requestId: 'ask_x', steps: [{ stepId: 's1', options: [{ optionId: 'o1' }], selectionMode: 'single' }],
  };
  assert.ok(qn.normalizeSelections(detail, 'o1').errors.length > 0);
  assert.ok(qn.normalizeSelections(detail, [[]]).errors.some((e) => /不是对象/.test(e)));
});

check('selections 传 null 走必答校验', () => {
  const detail = {
    requestId: 'ask_x', steps: [{ stepId: 's1', options: [{ optionId: 'o1' }], selectionMode: 'single' }],
  };
  const r = qn.normalizeSelections(detail, null);
  assert.ok(r.errors.some((e) => /缺少必答步骤/.test(e)), r.errors.join('|'));
});

check('steps 为空的问卷不会崩', () => {
  const r = qn.normalizeSelections({ requestId: 'ask_x', steps: [] }, []);
  assert.deepStrictEqual(r.errors, []);
  assert.deepStrictEqual(r.answers, []);
});

check('emit 立刻写 stdout，不等下一次客户端消息', () => {
  const orig = process.stdout.write.bind(process.stdout);
  let captured = '';
  process.stdout.write = (chunk) => { captured += chunk; return true; };
  try {
    emit('notifications/tasks/status', { taskId: 't1', status: 'completed' });
  } finally {
    process.stdout.write = orig;
  }
  assert.ok(captured.includes('notifications/tasks/status'), '通知没写出去');
  assert.ok(captured.trim().endsWith('}'), '必须是一整行 JSON');
});

check('JSON-RPC 非法请求对象返回 -32600 而不崩溃', async () => {
  for (const invalid of [null, 42, 'bad', [], { id: 7 }]) {
    const res = await handle(invalid);
    assert.strictEqual(res.error.code, -32600);
  }
});

check('未知参数被拒绝且显式 undefined 字段被剥离', async () => {
  const res = await callTool('minimax_status', { 乱传的: 1 });
  assert.strictEqual(res.isError, true);
  assert.ok(/不是这个工具支持的参数/.test(payload(res).error));

  const cleaned = validateArgs(
    { inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer', default: 5 } }, additionalProperties: false } },
    { a: undefined, b: undefined }
  );
  assert.strictEqual(cleaned.ok, true);
  assert.deepStrictEqual(cleaned.args, { b: 5 });
  assert.strictEqual(Object.hasOwn(cleaned.args, 'a'), false);
});

check('类型错误与非法截图宽高被拒绝', async () => {
  const res = await callTool('minimax_screenshot', { x: 'abc', y: 1 });
  assert.strictEqual(res.isError, true);
  assert.ok(/类型应为 number/.test(payload(res).error));

  const zeroRegion = await callTool('minimax_desktop', { action: 'screenshot', mode: 'region', x: 0, y: 0, width: 0, height: 10 });
  assert.strictEqual(zeroRegion.isError, true);
  assert.ok(/不能小于 1/.test(payload(zeroRegion).error));
});

check('遗留 Bot 工具别名严格隔离读写与轮次控制动作', async () => {
  const badTurn = await callTool('minimax_bot_turn', { target: 'bot:demo' });
  assert.strictEqual(badTurn.isError, true);
  assert.ok(/minimax_bot_turn 需要指定 action/.test(payload(badTurn).error));

  const badMessageAction = await callTool('minimax_bot_message', { action: 'cancel', target: 'bot:demo' });
  assert.strictEqual(badMessageAction.isError, true);
  assert.ok(/minimax_bot_message 只支持 action/.test(payload(badMessageAction).error));
});

check('超出范围的数字被拒绝', async () => {
  const res = await callTool('minimax_search', { query: 'x', limit: 99999 });
  assert.strictEqual(res.isError, true);
  assert.ok(/不能大于/.test(payload(res).error));
});

check('watch 拒绝非法 policy.mode', async () => {
  const res = await callTool('minimax_watch', { policy: { mode: '乱来' } });
  assert.strictEqual(res.isError, true);
  assert.ok(/只能是/.test(payload(res).error));
});

check('read_session 能往前翻页，且页码单调变小', async () => {
  const sid = fixture.sessionId;
  const first = payload(await callTool('minimax_read_session', { session: sid, limit: 3 }));
  assert.strictEqual(first.messages.length, 3);
  assert.strictEqual(first.hasMore, true);
  const anchor = first.oldestId;
  const second = payload(await callTool('minimax_read_session', { session: sid, limit: 3, before: anchor }));
  assert.ok(second.messages.length > 0, '翻页不该空');
  for (const m of second.messages) {
    assert.ok(m.id < anchor, `翻页后不该出现 >= ${anchor} 的消息（拿到 ${m.id}）`);
  }
});

check('events 的 since 非法时明确报错，不静默返回全部', async () => {
  const res = await callTool('minimax_events', { since: '不是时间' });
  assert.strictEqual(res.isError, true);
  assert.ok(/不是合法时间/.test(payload(res).error));
});

check('watch 策略可持久化，嵌套 undefined 不冲掉默认字段且状态损坏可自愈', () => {
  const before = watch.loadPolicy();
  try {
    watch.savePolicy({ minIdleSeconds: 45 });
    const mid = watch.loadPolicy();
    assert.strictEqual(mid.minIdleSeconds, 45);
    assert.ok(mid.autoNudge === undefined || typeof mid.autoNudge === 'object');

    watch.savePolicy({ autoNudge: { cooldownMinutes: 30 } });
    const eff = watch.effectivePolicy({ autoNudge: { message: undefined } });
    assert.strictEqual(eff.autoNudge.cooldownMinutes, 30);
    assert.ok(eff.autoNudge.message, 'undefined 覆盖项不得冲掉默认 message');
    assert.strictEqual(eff.minIdleSeconds, 45, '上次写的值要保留');

    fs.writeFileSync(watch.STATE_FILE, '[]');
    const recovered = watch.loadState();
    assert.deepStrictEqual(recovered.sessions, {});
    assert.deepStrictEqual(recovered.emitted, {});
  } finally {
    fs.rmSync(watch.STATE_FILE, { force: true });
    if (Object.keys(before).length === 0) {
      fs.rmSync(watch.POLICY_FILE, { force: true });
    } else {
      fs.writeFileSync(watch.POLICY_FILE, JSON.stringify(before, null, 2));
    }
  }
});

check('搜索能按会话标题命中，且和正文命中区分开', async () => {
  const title = db.recentlyTouchedSessions(5).map((x) => x.title).find((t) => t && t.length >= 2);
  assert.strictEqual(title, 'MiniMax fixture history');
  const hits = payload(await callTool('minimax_search', { query: title.slice(0, 4), limit: 10 })).hits;
  assert.ok(hits.some((h) => h.kind === 'session'), '应该至少有一条 kind=session 的命中');
  assert.ok(hits.every((h) => h.kind === 'session' || h.kind === 'message'), 'kind 只能是 session/message');
});

check('搜索空关键词报错，不返回最近若干条冒充结果', async () => {
  const res = await callTool('minimax_search', { query: '   ' });
  assert.strictEqual(res.isError, true);
  assert.ok(/不能为空/.test(payload(res).error));
});

check('卡住的会话会走自动催促，并保留发送活跃守卫', async () => {
  const sid = db.listSessions(1)[0]?.sessionId;
  assert.strictEqual(sid, fixture.sessionId);

  const fakeBrief = () => ({
    headline: '', counts: {}, scannedSessions: 1, quietSessions: 0,
    taskFailures: [],
    items: [{ kind: 'stalled', sessionId: sid, title: '测试会话', age: '11 分钟前', why: '末条是用户消息', next: '' }],
  });

  const policy = {
    mode: 'act', minIdleSeconds: 0, maxActionsPerTick: 1,
    autoNudge: { enabled: true, cooldownMinutes: 0, message: '看起来停住了，需要我做什么吗？' },
    allowSessions: [sid],
  };

  const planned = await watch.tick({ policy, dryRun: true, briefFn: fakeBrief });
  const plan = planned.actions.find((a) => a.tool === 'minimax_send_message');
  assert.ok(plan, '应该有自动催促的计划');
  assert.strictEqual(plan.planned, true, 'dryRun 下必须标 planned');

  const calls = [];
  const real = await watch.tick({
    policy,
    briefFn: fakeBrief,
    execute: (tool, args) => {
      calls.push({ tool, args });
      return { content: [{ type: 'text', text: JSON.stringify({ sent: true, verified: true, sessionId: sid }) }], isError: false };
    },
  });
  assert.strictEqual(calls.length, 1, '应该只执行一个动作');
  assert.strictEqual(calls[0].tool, 'minimax_send_message');
  assert.strictEqual(calls[0].args.sessionId, sid);
  assert.strictEqual(calls[0].args.send, true);
  assert.notStrictEqual(calls[0].args.force, true, '发送前仍需检查近期活动');
  assert.ok(real.actions.some((a) => a.ok === true));
});

check('非 act 模式绝不自动催促', async () => {
  const sid = db.listSessions(1)[0]?.sessionId;
  const calls = [];
  await watch.tick({
    policy: { mode: 'observe', allowSessions: [sid] },
    briefFn: () => ({
      headline: '', counts: {}, scannedSessions: 1, quietSessions: 0, taskFailures: [],
      items: [{ kind: 'stalled', sessionId: sid, title: 'x', age: '99 分钟前', why: '', next: '' }],
    }),
    execute: (tool) => { calls.push(tool); return { content: [{ type: 'text', text: '{}' }] }; },
  });
  assert.strictEqual(calls.length, 0, 'observe 模式不该执行任何动作');
});

check('watch 额度恢复后自动触发断点续传并记录事件', async () => {
  const sid = db.listSessions(1)[0]?.sessionId;
  const calls = [];
  const r = await watch.tick({
    policy: { mode: 'act', maxActionsPerTick: 1, allowSessions: [sid] },
    briefFn: () => ({
      headline: '', counts: {}, scannedSessions: 1, quietSessions: 0, taskFailures: [], items: [],
    }),
    autoResume: true,
    autoResumeFn: async ({ execute }) => {
      const res = await execute('minimax_agent', { sessionId: sid, message: '继续', send: true, force: true });
      return {
        ok: true, quotaAvailable: true, resumedCount: 1,
        results: [{ sessionId: sid, title: '测试续传', type: 'native', tool: 'minimax_agent', ok: true, verified: true, why: '额度恢复' }],
        raw: res,
      };
    },
    execute: (tool, args) => {
      calls.push({ tool, args });
      return { content: [{ type: 'text', text: JSON.stringify({ sent: true, verified: true, sessionId: sid }) }] };
    },
  });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].tool, 'minimax_agent');
  assert.ok(r.actions.some((a) => a.tool === 'minimax_agent' && a.ok === true));
  assert.ok(r.events.some((e) => e.type === 'auto_resume'));
});

check('async-watcher 遇到 2056 限流不早退，跨重置兜底续传直至 idle 完成才唤醒', async () => {
  const { watchTask } = require(path.join(ROOT, 'scripts/async-watcher'));
  const statuses = [
    { status: 'started', title: '测试任务', errorMessage: '' },
    { status: 'error', title: '测试任务', errorMessage: '已达到 Token Plan 用量上限 (2056)' },
    { status: 'error', title: '测试任务', errorMessage: '已达到 Token Plan 用量上限 (2056)' },
    { status: 'started', title: '测试任务', errorMessage: '' },
    { status: 'idle', title: '测试任务', errorMessage: '' },
  ];
  let step = 0;
  let now = 1_700_000_000_000;
  let resumedCalled = 0;
  const fakeDb = {
    resolveSession: (id) => id,
    sessionMeta: () => statuses[Math.min(step, statuses.length - 1)],
    maxMessageId: () => (step >= 4 ? 105 : 100),
    pending: () => [],
    query: () => [],
    checkResult: () => (
      step >= 4
        ? { status: 'idle', done: true, best: { id: 105, text: '最终完成了全部输出' } }
        : { status: statuses[Math.min(step, statuses.length - 1)].status, done: false, best: null }
    ),
    readSession: () => ({ messages: [{ id: 105, role: 'assistant', content: '最终完成了全部输出' }] }),
  };
  const fakeCdp = {
    isAvailable: async () => true,
    getQuotaStatus: async () => ({ scope: 'session', sessionId: 'mvs_test_2056', isLimited: step < 2 }),
  };
  const ev = await watchTask(
    { sessionId: 'mvs_test_2056', afterMessageId: 90, pollMs: 1, quotaPollMs: 1, nativeGraceSeconds: 0, autoResume: true },
    {
      db: fakeDb,
      gui: { minimaxPid: () => 12345 },
      cdp: fakeCdp,
      resume: {
        isQuotaErrorText: (m) => /2056/.test(m || ''),
        loadNativeAutoResumeMap: () => new Map(),
        autoResume: async ({ sessionId }) => {
          resumedCalled += 1;
          return { ok: true, resumedCount: 1, results: [{ sessionId, ok: true, detail: { messageId: 103 } }] };
        },
      },
      nowFn: () => now,
      delay: async () => { now += 61_000; step += 1; },
    }
  );
  assert.strictEqual(ev.event, 'TASK_FINISHED');
  assert.strictEqual(resumedCalled, 1, '额度重置后应自动触发一次续传');
  assert.strictEqual(ev.lastAssistantMessageId, 105);
  assert.ok(ev.result.includes('最终完成'));
});

check('async-watcher 检测到客户端退出后不死等，返回 APP_OFFLINE', async () => {
  const { watchTask } = require(path.join(ROOT, 'scripts/async-watcher'));
  let now = 1_700_000_000_000;
  const ev = await watchTask(
    { sessionId: 'mvs_offline', quotaPollMs: 1, offlineGraceSeconds: 30 },
    {
      db: {
        resolveSession: (id) => id,
        sessionMeta: () => ({ status: 'error', title: '离线测试', errorMessage: '2056' }),
        maxMessageId: () => 10,
        pending: () => [],
        query: () => [],
      },
      gui: { minimaxPid: () => null },
      cdp: { isAvailable: async () => false },
      resume: { isQuotaErrorText: () => true, loadNativeAutoResumeMap: () => new Map() },
      nowFn: () => now,
      delay: async () => { now += 20_000; },
    }
  );
  assert.strictEqual(ev.event, 'APP_OFFLINE');
});

check('autoResume 额度未知时不发送续传消息', async () => {
  const resume = require(path.join(ROOT, 'src/gateway/resume'));
  const r = await resume.autoResume({
    sessionId: 'mvs_unknown_quota',
    explicit: true,
    ignoreIdle: true,
    quotaOverride: { isLimited: null },
    queryFn: () => [{
      session_id: 'mvs_unknown_quota', title: '未知额度', session_kind: 'conversation',
      parent_session_id: null, status: 'error', error_message: '(2056)', updated_at_ms: Date.now(),
    }],
    execute: async () => { throw new Error('未知额度禁止发送'); },
    activateFn: async () => { throw new Error('未知额度禁止激活'); },
  });
  assert.strictEqual(r.resumedCount, 0);
  assert.strictEqual(r.quotaAvailable, null);
  assert.strictEqual(r.waitingCount, 1);
});

check('autoResume 在锁屏 loginwindow 且 CDP 焦点就绪时可经审计兜底发送', async () => {
  const resume = require(path.join(ROOT, 'src/gateway/resume'));
  const calls = [];
  const r = await resume.autoResume({
    sessionId: 'mvs_locked',
    ignoreIdle: true,
    explicit: true,
    quotaOverride: { scope: 'session', sessionId: 'mvs_locked', isLimited: false },
    queryFn: () => [{
      session_id: 'mvs_locked', title: '锁屏续传', session_kind: 'conversation',
      parent_session_id: null, status: 'error', error_message: '(2056)', updated_at_ms: Date.now(),
    }],
    activateFn: async () => { throw new Error('MiniMax 窗口未取得前台焦点'); },
    guiMod: { activeApp: () => ({ app: 'loginwindow' }) },
    cdpDriver: {
      controlContext: async () => ({ windowFocused: true }),
      switchSession: async (id) => { calls.push(['switch', id]); return { ok: true }; },
      typeMessage: async (msg) => { calls.push(['type', msg]); return { ok: true }; },
      sendMessage: async (msg) => { calls.push(['send', msg]); return { ok: true }; },
    },
    dbMod: {
      maxMessageId: () => 50,
      waitForUserMessage: async () => ({ ok: true, sessionId: 'mvs_locked', messageId: 51 }),
    },
    auditMod: {
      admit: () => 'op_locked_1',
      record: (entry) => { calls.push(['audit', entry.ok]); return true; },
    },
  });
  assert.strictEqual(r.resumedCount, 1);
  assert.strictEqual(r.results[0].ok, true);
  assert.strictEqual(r.results[0].detail.via, 'cdp-locked');
  assert.ok(calls.some((c) => c[0] === 'audit' && c[1] === true));
});

check('checkResult 多轮回执精确按 m.turn_id 关联，不被同会话旧轮次状态污染', () => {
  const { DatabaseSync } = require('node:sqlite');
  const wdb = new DatabaseSync(fixture.dbPath);
  try {
    wdb.exec(`
      CREATE TABLE IF NOT EXISTS local_runtime_turn_ingress (
        turn_id TEXT PRIMARY KEY, session_id TEXT, status TEXT, accepted_sequence INTEGER, completed_at_ms INTEGER
      );
      INSERT OR REPLACE INTO local_runtime_sessions VALUES ('mvs_multi_turn', 'Multi turn', 'started', NULL, 9000, 0);
      INSERT OR REPLACE INTO local_runtime_message_rows (id, session_id, role, created_at_ms, data_json, turn_id)
        VALUES (901, 'mvs_multi_turn', 'user', 8000, '{"msg_content":"first"}', 'turn_aborted_old'),
               (902, 'mvs_multi_turn', 'user', 9000, '{"msg_content":"second"}', 'turn_running_new');
      INSERT OR REPLACE INTO local_runtime_turn_ingress VALUES
        ('turn_aborted_old', 'mvs_multi_turn', 'aborted', 1, 8500),
        ('turn_running_new', 'mvs_multi_turn', 'accepted', 2, NULL);
    `);
  } finally {
    wdb.close();
  }
  const oldTurn = db.checkResult('mvs_multi_turn', 901);
  assert.strictEqual(oldTurn.status, 'aborted');
  assert.strictEqual(oldTurn.aborted, true);
  assert.strictEqual(oldTurn.done, false);

  const activeTurn = db.checkResult('mvs_multi_turn', 902);
  assert.strictEqual(activeTurn.aborted, false, '进行中的新轮次不应串读旧轮次的 aborted 状态');
  assert.strictEqual(activeTurn.status, 'started');
  assert.strictEqual(activeTurn.done, false);
});

run();
