'use strict';

/**
 * build-mcpb.js — 打 MCPB bundle（.mcpb 本质是带 manifest.json 的 zip）。
 * 参考 traecnclaw-mcp-skill 的分发方式：npm tarball + MCPB + glama.json 三条路。
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { OPTIONAL_MCPB_METADATA } = require('./build-npm-package');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function normalizePackResult(rawPack) {
  if (Array.isArray(rawPack)) return rawPack[0] || null;
  if (rawPack && typeof rawPack === 'object') {
    if (Array.isArray(rawPack.files)) return rawPack;
    const entries = Object.values(rawPack).filter((v) => v && typeof v === 'object');
    const withFiles = entries.find((v) => Array.isArray(v.files));
    if (withFiles) return withFiles;
    if (entries.length === 1) {
      return entries[0];
    }
  }
  return null;
}

// The npm packlist defines the installed runtime. Copy via shell cp because
// some hosts block Node's fs.copyFileSync for the Python helper.
function copyServerFiles(serverDir) {
  const rawPack = JSON.parse(sh('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], ROOT));
  const pack = normalizePackResult(rawPack);
  if (!pack || !Array.isArray(pack.files)) {
    throw new TypeError(`Unexpected npm pack --json output: ${JSON.stringify(rawPack).slice(0, 200)}`);
  }
  const groups = new Map();
  const optionalMetadata = OPTIONAL_MCPB_METADATA.filter((rel) => fs.existsSync(path.join(ROOT, rel)));
  const files = new Set([...pack.files.map((file) => file.path), ...optionalMetadata]);
  for (const file of files) {
    const dest = path.join(serverDir, path.dirname(file));
    if (!groups.has(dest)) groups.set(dest, new Set());
    groups.get(dest).add(path.join(ROOT, file));
  }
  const CHUNK_SIZE = 128;
  for (const [dest, sourcesSet] of groups) {
    fs.mkdirSync(dest, { recursive: true });
    const sources = [...sourcesSet];
    for (let i = 0; i < sources.length; i += CHUNK_SIZE) {
      sh('cp', [...sources.slice(i, i + CHUNK_SIZE), dest]);
    }
  }
}

function buildBundle(workDir) {
  const stage = path.join(workDir, 'stage');
  const serverDir = path.join(stage, 'server');
  copyServerFiles(serverDir);

  const pkg = JSON.parse(fs.readFileSync(path.join(serverDir, 'package.json'), 'utf8'));
  const entryPoint = `server/${pkg.bin[pkg.name]}`;
  const manifest = {
    manifest_version: '0.2',
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    author: { name: pkg.author },
    compatibility: { platforms: ['darwin'], runtimes: { node: pkg.engines.node } },
    server: {
      type: 'node',
      entry_point: entryPoint,
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/' + entryPoint],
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
  const bundled = JSON.parse(fs.readFileSync(path.join(verifyDir, 'manifest.json'), 'utf8'));
  assert.equal(bundled.server.type, 'node', 'MCPB server.type must name the runtime');
  assert.equal(bundled.server.entry_point, entryPoint);
  sh(process.execPath, ['-e', 'require(process.argv[1])', path.join(verifyDir, bundled.server.entry_point)], verifyDir);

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
