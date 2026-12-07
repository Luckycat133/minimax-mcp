#!/usr/bin/env node
'use strict';

// Prepare an independent launchd runtime. Loading is a separate, explicit action;
// never boot out a currently loaded job or clear a user's disabled flag.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const LABEL = 'com.minimax.daily-checkin';
const SOURCE_FILES = ['scripts/auto-checkin.js', 'src/gateway/cdp.js', 'src/gateway/cdp-transport.js', 'src/gateway/cdp-scripts.js', 'src/gateway/quota.js'];
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const xml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

function atomicWrite(file, data) {
  const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try { fs.writeFileSync(temp, data, { mode: 0o600 }); fs.renameSync(temp, file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

function pickNode(home) {
  for (const file of [path.join(home, '.local/bin/node'), '/opt/homebrew/bin/node', '/usr/local/bin/node', process.execPath]) {
    try {
      const version = execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
      if (Number(version.replace(/^v/, '').split('.')[0]) >= 22) return file;
    } catch (_) { /* Try another installed Node binary. */ }
  }
  throw new Error('Node.js 22+ is required');
}

function planCheckin({ home = os.homedir(), sourceRoot = path.join(__dirname, '..'), nodePath } = {}) {
  sourceRoot = fs.realpathSync(sourceRoot);
  const version = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8')).version;
  const files = SOURCE_FILES.map((relativePath) => ({
    path: relativePath, data: fs.readFileSync(path.join(sourceRoot, relativePath)),
  }));
  files.push({ path: 'package.json', data: Buffer.from(JSON.stringify({ name: 'minimax-checkin-runtime', private: true, version, type: 'commonjs' }, null, 2) + '\n') });
  const hashes = files.map(({ path: file, data }) => ({ path: file, sha256: sha256(data), bytes: data.length }));
  const bundleHash = sha256(JSON.stringify(hashes));
  const runtimeDir = path.join(home, '.local/share/minimax-mcp/checkin-runtime', bundleHash.slice(0, 16));
  const entryPath = path.join(runtimeDir, 'scripts/auto-checkin.js');
  const plistPath = path.join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
  const candidatePath = path.join(runtimeDir, `${LABEL}.plist`);
  const logPath = path.join(home, '.minimax/logs/daily-checkin-launchd.log');
  const node = nodePath || pickNode(home);
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(entryPath)}</string></array>
<key>WorkingDirectory</key><string>${xml(runtimeDir)}</string>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>${xml(home)}</string><key>PATH</key><string>${xml(path.dirname(node))}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
<key>StartCalendarInterval</key><array><dict><key>Hour</key><integer>0</integer><key>Minute</key><integer>5</integer></dict><dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict></array>
<key>StartInterval</key><integer>7200</integer><key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Background</string><key>LowPriorityIO</key><true/>
<key>StandardOutPath</key><string>${xml(logPath)}</string><key>StandardErrorPath</key><string>${xml(logPath)}</string>
</dict></plist>
`;
  return { home, sourceRoot, version, files, hashes, bundleHash, runtimeDir, entryPath, plistPath, candidatePath, logPath, node, plist };
}

function prepareCheckin(options = {}) {
  const plan = planCheckin(options);
  fs.mkdirSync(path.dirname(plan.runtimeDir), { recursive: true, mode: 0o700 });
  if (fs.existsSync(plan.runtimeDir)) {
    if (fs.lstatSync(plan.runtimeDir).isSymbolicLink()) throw new Error('Runtime directory must not be a symlink');
    for (const file of plan.hashes) {
      const target = path.join(plan.runtimeDir, file.path);
      if (fs.lstatSync(target).isSymbolicLink() || sha256(fs.readFileSync(target)) !== file.sha256) throw new Error(`Existing runtime integrity mismatch: ${file.path}`);
    }
  } else {
    const staging = `${plan.runtimeDir}.stage-${process.pid}-${randomBytes(6).toString('hex')}`;
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
      for (const { path: file, data } of plan.files) {
        const target = path.join(staging, file);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.writeFileSync(target, data, { mode: 0o600 });
      }
      fs.writeFileSync(path.join(staging, 'provenance.json'), JSON.stringify({
        schemaVersion: 1, sourceRoot: plan.sourceRoot, sourceVersion: plan.version,
        createdAt: new Date().toISOString(), bundleHash: plan.bundleHash, files: plan.hashes,
      }, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(staging, plan.runtimeDir);
    } finally { if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }); }
  }
  atomicWrite(plan.candidatePath, plan.plist);
  return plan;
}

function loadPrepared(plan, { run = execFileSync, uid = process.getuid() } = {}) {
  const target = `gui/${uid}/${LABEL}`;
  try {
    run('launchctl', ['print', target], { stdio: 'pipe', timeout: 15000 });
    throw new Error('CHECKIN_ALREADY_LOADED: existing job was left untouched; review and reload separately');
  } catch (error) {
    if (!/Could not find service/i.test(String(error.stderr || ''))) throw error;
  }
  fs.mkdirSync(path.dirname(plan.plistPath), { recursive: true });
  fs.mkdirSync(path.dirname(plan.logPath), { recursive: true });
  if (fs.existsSync(plan.plistPath) && fs.lstatSync(plan.plistPath).isSymbolicLink()) throw new Error('Existing plist is a symlink; leave it untouched');
  const previous = fs.existsSync(plan.plistPath) ? fs.readFileSync(plan.plistPath) : null;
  try {
    atomicWrite(plan.plistPath, plan.plist);
    run('launchctl', ['bootstrap', `gui/${uid}`, plan.plistPath], { stdio: 'pipe', timeout: 20000 });
    run('launchctl', ['print', target], { stdio: 'pipe', timeout: 15000 });
  } catch (error) {
    if (previous) atomicWrite(plan.plistPath, previous);
    else if (fs.existsSync(plan.plistPath)) fs.unlinkSync(plan.plistPath);
    throw new Error('CHECKIN_LOAD_UNVERIFIED: prior plist restored; inspect launchd before retrying', { cause: error });
  }
  return { loaded: true, target };
}

function main(argv = process.argv.slice(2)) {
  if (argv.some((arg) => !['--dry-run', '--load'].includes(arg))) throw new Error('Usage: install-checkin-agent.js [--dry-run] [--load]');
  const plan = argv.includes('--dry-run') ? planCheckin() : prepareCheckin();
  const loaded = !argv.includes('--dry-run') && argv.includes('--load') ? loadPrepared(plan).loaded : false;
  console.log(JSON.stringify({ label: LABEL, runtimeDir: plan.runtimeDir, entryPath: plan.entryPath, candidatePath: plan.candidatePath,
    plistPath: plan.plistPath, bundleHash: plan.bundleHash, prepared: !argv.includes('--dry-run'), loaded }, null, 2));
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error(error.message);
    if (error.cause) console.error(String(error.cause.stderr || error.cause.message).trim());
    process.exitCode = 1;
  }
}

module.exports = { planCheckin, prepareCheckin, loadPrepared, main };
