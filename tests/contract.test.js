'use strict';

/**
 * contract.test.js — 契约一致性测试。不启动 MiniMax、不点任何东西，纯静态检查。
 * 防的是"加了工具但忘了同步文档/清单/测试"这类腐化。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { TOOLS, TOOL_NAMES, CONTRACT_VERSION, SERVER_INFO } = require(path.join(ROOT, 'src/mcp'));

const results = [];
const check = async (label, fn) => {
  try {
    await fn();
    results.push({ label, pass: true });
    console.log(`[OK]   ${label}`);
  } catch (err) {
    results.push({ label, pass: false, err: err.message });
    console.log(`[FAIL] ${label} — ${err.message}`);
  }
};

// 不写死数字：工具数只保证"在合理区间"，具体一致性由 glama.json 那条断言盯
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
  for (const t of TOOLS) {
    assert.ok(typeof t.description === 'string' && t.description.trim().length > 10, t.name);
  }
});

check('每个工具的 inputSchema 都是合法 object schema', () => {
  for (const t of TOOLS) {
    assert.ok(t.inputSchema, `${t.name} 缺 inputSchema`);
    assert.strictEqual(t.inputSchema.type, 'object', t.name);
    assert.ok(t.inputSchema.properties, `${t.name} 缺 properties`);
    assert.strictEqual(t.inputSchema.additionalProperties, false, `${t.name} 应禁止额外字段`);
    // required 里列出的必须真的在 properties 里
    for (const r of t.inputSchema.required || []) {
      assert.ok(t.inputSchema.properties[r], `${t.name} required 里的 ${r} 不在 properties`);
    }
  }
});

check('危险工具默认不动作', () => {
  // agent：send 默认 false（要发必须显式），preview 是可选开关
  const agent = TOOLS.find((t) => t.name === 'minimax_agent');
  assert.strictEqual(agent.inputSchema.properties.send.default, false, 'send 默认必须 false');
  // questionnaire：会替用户做决定，所以 preview 默认 true、force 默认 false
  const qn = TOOLS.find((t) => t.name === 'minimax_questionnaire');
  assert.strictEqual(qn.inputSchema.properties.preview.default, true, 'questionnaire 的 preview 默认必须 true');
  assert.strictEqual(qn.inputSchema.properties.force.default, false, 'force 默认必须 false');
});

check('只读工具没有 send/force 这类动作参数', () => {
  const readOnly = ['minimax_status', 'minimax_session'];
  for (const n of readOnly) {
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

check('契约文档覆盖每个工具', () => {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills/minimax-mcp/references/mcp-tool-contracts.json'), 'utf8'));
  const documented = new Set(c.tools.map((t) => t.name));
  for (const n of TOOL_NAMES) assert.ok(documented.has(n), `契约文档缺 ${n}`);
});

check('契约版本与 SERVER_INFO 一致', () => {
  assert.strictEqual(SERVER_INFO.contractVersion, CONTRACT_VERSION);
  assert.ok(CONTRACT_VERSION >= 1);
});

check('协议版本列表包含 2024-11-05', () => {
  const { PROTOCOL_VERSIONS } = require(path.join(ROOT, 'src/mcp'));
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
  for (const t of TOOLS) {
    assert.ok(t.annotations, `${t.name} 缺 annotations`);
    for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.strictEqual(typeof t.annotations[k], 'boolean', `${t.name}.annotations.${k} 必须是布尔`);
    }
    assert.ok(t.title && t.title.length > 0, `${t.name} 缺 title`);
  }
});

check('风险分级表覆盖全部工具（没登记的一律按最危险处理）', () => {
  const ann = require(path.join(ROOT, 'src/mcp/annotations'));
  const missing = TOOL_NAMES.filter((n) => !ann.LEVEL[n]);
  assert.deepStrictEqual(missing, [], `这些工具没登记风险级别: ${missing.join(', ')}`);
  assert.strictEqual(ann.levelOf('不存在的工具'), 'commit', '未登记必须默认最危险');
});

check('只读工具不许标 destructive', () => {
  const { READONLY } = require(path.join(ROOT, 'src/mcp/handler'));
  for (const t of TOOLS) {
    if (READONLY.has(t.name)) {
      assert.strictEqual(t.annotations.readOnlyHint, true, `${t.name} 在 READONLY 里但没标只读`);
      assert.strictEqual(t.annotations.destructiveHint, false, `${t.name} 只读却标了 destructive`);
    }
  }
});

check('READONLY 集合与 annotations 一致', () => {
  const { READONLY } = require(path.join(ROOT, 'src/mcp/handler'));
  const ann = require(path.join(ROOT, 'src/mcp/annotations'));
  for (const n of TOOL_NAMES) {
    const isRead = ann.levelOf(n) === 'read';
    assert.strictEqual(READONLY.has(n), isRead, `${n}: READONLY=${READONLY.has(n)} 但分级是 ${ann.levelOf(n)}`);
  }
});

check('commit 级工具默认都不动作', () => {
  const ann = require(path.join(ROOT, 'src/mcp/annotations'));
  for (const t of TOOLS) {
    if (ann.levelOf(t.name) !== 'commit') continue;
    const props = t.inputSchema.properties || {};

    // 硬规则：任何情况下 send / force 都不许默认 true
    for (const k of ['send', 'force']) {
      if (props[k] && typeof props[k].default === 'boolean') {
        assert.strictEqual(props[k].default, false, `${t.name}.${k} 默认必须是 false`);
      }
    }

    // 每个 commit 工具都必须写明"凭什么默认不会误动作"（GATES 表里那一条）
    const gate = ann.gateOf(t.name);
    assert.ok(gate && gate.length >= 8, `${t.name} 是 commit 级但没写闸门说明`);
  }
});

check('审计覆盖所有会动东西的工具', () => {
  const ann = require(path.join(ROOT, 'src/mcp/annotations'));
  for (const n of TOOL_NAMES) {
    const level = ann.levelOf(n);
    if (level === 'read') {
      assert.strictEqual(ann.needsAudit(n), false, `${n} 只读不该写审计`);
    } else {
      assert.strictEqual(ann.needsAudit(n), true, `${n} 会动东西但没审计`);
    }
  }
});

check('审计只保留操作元数据', () => {
  const audit = require(path.join(ROOT, 'src/gateway/audit'));
  const out = audit.sanitizeArgs({ message: 'x'.repeat(200), send: true, at: '1,2', nested: { a: 1 }, list: [1, 2] });
  assert.deepStrictEqual(out, { send: true });
});

// 上面的 check 是异步的（handle 现在是 async），等所有断言落地再汇总
setImmediate(() => {
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed === 0 ? 0 : 1);
});
