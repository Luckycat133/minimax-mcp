'use strict';
/**
 * edge.test.js — 边界与回归测试。
 *
 * 这里的每一条都对应一个真实踩到的坑。写在这里的目的是：
 * 下次有人"顺手简化"掉这些防御时，测试会立刻红。
 */

const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// 把数据目录指到临时目录：watch/audit/tasks 会写文件，不隔离就会污染真实状态
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-mcp-test-'));
process.env.MINIMAX_MCP_HOME = TMP_HOME;

const ROOT = path.join(__dirname, '..');
const db = require(path.join(ROOT, 'src/gateway/db'));
const qn = require(path.join(ROOT, 'src/mcp/questionnaire'));

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (err) {
    results.push({ name, pass: false, detail: err.message });
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (err) {
    results.push({ name, pass: false, detail: err.message });
  }
}

/** 从工具返回里取 JSON。 */
function payload(res) {
  return JSON.parse(res.content[0].text);
}

(async () => {
// ---------- SQL 占位符扫描 ----------

  await check('SQL 字面量里的 ? 不会被当成占位符', async () => {
  // 老实现是 sql.replace(/\?/g)，会把 '?' 这个字面量也替换掉，参数直接错位
  const rows = db.query("select '?' as a, ? as b, 'x?y' as c", ['hello']);
  assert.strictEqual(rows[0].a, '?');
  assert.strictEqual(rows[0].b, 'hello');
  assert.strictEqual(rows[0].c, 'x?y');
});

  await check('占位符数量与参数不一致会报错', async () => {
  assert.throws(() => db.query('select ? as a, ? as b', ['only-one']), /占位符/);
  assert.throws(() => db.query('select 1', ['extra']), /占位符/);
});

  await check('字符串参数里的单引号被正确转义', async () => {
  const rows = db.query('select ? as v', ["O'Brien"]);
  assert.strictEqual(rows[0].v, "O'Brien");
});

  await check('注入式参数不会改变语义', async () => {
  const rows = db.query('select ? as v', ["' OR 1=1 --"]);
  assert.strictEqual(rows[0].v, "' OR 1=1 --");
});

// ---------- 结果判定 ----------

  await check('checkResult 对不存在的会话不崩', async () => {
  const r = db.checkResult('mvs_does_not_exist', 0);
  assert.strictEqual(r.done, false);
  assert.strictEqual(r.status, null);
});

  await check('checkResult 结构完整', async () => {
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

// ---------- 显式会话解析 ----------

  await check('get_result 对不存在的 sessionId 报错，不静默换成别的会话', async () => {
  const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
  const res = await callTool('minimax_get_result', { sessionId: 'mvs_nope', timeoutSeconds: 1 });
  assert.strictEqual(res.isError, true, '必须报错');
  assert.ok(/找不到会话/.test(payload(res).error), payload(res).error);
});

// ---------- 坐标校验 ----------

  await check('at 格式不对要报错，不能变成 NaN 点出去', async () => {
  const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
  for (const bad of ['abc', '12,abc', '1,2,3', '', ' -1,5']) {
    const res = await callTool('minimax_send_message', { message: 'x', at: bad, preview: true });
    assert.strictEqual(res.isError, true, `"${bad}" 应该被拒绝`);
  }
});

  await check('合法 at 能通过校验', async () => {
  const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
  const res = await callTool('minimax_send_message', { message: 'x', at: ' 640 , 880 ', preview: true });
  // preview 是只读的，不该因为坐标合法就真发
  assert.strictEqual(res.isError, false, payload(res).error);
  const p = payload(res);
  if (p.preview) assert.strictEqual(p.inputAt.x, 640);
});

// ---------- 问卷规范化 ----------

  await check('selections 传成字符串不崩，报可读错误', async () => {
  const detail = {
    requestId: 'ask_x', steps: [{ stepId: 's1', options: [{ optionId: 'o1' }], selectionMode: 'single' }],
  };
  const r = qn.normalizeSelections(detail, 'o1');
  assert.ok(Array.isArray(r.errors) && r.errors.length > 0);
});

  await check('selections 传 null 走必答校验', async () => {
  const detail = {
    requestId: 'ask_x', steps: [{ stepId: 's1', options: [{ optionId: 'o1' }], selectionMode: 'single' }],
  };
  const r = qn.normalizeSelections(detail, null);
  assert.ok(r.errors.some((e) => /缺少必答步骤/.test(e)), r.errors.join('|'));
});

  await check('steps 为空的问卷不会崩', async () => {
  const r = qn.normalizeSelections({ requestId: 'ask_x', steps: [] }, []);
  assert.deepStrictEqual(r.errors, []);
  assert.deepStrictEqual(r.answers, []);
});

// ---------- 通知必须立刻写出去 ----------

  await check('emit 立刻写 stdout，不等下一次客户端消息', async () => {
  const { emit } = require(path.join(ROOT, 'src/mcp/stdio-server'));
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

// ---------- 参数校验层 ----------

  await check('未知参数被拒绝', async () => {
  const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
  const res = await callTool('minimax_status', { 乱传的: 1 });
  assert.strictEqual(res.isError, true);
  assert.ok(/不是这个工具支持的参数/.test(payload(res).error));
});

  await check('类型错误被拒绝且提示类型', async () => {
  const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
  const res = await callTool('minimax_screenshot', { x: 'abc', y: 1 });
  assert.strictEqual(res.isError, true);
  assert.ok(/类型应为 number/.test(payload(res).error));
});

  await check('超出范围的数字被拒绝', async () => {
  const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
  const res = await callTool('minimax_search', { query: 'x', limit: 99999 });
  assert.strictEqual(res.isError, true);
  assert.ok(/不能大于/.test(payload(res).error));
});

  await checkAsync('watch 拒绝非法 policy.mode', async () => {
    const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
    const res = await callTool('minimax_watch', { policy: { mode: '乱来' } });
    assert.strictEqual(res.isError, true);
    assert.ok(/只能是/.test(payload(res).error));
  });

  await checkAsync('read_session 能往前翻页，且页码单调变小', async () => {
    const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
    const candidate = db.listSessions(10).find((s) => s.messages >= 5);
    const sid = candidate ? candidate.sessionId : db.listSessions(1)[0]?.sessionId;
    const first = payload(await callTool('minimax_read_session', { session: sid, limit: 3 }));
    if (!first.messages || first.messages.length < 2) return; // 会话太短就跳过
    const anchor = first.oldestId;
    const second = payload(await callTool('minimax_read_session', { session: sid, limit: 3, before: anchor }));
    assert.ok(second.messages.length > 0, '翻页不该空');
    for (const m of second.messages) {
      assert.ok(m.id < anchor, `翻页后不该出现 >= ${anchor} 的消息（拿到 ${m.id}）`);
    }
  });

  await checkAsync('events 的 since 非法时明确报错，不静默返回全部', async () => {
    const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
    const res = await callTool('minimax_events', { since: '不是时间' });
    assert.strictEqual(res.isError, true);
    assert.ok(/不是合法时间/.test(payload(res).error));
  });

  await checkAsync('watch 策略可持久化，且不会冲掉没改的字段', async () => {
    const watch = require(path.join(ROOT, 'src/gateway/watch'));
    const before = watch.loadPolicy();
    try {
      watch.savePolicy({ minIdleSeconds: 45 });
      const mid = watch.loadPolicy();
      assert.strictEqual(mid.minIdleSeconds, 45);
      assert.ok(mid.autoNudge === undefined || typeof mid.autoNudge === 'object');

      // 只改 autoNudge 的一个子字段，别的子字段要保留
      watch.savePolicy({ autoNudge: { cooldownMinutes: 30 }, autoResume: { cooldownMinutes: 10 } });
      const eff = watch.effectivePolicy();
      assert.strictEqual(eff.autoNudge.cooldownMinutes, 30);
      assert.ok(eff.autoNudge.message, '没改的子字段必须保留默认值');
      assert.strictEqual(eff.autoResume.cooldownMinutes, 10);
      assert.ok(eff.autoResume.message, 'autoResume 默认文案必须保留');
      assert.strictEqual(eff.minIdleSeconds, 45, '上次写的值要保留');
    } finally {
      // 还原
      const fs = require('node:fs');
      if (Object.keys(before).length === 0) {
        try { fs.rmSync(watch.POLICY_FILE); } catch { /* 忽略 */ }
      } else {
        fs.writeFileSync(watch.POLICY_FILE, JSON.stringify(before, null, 2));
      }
    }
  });

  await checkAsync('搜索能按会话标题命中，且和正文命中区分开', async () => {
    const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
    const title = db.recentlyTouchedSessions(5).map((x) => x.title).find((t) => t && t.length >= 2);
    if (!title) return;
    const hits = payload(await callTool('minimax_search', { query: title.slice(0, 4), limit: 10 })).hits;
    assert.ok(hits.some((h) => h.kind === 'session'), '应该至少有一条 kind=session 的命中');
    assert.ok(hits.every((h) => h.kind === 'session' || h.kind === 'message'), 'kind 只能是 session/message');
  });

  await checkAsync('搜索空关键词报错，不返回最近若干条冒充结果', async () => {
    const { callTool } = require(path.join(ROOT, 'src/mcp/handler'));
    const res = await callTool('minimax_search', { query: '   ' });
    assert.strictEqual(res.isError, true);
    assert.ok(/不能为空/.test(payload(res).error));
  });

  await checkAsync('卡住的会话会走自动催促，并保留发送活跃守卫', async () => {
    const watch = require(path.join(ROOT, 'src/gateway/watch'));
    const sid = db.listSessions(1)[0]?.sessionId;
    assert.ok(sid, '需要一个真实会话 id');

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

    // 先 dryRun：只出计划，不执行
    const planned = await watch.tick({ policy, dryRun: true, briefFn: fakeBrief });
    const plan = planned.actions.find((a) => a.tool === 'minimax_send_message');
    assert.ok(plan, '应该有自动催促的计划');
    assert.strictEqual(plan.planned, true, 'dryRun 下必须标 planned');

    // 再真跑：注入假执行器，验证调用形状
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

  await checkAsync('非 act 模式绝不自动催促', async () => {
    const watch = require(path.join(ROOT, 'src/gateway/watch'));
    const sid = db.listSessions(1)[0]?.sessionId;
    const calls = [];
    await watch.tick({
      policy: { mode: 'observe', allowSessions: [sid] },
      briefFn: () => ({
        headline: '', counts: {}, scannedSessions: 1, quietSessions: 0, taskFailures: [],
        items: [{ kind: 'stalled', sessionId: sid, title: 'x', age: '99 分钟前', why: '', next: '' }],
      }),
      execute: (tool, args) => { calls.push(tool); return { content: [{ type: 'text', text: '{}' }] }; },
    });
    assert.strictEqual(calls.length, 0, 'observe 模式不该执行任何动作');
  });

  await checkAsync('watch 额度恢复后自动触发断点续传并记录事件', async () => {
    const watch = require(path.join(ROOT, 'src/gateway/watch'));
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

  await checkAsync('async-watcher 遇到 2056 限流不早退，跨重置兜底续传直至 idle 完成才唤醒', async () => {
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
      checkResult: (_sid, afterId) => (
        step >= 4
          ? { status: 'idle', done: true, best: { id: 105, text: '最终完成了全部输出' } }
          : { status: statuses[Math.min(step, statuses.length - 1)].status, done: false, best: null }
      ),
      readSession: () => ({ messages: [{ id: 105, role: 'assistant', content: '最终完成了全部输出' }] }),
    };
    const fakeCdp = {
      isAvailable: async () => true,
      getQuotaStatus: async () => ({ scope: 'session', sessionId: 'mvs_test_2056', isLimited: step < 2 }), // 已验证目标会话额度，第 2 步后恢复
    };
    const ev = await watchTask(
      { sessionId: 'mvs_test_2056', afterMessageId: 90, pollMs: 1, quotaPollMs: 1, nativeGraceSeconds: 0, autoResume: true },
      {
        db: fakeDb,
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

  await checkAsync('async-watcher 检测到客户端退出后不死等，返回 APP_OFFLINE', async () => {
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

  await checkAsync('autoResume 额度未知时不发送续传消息', async () => {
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

  await checkAsync('autoResume 在锁屏 loginwindow 且 CDP 焦点就绪时可经审计兜底发送', async () => {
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

  const failed = results.filter((r) => !r.pass);
  for (const r of results) {
    console.log(`${r.pass ? '[OK]  ' : '[FAIL]'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch { /* 忽略 */ }
  process.exit(failed.length ? 1 : 0);
})();
