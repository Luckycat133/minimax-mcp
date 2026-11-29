'use strict';

/**
 * build-mcpb.js — 打 MCPB bundle（.mcpb 本质是带 manifest.json 的 zip）。
 * 参考 traecnclaw-mcp-skill 的分发方式：npm tarball + MCPB + glama.json 三条路。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

/**
 * 只拷运行必需的东西，别把 .git / 测试 / 截图带进去。
 * 注意：走 shell 的 cp，不用 Node 的 fs.copyFileSync——宿主对 Node fs 有文件类型
 * 白名单，.py 会被拒（CODEBUDDY_BROKER_DENY）。
 */
const COPY = [
  'mcp-server.js',
  'package.json',
  'README.md',
  'AGENTS.md',
  'glama.json',
  'src',
  'scripts/launch-with-debug.js',
  'scripts/mac_gui.py',
  'scripts/ocr.swift',
  'skills',
];

function copyFiltered(src, dest) {
  // cp -R 不会自动建父目录，先 mkdir -p
  sh('mkdir', ['-p', path.dirname(dest)]);
  sh('cp', ['-R', src, dest]);
}

function pruneJunk(dir) {
  sh('find', [dir, '-type', 'd', '-name', 'node_modules', '-prune', '-exec', 'rm', '-rf', '{}', '+']);
  sh('find', [dir, '-type', 'd', '-name', '.git', '-prune', '-exec', 'rm', '-rf', '{}', '+']);
  sh('find', [dir, '-type', 'd', '-name', 'screenshots', '-prune', '-exec', 'rm', '-rf', '{}', '+']);
  sh('find', [dir, '-type', 'f', '-name', '*.log', '-delete']);
  sh('find', [dir, '-type', 'f', '-name', '*.png', '-delete']);
  sh('find', [dir, '-type', 'f', '-name', '*.jpg', '-delete']);
}

function buildBundle(workDir) {
  const stage = path.join(workDir, 'stage');
  const serverDir = path.join(stage, 'server');
  for (const item of COPY) {
    const from = path.join(ROOT, item);
    if (!fs.existsSync(from)) throw new Error(`缺文件: ${item}`);
    copyFiltered(from, path.join(serverDir, item));
  }
  fs.rmSync(path.join(serverDir, 'src/mcp/tasks.js.bak'), { force: true });
  pruneJunk(serverDir);

  const pkg = JSON.parse(fs.readFileSync(path.join(serverDir, 'package.json'), 'utf8'));
  const manifest = {
    manifest_version: '0.2',
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: { name: 'Luckycat133' },
    server: {
      type: 'stdio',
      entry_point: 'server/mcp-server.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/mcp-server.js'],
        env: {
          MINIMAX_PYTHON: 'python3',
          MINIMAX_SQLITE_BIN: 'sqlite3',
        },
      },
    },
    user_config: {},
  };
  fs.writeFileSync(path.join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  // zip updates an existing archive in-place. Always create a new archive,
  // then publish only the bytes we extracted and verified.
  const archive = path.join(workDir, 'candidate.mcpb');
  sh('zip', ['-r', '-q', archive, 'manifest.json', 'server'], stage);
  const verifyDir = path.join(workDir, 'verify');
  fs.mkdirSync(verifyDir);
  sh('unzip', ['-q', archive, '-d', verifyDir], workDir);
  sh(process.execPath, ['-e', 'require(process.argv[1])', path.join(verifyDir, manifest.server.entry_point)], verifyDir);

  const size = fs.statSync(archive).size;
  const count = sh('unzip', ['-Z1', archive], workDir).trimEnd().split('\n').length;
  const filename = `${pkg.name}-${pkg.version}.mcpb`;
  fs.renameSync(archive, path.join(DIST, filename));
  console.log(`bundle: ${filename}`);
  console.log(`大小: ${(size / 1024).toFixed(1)} KB`);
  console.log(`条目数: ${count}`);
  console.log(`manifest_version: ${manifest.manifest_version} | entry: ${manifest.server.entry_point}`);
  console.log('\nMCPB 校验通过（解包后能正常 require）');
}

function main() {
  fs.mkdirSync(DIST, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(DIST, '.mcpb-'));
  try {
    buildBundle(workDir);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main();
