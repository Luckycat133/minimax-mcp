'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { connect } = require('../scripts/stdio-client');
const contracts = require('../skills/minimax-mcp/references/mcp-tool-contracts.json');
const examples = require('../skills/minimax-mcp/references/mcp-call-examples.json');
const manifest = require('../glama.json');

async function runSmoke(clientOptions, fixture = null) {
  const client = await connect({ ...clientOptions, timeoutMs: 25000 });
  let passed = 0;
  let cdpOnline = false;
  async function call(name, args, errorPattern = null) {
    const result = await client.call(name, args);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(result.isError, Boolean(errorPattern), payload.error);
    if (errorPattern) assert.match(payload.error, errorPattern);
    return payload;
  }
  function check(label, fn) {
    return Promise.resolve().then(fn).then(() => {
      passed += 1;
      console.log('[OK] ' + label);
    });
  }

  try {
    const catalog = await client.request('tools/list');
    const tools = new Map(catalog.tools.map((tool) => [tool.name, tool]));
    await check('initialize → tools/list 与文档契约一致', () => {
      assert.equal(client.init.protocolVersion, '2025-06-18');
      assert.equal(catalog.tools.length, 5);
      assert.equal(tools.size, manifest.tools);
      assert.deepEqual([...tools.keys()], contracts.tools.map((tool) => tool.name));
      for (const { name, input } of contracts.tools) {
        const tool = tools.get(name);
        assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), Object.keys(input).sort(), name);
      }
      for (const req of examples.examples.flatMap((example) => example.calls)) {
        const tool = tools.get(req.params.name);
        assert.ok(tool, req.params.name);
        for (const key of Object.keys(req.params.arguments)) assert.ok(Object.hasOwn(tool.inputSchema.properties, key), key);
        if (req.params.arguments.action) assert.ok(tool.inputSchema.properties.action.enum.includes(req.params.arguments.action));
      }
    });
    await check('状态、额度和待办摘要可读', async () => {
      const status = await call('minimax_status');
      assert.equal(status.dbFound, true);
      assert.equal(typeof status.app.running, 'boolean');
      assert.equal(typeof status.cdp.online, 'boolean');
      cdpOnline = status.cdp.online;
      if (fixture) {
        assert.equal(status.dbPath, fixture.dbPath);
        assert.equal(status.cdp.online, false);
        assert.equal(status.app.running, false);
      }
      assert.equal(typeof status.attention.pendingQuestions, 'number');
      if (status.cdp.online) assert.equal(typeof status.quota?.isLimited, 'boolean');
      assert.equal((await call('minimax_status', { includeBrief: false })).attention, undefined);
    });
    const list = (await call('minimax_session', { limit: 3 })).sessions;
    const sid = list.find((session) => session.messages > 2)?.sessionId || list[0]?.sessionId;
    assert.ok(sid, '需要一个现有 MiniMax 会话验证历史');
    if (fixture) assert.equal(sid, fixture.sessionId);
    await check('读取历史、翻页、按序号查询', async () => {
      const page = await call('minimax_session', { sessionId: sid, limit: 1 });
      assert.equal(page.sessionId, sid);
      assert.equal(page.returned, 1);
      if (fixture) assert.equal(page.hasMore, true);
      if (page.hasMore) {
        const previous = await call('minimax_session', { sessionId: sid, limit: 1, before: page.oldestId });
        assert.equal(previous.returned, 1);
        assert.ok(previous.oldestId < page.oldestId);
      }
      const last = await call('minimax_session', { sessionId: '1', limit: 1 });
      assert.ok(last.messages.length);
      const legacy = await call('minimax_read_session', { session: sid, limit: 1 });
      assert.equal(legacy.sessionId, sid);
      await call('minimax_session', { sessionId: sid, session: 'another-session', limit: 1 }, /sessionId.*session.*冲突/);
    });
    await check('统一列表支持采样，旧 tail 仍兼容', async () => {
      const current = await call('minimax_session', { limit: 2, perSession: 1 });
      const legacy = await call('minimax_session', { action: 'tail', count: 2, perSession: 1 });
      const alias = await call('minimax_tail_sessions', { count: 2, perSession: 1 });
      for (const { sessions } of [current, legacy, alias]) {
        assert.ok(sessions.length > 0 && sessions.length <= 2);
        assert.ok(sessions.every((session) => session.latest.length === 1));
      }
      await call('minimax_session', { limit: 21, perSession: 1 }, /20/);
    });
    await check('搜索标题和正文，错误给出修正方式', async () => {
      const { hits } = await call('minimax_session', { query: 'MiniMax', limit: 4 });
      assert.ok(Array.isArray(hits) && hits.length <= 4);
      if (fixture) assert.ok(hits.some((hit) => hit.sessionId === fixture.sessionId));
      assert.ok(hits.every((hit) => hit.sessionId && ['session', 'message'].includes(hit.kind)));
      await call('minimax_session', { action: 'search', query: '  ' }, /搜索关键词/);
      await call('minimax_session', { sessionId: '%', limit: 1 }, /完整 sessionId/);
      await call('minimax_session', { limit: '5' }, /integer/);
      await call('minimax_session', { action: null }, /action/);
      await call('minimax_session', JSON.parse('{"__proto__":{"limit":1}}'), /不是这个工具支持/);
    });
    await check('查询指定轮次，拒绝未知会话', async () => {
      const result = await call('minimax_agent', { sessionId: sid });
      assert.equal(result.sessionId, sid);
      assert.equal(typeof result.done, 'boolean');
      await call('minimax_agent', { action: 'result', sessionId: 'mvs_missing_mcp_smoke' }, /找不到会话/);
    });
    await check('发送预览检查目标且保持当前会话', async () => {
      const snapshot = await call('minimax_agent', { message: 'MCP smoke preview', preview: true });
      const preview = await call('minimax_agent', { sessionId: sid, message: 'MCP smoke preview', send: true, preview: true });
      const newTask = await call('minimax_agent', { message: 'MCP smoke preview', newSession: true, preview: true });
      assert.equal(preview.preview, true);
      assert.equal(preview.wouldSend, true);
      assert.equal(preview.targetSessionId, sid);
      assert.equal(typeof preview.guard.wouldBlock, 'boolean');
      assert.equal(newTask.newSession, true);
      const after = await call('minimax_agent', { message: 'MCP smoke preview', preview: true });
      assert.equal(after.activeSessionId, snapshot.activeSessionId);
      assert.equal(after.newTaskOpen, snapshot.newTaskOpen);
      if (cdpOnline) {
        assert.equal(snapshot.via, 'cdp');
        assert.equal(typeof snapshot.windowFocused, 'boolean');
        assert.equal(typeof snapshot.composerReady, 'boolean');
        assert.equal(typeof snapshot.newTaskOpen, 'boolean');
      }
      await call('minimax_agent', { sessionId: sid, message: 'MCP smoke preview', newSession: true, preview: true }, /互斥/);
      await call('minimax_agent', { action: 'stop', sessionId: 'mvs_missing_mcp_smoke', preview: true }, /preview|找不到会话/);
      await call('minimax_send_message', { message: 'MCP smoke preview', at: 'bad', preview: true }, /坐标/);
    });
    await check('读取 Bot 名册与历史，缺少写入目标时返回错误', async () => {
      const roster = await call('minimax_bot');
      assert.ok(Array.isArray(roster.groups) && Array.isArray(roster.bots));
      const bot = roster.bots[0] || roster.groups[0];
      assert.ok(bot, '需要一个 Bot 或群聊验证历史');
      const history = await call('minimax_bot', { target: bot.name, limit: 2 });
      assert.equal(history.target.chatId, bot.chatId);
      assert.ok(Array.isArray(history.messages));
      assert.ok(['live', 'disk'].includes(history.source));
      if (fixture) {
        assert.equal(history.source, 'disk');
        assert.equal(history.messages[0]?.id, 'msg_fixture');
      }
      console.log('  Bot 历史数据源 ' + history.source + '，返回 ' + history.messages.length + ' 条');
      await call('minimax_bot', { text: 'MCP smoke guard' }, /target/);
      await call('minimax_bot', { target: 'bot:../../wrong' }, /无效的 Bot chatId/);
      await call('minimax_bot', {
        action: 'answer', target: bot.chatId, messageId: 'msg_missing',
        answers: [{ stepId: 'step', selectedOptionIds: 'invalid' }],
      }, /selectedOptionIds/);
    });
    await check('读取问卷待办与预览', async () => {
      const { pending } = await call('minimax_questionnaire');
      assert.ok(Array.isArray(pending));
      if (fixture) assert.ok(pending.some((item) => item.requestId === fixture.questionId));
      if (pending[0]) {
        const preview = await call('minimax_questionnaire', { requestId: pending[0].requestId });
        assert.equal(preview.preview, true);
        assert.ok(preview.suggestion);
      } else {
        console.log('  当前没有待答问卷，隔离用例覆盖拟答与提交');
      }
      await call('minimax_questionnaire', { requestId: 'ask_missing_mcp_smoke' }, /找不到提问/);
    });
    await check('未知工具返回 JSON-RPC 错误', async () => {
      await assert.rejects(client.call('minimax_auto_resume'), { code: -32602 });
    });
    console.log(passed + (fixture ? ' 组隔离 stdio MCP 检查通过' : ' 组真机 MCP 检查通过'));
  } finally {
    client.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--live') {
    await runSmoke({ clientName: 'minimax-live-smoke' });
    return;
  }
  assert.equal(args.length, 0, 'Usage: node tests/smoke.test.js [--live]');
  const { createRuntimeFixture } = require('./helpers/runtime-db');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'minimax-smoke-'));
  // CDP reports no renderer, and Bot Studio falls back to its on-disk history.
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url]);
    const discovery = req.method === 'GET' && req.url === '/json/list';
    res.writeHead(discovery ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(discovery ? '[]' : '{}');
  });
  try {
    const fixture = createRuntimeFixture(folder);
    const botDir = path.join(folder, '.minimax/v2/plugin-data/liveboards/minimax-bot');
    fs.mkdirSync(path.join(botDir, 'messages'), { recursive: true });
    fs.writeFileSync(path.join(botDir, 'state.json'), JSON.stringify({
      bots: [{ id: 'demo', name: 'Fixture Bot' }], groups: [],
    }));
    fs.writeFileSync(path.join(botDir, 'messages/bot_demo.json'), JSON.stringify([
      { id: 'msg_fixture', chatId: 'bot:demo', role: 'bot', text: 'Synthetic history' },
    ]));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await runSmoke({
      clientName: 'minimax-offline-smoke',
      nodeArgs: ['--require', __filename],
      env: {
        PATH: process.env.PATH,
        HOME: folder,
        MINIMAX_MCP_HOME: folder,
        MINIMAX_DB_PATH: fixture.dbPath,
        MINIMAX_CDP_PORT: String(port),
        MINIMAX_BOT_GATEWAY: `http://127.0.0.1:${port}`,
        MINIMAX_PYTHON: '/usr/bin/true',
        MINIMAX_SMOKE_FIXTURE: '1',
      },
    }, fixture);
    assert.ok(requests.some(([, url]) => url === '/json/list'));
    assert.ok(requests.some(([, url]) => url === '/api/chats/bot:demo/messages?limit=2'));
    assert.ok(requests.every(([method]) => method === 'GET'));
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else if (process.env.MINIMAX_SMOKE_FIXTURE === '1') {
  // In the fixture child, disable discovery on the real app's fallback ports.
  require('../src/gateway/cdp').cdp.ports = [];
}
