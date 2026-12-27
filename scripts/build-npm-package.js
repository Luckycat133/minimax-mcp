'use strict';

/**
 * build-npm-package.js — 打 npm tarball 并校验内容。
 * 不发布，只本地打包 + 断言关键文件都在包里。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const MUST_CONTAIN = [
  'package/package.json',
  'package/mcp-server.js',
  'package/src/mcp/index.js',
  'package/src/gateway/db.js',
  'package/src/gateway/db-core.js',
  'package/src/gateway/db-queries.js',
  'package/src/gateway/db-turns.js',
  'package/src/gateway/gui.js',
  'package/src/gateway/ocr.js',
  'package/src/gateway/miniapp-remote-proxy.js',
  'package/src/gateway/miniapp-ws-proxy.js',
  'package/scripts/mac_gui.py',
  'package/scripts/mac_gui_ffi.py',
  'package/scripts/mac_gui_actions.py',
  'package/scripts/auto-checkin.js',
  'package/scripts/install-checkin-agent.js',
  'package/src/gateway/cdp.js',
  'package/src/gateway/quota.js',
  'package/scripts/ocr.swift',
  'package/scripts/cdp-shot.js',
  'package/scripts/launch-with-debug.js',
  'package/scripts/watch-tick.js',
  'package/scripts/install-watch-agent.js',
  'package/scripts/call.js',
  'package/scripts/stdio-client.js',
  'package/scripts/doctor.js',
  'package/skills/minimax-mcp/SKILL.md',
  'package/README.md',
];

const MUST_NOT_CONTAIN = [
  'package/.git',
  'package/node_modules',
  'package/screenshots',
  'package/dist',
];

const OPTIONAL_MCPB_METADATA = ['AGENTS.md', 'glama.json'];

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function buildTarball(workDir) {
  const packOut = sh('npm', ['pack', '--pack-destination', workDir, '--silent'], ROOT);
  const tarball = packOut.trim().split('\n').pop().trim();
  if (!tarball || !tarball.endsWith('.tgz')) {
    console.error(`npm pack 产出异常文件名：${tarball}`);
    throw new Error('npm package verification failed');
  }
  const tarballPath = path.join(workDir, tarball);
  if (!fs.existsSync(tarballPath)) {
    console.error(`npm pack 没产出 tarball：${tarball}`);
    throw new Error('npm package verification failed');
  }

  const listing = sh('tar', ['-tzf', tarballPath], ROOT);
  const entries = listing.split('\n').map((s) => s.trim()).filter(Boolean);
  const set = new Set(entries);

  const problems = [];
  for (const f of MUST_CONTAIN) {
    if (!set.has(f)) problems.push(`包里缺 ${f}`);
  }
  for (const f of MUST_NOT_CONTAIN) {
    if (entries.some((e) => e === f || e.startsWith(`${f}/`))) problems.push(`包里不该有 ${f}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const declared = new Set((pkg.files || []).map((f) => f.split('/')[0]));
  for (const need of ['mcp-server.js', 'src', 'scripts', 'skills', 'README.md']) {
    if (!declared.has(need)) problems.push(`package.json files 没覆盖 ${need}`);
  }
  const entryMode = fs.statSync(path.join(ROOT, pkg.bin[pkg.name])).mode & 0o777;
  if ((entryMode & 0o111) === 0) {
    problems.push(`CLI 入口 ${pkg.bin[pkg.name]} 缺少可执行权限位 (${entryMode.toString(8)})`);
  }

  const size = fs.statSync(tarballPath).size;
  console.log(`tarball: ${tarball}`);
  console.log(`大小: ${(size / 1024).toFixed(1)} KB`);
  console.log(`条目数: ${entries.length}`);
  if (problems.length) {
    console.error('\n有问题:');
    for (const p of problems) console.error(`  - ${p}`);
    throw new Error('npm package verification failed');
  }
  fs.renameSync(tarballPath, path.join(DIST, tarball));
  console.log('\nnpm 包校验通过');
}

if (require.main === module) {
  fs.mkdirSync(DIST, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(DIST, '.npm-pack-'));
  try {
    buildTarball(workDir);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = { OPTIONAL_MCPB_METADATA, buildTarball };
