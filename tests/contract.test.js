'use strict';

/**
 * contract.test.js — 契约一致性测试。不启动 MiniMax、不点任何东西，纯静态检查。
 * 防的是"加了工具但忘了同步文档/清单/白名单/测试"这类腐化。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createSuite } = require('./helpers/check-runner');

const ROOT = path.join(__dirname, '..');
const { TOOLS, TOOL_NAMES, CONTRACT_VERSION, SERVER_INFO, PROTOCOL_VERSIONS, READONLY } = require(path.join(ROOT, 'src/mcp'));
const { validateArgs } = require('../src/mcp/validate');
const { ALL_TOOLS } = require(path.join(ROOT, 'src/mcp/tools'));
const { LEGACY_TOOLS, isKnownTool } = require(path.join(ROOT, 'src/mcp/handler'));
const ann = require(path.join(ROOT, 'src/mcp/annotations'));
const audit = require(path.join(ROOT, 'src/gateway/audit'));

const { check, run } = createSuite();

check('工具数在合理区间', () => {
  assert.ok(TOOLS.length >= 4, `工具数太少: ${TOOLS.length}`);
  assert.ok(TOOLS.length <= 25, `工具数异常膨胀: ${TOOLS.length}`);
});

check('工具名无重复', () => {
  assert.strictEqual(new Set(TOOL_NAMES).size, TOOL_NAMES.length);
});

check('工具名都以 minimax_ 开头', () => {
  for (const n of TOOL_NAMES) assert.ok(n.startsWith('minimax_'), n);
});

check('每个工具都有非空 description', () => {
  for (const t of ALL_TOOLS) {
    assert.ok(typeof t.description === 'string' && t.description.trim().length > 10, t.name);
  }
});

check('每个工具的 inputSchema 都是合法 object schema', () => {
  for (const t of ALL_TOOLS) {
    assert.ok(t.inputSchema, `${t.name} 缺 inputSchema`);
    assert.strictEqual(t.inputSchema.type, 'object', t.name);
    assert.ok(t.inputSchema.properties, `${t.name} 缺 properties`);
    assert.strictEqual(t.inputSchema.additionalProperties, false, `${t.name} 应禁止额外字段`);
    for (const r of t.inputSchema.required || []) {
      assert.ok(t.inputSchema.properties[r], `${t.name} required 里的 ${r} 不在 properties`);
    }
  }
});

check('Bot 消息与嵌套卡片文本按 Unicode 码点执行 schema 长度限制', () => {
  const bot = TOOLS.find(t => t.name === 'minimax_bot');
  const text = '𠀀'.repeat(49999) + '。';
  assert.deepStrictEqual(validateArgs(bot, { text }).errors, []);
  assert.deepStrictEqual(validateArgs(bot, { text: text + '🙂' }).errors,
    ['text 长度不能大于 50000（当前 50001）']);
  const answer = otherText => ({ answers: [{ stepId: 'a', selectedOptionIds: [], otherText }] });
  // 组合音标计为独立码点，不按屏幕上看到的字形计数。
  const other = '🙂'.repeat(4094) + 'e\u0301';
  assert.deepStrictEqual(validateArgs(bot, answer(other)).errors, []);
  assert.deepStrictEqual(validateArgs(bot, answer(other + 'x')).errors,
    ['answers[0].otherText 长度不能大于 4096（当前 4097）']);
  const pair = { inputSchema: { properties: { value: { type: 'string', minLength: 2 } } } };
  assert.deepStrictEqual(validateArgs(pair, { value: '🙂' }).errors,
    ['value 长度不能小于 2（当前 1）']);
  assert.deepStrictEqual(validateArgs(pair, { value: '🙂a' }).errors, []);
});

check('危险工具默认不动作', () => {
  const agent = TOOLS.find((t) => t.name === 'minimax_agent');
  assert.strictEqual(agent.inputSchema.properties.send.default, false, 'send 默认必须 false');
  const qn = TOOLS.find((t) => t.name === 'minimax_questionnaire');
  assert.strictEqual(qn.inputSchema.properties.preview.default, true, 'questionnaire 的 preview 默认必须 true');
  assert.strictEqual(qn.inputSchema.properties.force.default, false, 'force 默认必须 false');
});

check('只读工具没有 send/force 这类动作参数', () => {
  for (const n of ['minimax_status', 'minimax_session']) {
    const t = TOOLS.find((x) => x.name === n);
    assert.ok(t, `缺工具 ${n}`);
    assert.ok(!t.inputSchema.properties.send, `${n} 不该有 send`);
    assert.ok(!t.inputSchema.properties.force, `${n} 不该有 force`);
  }
});

check('glama.json 的工具数与实际一致', () => {
  const g = JSON.parse(fs.readFileSync(path.join(ROOT, 'glama.json'), 'utf8'));
  assert.strictEqual(g.tools, TOOLS.length, `glama.json 写的 ${g.tools}，实际 ${TOOLS.length}`);
});

check('契约文档覆盖每个工具且服务端版本一致', () => {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills/minimax-mcp/references/mcp-tool-contracts.json'), 'utf8'));
  assert.strictEqual(c.contractVersion, CONTRACT_VERSION);
  assert.strictEqual(c.server.name, SERVER_INFO.name);
  assert.strictEqual(c.server.version, SERVER_INFO.version);
  const documented = new Set(c.tools.map((t) => t.name));
  for (const n of TOOL_NAMES) assert.ok(documented.has(n), `契约文档缺 ${n}`);
});

check('契约版本与 SERVER_INFO 一致', () => {
  assert.strictEqual(SERVER_INFO.contractVersion, CONTRACT_VERSION);
  assert.ok(CONTRACT_VERSION >= 1);
});

check('协议版本列表包含 2024-11-05', () => {
  assert.ok(PROTOCOL_VERSIONS.includes('2024-11-05'));
});

check('服务端版本与 npm 包版本一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(SERVER_INFO.version, pkg.version);
});

check('SKILL.md 提到每个工具名', () => {
  const skill = fs.readFileSync(path.join(ROOT, 'skills/minimax-mcp/SKILL.md'), 'utf8');
  const missing = TOOL_NAMES.filter((n) => !skill.includes(n));
  assert.deepStrictEqual(missing, [], `SKILL.md 没提到: ${missing.join(', ')}`);
});

check('每个工具都带 MCP annotations', () => {
  for (const t of ALL_TOOLS) {
    assert.ok(t.annotations, `${t.name} 缺 annotations`);
    for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.strictEqual(typeof t.annotations[k], 'boolean', `${t.name}.annotations.${k} 必须是布尔`);
    }
    assert.ok(t.title && t.title.length > 0, `${t.name} 缺 title`);
  }
});

check('全部 27 个可调用 MCP 工具（5 公开 + 5 内部 + 17 兼容别名）完整对齐分级与闸门', () => {
  const allNames = [...ALL_TOOLS.map((t) => t.name), ...Object.keys(LEGACY_TOOLS)];
  assert.strictEqual(allNames.length, 27, `预期 27 个可调用工具，实际 ${allNames.length}`);
  assert.strictEqual(new Set(allNames).size, 27, '可调用工具名存在重复');
  for (const n of allNames) {
    assert.ok(ann.LEVEL[n], `${n} 未登记风险级别`);
    assert.ok(isKnownTool(n), `${n} 未被 handler.isKnownTool 识别`);
    if (ann.levelOf(n) === 'commit') {
      assert.ok(ann.gateOf(n).length >= 8, `${n} 是 commit 级但缺少 GATES 说明`);
    }
  }
  assert.deepStrictEqual(new Set(Object.keys(ann.LEVEL)), new Set(allNames));
  assert.strictEqual(ann.levelOf('不存在的工具'), 'commit', '未登记必须默认最危险');
});

check('只读工具不许标 destructive 且 READONLY 集合与 annotations 一致', () => {
  for (const t of ALL_TOOLS) {
    const isRead = ann.levelOf(t.name) === 'read';
    assert.strictEqual(READONLY.has(t.name), isRead, `${t.name} READONLY 与 annotations 不一致`);
    if (isRead) {
      assert.strictEqual(t.annotations.readOnlyHint, true, `${t.name} 在 READONLY 里但没标只读`);
      assert.strictEqual(t.annotations.destructiveHint, false, `${t.name} 只读却标了 destructive`);
    }
  }
});

check('commit 级工具默认都不动作', () => {
  for (const t of ALL_TOOLS) {
    if (ann.levelOf(t.name) !== 'commit') continue;
    const props = t.inputSchema.properties || {};
    for (const k of ['send', 'force', 'dryRun']) {
      if (props[k] && typeof props[k].default === 'boolean') {
        assert.strictEqual(props[k].default, false, `${t.name}.${k} 默认必须是 false`);
      }
    }
  }
});

check('审计覆盖所有会动东西的工具且只保留操作元数据', () => {
  for (const n of Object.keys(ann.LEVEL)) {
    assert.strictEqual(ann.needsAudit(n), ann.levelOf(n) !== 'read', `${n} 审计判定不一致`);
  }
  const out = audit.sanitizeArgs({ message: 'x'.repeat(200), send: true, at: '1,2', nested: { a: 1 }, list: [1, 2] });
  assert.deepStrictEqual(out, { send: true });
});

check('package.json 发布白名单覆盖全部运行时依赖脚本且 CLI 入口具备可执行权限位', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = new Set(pkg.files || []);
  for (const requiredFile of [
    'mcp-server.js',
    'src/**/*.js',
    'scripts/call.js',
    'scripts/cdp-shot.js',
    'scripts/stdio-client.js',
    'scripts/doctor.js',
    'scripts/launch-with-debug.js',
    'scripts/mac_gui.py',
    'scripts/ocr.swift',
    'scripts/watch-tick.js',
    'scripts/install-watch-agent.js',
    'skills/**/*',
    'README.md',
  ]) {
    assert.ok(files.has(requiredFile), `package.json files 缺少 ${requiredFile}`);
  }
  const entry = path.join(ROOT, pkg.bin[pkg.name]);
  const mode = fs.statSync(entry).mode & 0o777;
  assert.strictEqual(mode, 0o755, `${pkg.bin[pkg.name]} 权限位应为 0755，实际为 0${mode.toString(8)}`);
});

run();
