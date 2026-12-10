#!/usr/bin/env node
'use strict';
// Antigravity CLI (agy) lifecycle hook bridge and MCP launcher for Marrow.
// Resolves and reuses the verified cached runtime under ~/.marrow/runtime/mcp/
// (enforcing the shared forward-only .min-version floor and pruning strictly
// older cached versions), falling back safely to pinned npx only when no
// cached runtime exists and the pinned version is not below .min-version.
// Translates Antigravity camelCase stdin payloads into the @getmarrow/mcp
// antigravity hook contract and emits strict Antigravity protojson responses on
// stdout. Fails closed on PreToolUse whenever the hook fails to spawn, times
// out, exits non-zero, or emits unreadable/unknown output.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

// Pinned fallback floor @getmarrow/mcp 3.9.122 (sha512-siMQrpV3T2CoKudocWhIjLfJOujQjDnuzjt+699M6nGYKAxzJGRQUsGIFX5HHX26r61nGkMSiaA5OzlWhwHwJg==).
const MCP_VERSION = '3.9.122';
const MCP_SPEC = `@getmarrow/mcp@${MCP_VERSION}`;
const RUNTIME_SCHEMA = 'marrow-mcp-runtime.v2';
const MIN_VERSION_FILE = '.min-version';
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const MIN_VERSION_TMP_RE = /^\.min-version\.tmp-[^/\\]+$/;
const POSIX = process.platform !== 'win32';
const STALE_ARTIFACT_MS = 300000;

const MODE = process.argv[2] || '';
const ENTRYPOINTS = {
  'pre-action': { sub: 'antigravity-pre-action-hook', event: 'PreToolUse', timeoutMs: 12000 },
  'post-action': { sub: 'antigravity-hook', event: 'PostToolUse', timeoutMs: 8000 },
  stop: { sub: 'antigravity-session-hook', event: 'Stop', timeoutMs: 8000 },
};

// Exact 17 primary Marrow MCP tool names (server `marrow` only; never bare wildcards).
const PRIMARY_OWN_TOOLS = new Set([
  'marrow_think',
  'marrow_commit',
  'marrow_model_usage',
  'marrow_agent_status',
  'marrow_value_report',
  'marrow_decision_brief',
  'marrow_agent_runtime',
  'marrow_arbitrate',
  'marrow_coordinate',
  'marrow_replay_compare',
  'marrow_completion_contracts',
  'marrow_evaluate_completion_contract',
  'marrow_governance_timeline',
  'marrow_decision_trace',
  'marrow_buyer_proof',
  'marrow_workflow_gate',
  'marrow_fleet_lessons',
]);

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function compareSemver(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function maxSemver(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return compareSemver(a, b) >= 0 ? a : b;
}

function owned(stat) {
  return !POSIX || typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

function privateDirOk(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && owned(stat) && (!POSIX || (stat.mode & 0o077) === 0);
  } catch {
    return false;
  }
}

function runtimeChain() {
  try {
    const home = os.homedir();
    if (!home || !path.isAbsolute(home)) return null;
    const marrowDir = path.join(home, '.marrow');
    const runtimeDir = path.join(marrowDir, 'runtime');
    const mcpDir = path.join(runtimeDir, 'mcp');
    return [marrowDir, runtimeDir, mcpDir];
  } catch {
    return null;
  }
}

function readMinVersion() {
  const chain = runtimeChain();
  if (!chain || !chain.every((dir) => privateDirOk(dir))) return null;
  try {
    const file = path.join(chain[2], MIN_VERSION_FILE);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !owned(stat) || (POSIX && (stat.mode & 0o077) !== 0) || stat.size > 64) {
      return null;
    }
    const value = fs.readFileSync(file, 'utf8').trim();
    return VERSION_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

function recordMinVersion(version) {
  if (!VERSION_RE.test(String(version))) return;
  const chain = runtimeChain();
  if (!chain || !chain.every((dir) => privateDirOk(dir))) return;
  const root = chain[2];
  try {
    const current = readMinVersion();
    if (current && compareSemver(current, version) >= 0) return;
    const target = path.join(root, MIN_VERSION_FILE);
    try {
      const existing = fs.lstatSync(target);
      if (!existing.isFile() || existing.isSymbolicLink() || !owned(existing)) return;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return;
    }
    const tmp = path.join(root, `${MIN_VERSION_FILE}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.writeFileSync(tmp, `${version}\n`, { flag: 'wx', mode: 0o600 });
      if (POSIX) fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, target);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* renamed or already gone */ }
    }
  } catch {
    // best effort
  }
}

function byName(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listPackageFiles(base, relative) {
  const out = [];
  for (const name of fs.readdirSync(path.join(base, relative)).sort(byName)) {
    const rel = relative ? `${relative}/${name}` : name;
    if (rel === 'node_modules/.bin' || rel === 'node_modules/.package-lock.json') continue;
    const stat = fs.lstatSync(path.join(base, rel));
    if (POSIX && (stat.mode & 0o002) !== 0) throw new Error('writable');
    if (stat.isDirectory()) out.push(...listPackageFiles(base, rel));
    else if (stat.isFile()) out.push(rel);
    else throw new Error('type');
  }
  return out;
}

function manifestDigest(dir, files) {
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update(Buffer.alloc(1));
    hash.update(fs.readFileSync(path.join(dir, file)));
    hash.update(Buffer.alloc(1));
  }
  return hash.digest('hex');
}

function verifyCachedVersion(root, version) {
  const dir = path.join(root, version);
  if (!privateDirOk(dir)) return null;
  try {
    const recordFile = path.join(dir, '.verified');
    const recordStat = fs.lstatSync(recordFile);
    if (!recordStat.isFile() || recordStat.isSymbolicLink() || !owned(recordStat) || (POSIX && (recordStat.mode & 0o077) !== 0)) {
      return null;
    }
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    if (!record || record.schema !== RUNTIME_SCHEMA || record.version !== version) return null;
    if (typeof record.bin !== 'string' || !Array.isArray(record.files) || !record.files.includes(record.bin)) return null;
    if (typeof record.manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.manifest_sha256)) return null;
    if (!record.bin.startsWith('node_modules/') || record.bin.includes('..') || record.bin.includes('\\')) return null;

    const nmStat = fs.lstatSync(path.join(dir, 'node_modules'));
    if (!nmStat.isDirectory() || nmStat.isSymbolicLink() || !owned(nmStat) || (POSIX && (nmStat.mode & 0o002) !== 0)) {
      return null;
    }
    const files = listPackageFiles(dir, 'node_modules');
    if (JSON.stringify(files) !== JSON.stringify(record.files)) return null;
    if (manifestDigest(dir, files) !== record.manifest_sha256) return null;

    const bin = path.join(dir, record.bin);
    const binStat = fs.lstatSync(bin);
    if (!binStat.isFile() || binStat.isSymbolicLink() || !owned(binStat) || (POSIX && (binStat.mode & 0o002) !== 0)) {
      return null;
    }
    return { version, dir, bin };
  } catch {
    return null;
  }
}

function pruneOlderCachedVersions(root, keepVersion) {
  const chain = runtimeChain();
  if (!chain || chain[2] !== root || !chain.every((dir) => privateDirOk(dir))) return;
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (entry === keepVersion || entry === MIN_VERSION_FILE) continue;
    const target = path.join(root, entry);
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !owned(stat)) continue;
    if (VERSION_RE.test(entry)) {
      if (!stat.isDirectory() || compareSemver(entry, keepVersion) >= 0) continue;
      try {
        const realTarget = fs.realpathSync(target);
        if (!realTarget.startsWith(`${realRoot}${path.sep}`)) continue;
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // best effort
      }
      continue;
    }
    if (entry.startsWith('.stage-') || entry.startsWith('.heal-')) {
      if (now - stat.mtimeMs <= STALE_ARTIFACT_MS) continue;
      try {
        const realTarget = fs.realpathSync(target);
        if (!realTarget.startsWith(`${realRoot}${path.sep}`)) continue;
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // best effort
      }
      continue;
    }
    if (MIN_VERSION_TMP_RE.test(entry) && stat.isFile() && now - stat.mtimeMs > STALE_ARTIFACT_MS) {
      try { fs.unlinkSync(target); } catch { /* best effort */ }
    }
  }
}

function resolveRuntime() {
  const minVersion = readMinVersion();
  const floor = maxSemver(MCP_VERSION, minVersion);
  const chain = runtimeChain();
  if (chain && chain.every((dir) => privateDirOk(dir))) {
    const root = chain[2];
    let candidates = [];
    try {
      candidates = fs.readdirSync(root)
        .filter((name) => VERSION_RE.test(name) && compareSemver(name, floor) >= 0)
        .sort((a, b) => compareSemver(b, a));
    } catch {
      candidates = [];
    }
    for (const version of candidates) {
      const verified = verifyCachedVersion(root, version);
      if (verified) {
        recordMinVersion(verified.version);
        pruneOlderCachedVersions(root, verified.version);
        return { kind: 'cached', ...verified, minVersion };
      }
    }
  }
  if (minVersion && compareSemver(MCP_VERSION, minVersion) < 0) {
    return { kind: 'downgrade', minVersion };
  }
  return { kind: 'fallback', minVersion };
}

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isOwnMarrowTool(toolName, args) {
  if (typeof toolName !== 'string') return false;
  if (toolName === 'call_mcp_tool' && args && typeof args === 'object') {
    return args.ServerName === 'marrow' && typeof args.ToolName === 'string' && PRIMARY_OWN_TOOLS.has(args.ToolName);
  }
  if (toolName.startsWith('mcp__marrow__')) {
    return PRIMARY_OWN_TOOLS.has(toolName.slice('mcp__marrow__'.length));
  }
  return false;
}

function mapTool(toolCall) {
  const name = toolCall && typeof toolCall.name === 'string' ? toolCall.name : '';
  const args = toolCall && toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  if (name === 'run_command') {
    return { tool_name: 'Bash', tool_input: { command: typeof args.CommandLine === 'string' ? args.CommandLine : '' } };
  }
  if (name === 'write_file' || name === 'write_to_file') {
    return { tool_name: 'Write', tool_input: { file_path: args.Path || args.TargetFile || '' } };
  }
  if (name === 'edit_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') {
    return { tool_name: 'Edit', tool_input: { file_path: args.Path || args.TargetFile || '' } };
  }
  if (name === 'read_file' || name === 'view_file') {
    return { tool_name: 'Read', tool_input: { file_path: args.Path || args.AbsolutePath || '' } };
  }
  if (name === 'call_mcp_tool' && typeof args.ServerName === 'string' && typeof args.ToolName === 'string') {
    return {
      tool_name: `mcp__${args.ServerName}__${args.ToolName}`,
      tool_input: args.Arguments && typeof args.Arguments === 'object' ? args.Arguments : {},
    };
  }
  return { tool_name: name, tool_input: args };
}

function runMcpServer() {
  if (process.argv.length > 3) {
    process.stderr.write('Marrow plugin: "mcp" takes no extra arguments.\n');
    process.exitCode = 1;
    return;
  }
  const runtime = resolveRuntime();
  if (runtime.kind === 'downgrade') {
    process.stderr.write(`Marrow plugin: @getmarrow/mcp@${MCP_VERSION} is older than the minimum version (${runtime.minVersion}) recorded for this machine. Run npx -y @getmarrow/install@latest update to update.\n`);
    process.exitCode = 1;
    return;
  }
  if (runtime.kind === 'cached') {
    process.env.MARROW_CLIENT = process.env.MARROW_CLIENT || 'antigravity';
    process.argv = [process.argv[0], runtime.bin];
    require(runtime.bin);
    return;
  }
  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const child = spawn(npxCmd, ['-y', `--package=${MCP_SPEC}`, 'marrow-mcp'], {
    stdio: 'inherit',
    env: { ...process.env, MARROW_CLIENT: process.env.MARROW_CLIENT || 'antigravity' },
    windowsHide: true,
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      try { child.kill(sig); } catch { /* ignore */ }
    });
  }
  child.on('error', () => {
    process.stderr.write('Marrow plugin: failed to start @getmarrow/mcp fallback via npx.\n');
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    if (signal) process.exitCode = 1;
    else process.exitCode = typeof code === 'number' ? code : 1;
  });
}

function main() {
  if (MODE === 'mcp') {
    runMcpServer();
    return;
  }
  const cfg = ENTRYPOINTS[MODE];
  if (!cfg) {
    emit({});
    return;
  }
  const input = readStdinJson();
  const toolCall = input.toolCall && typeof input.toolCall === 'object' ? input.toolCall : null;

  if (MODE === 'pre-action' && toolCall && isOwnMarrowTool(toolCall.name, toolCall.args)) {
    emit({ decision: 'allow' });
    return;
  }
  if (MODE === 'post-action' && toolCall && isOwnMarrowTool(toolCall.name, toolCall.args)) {
    emit({});
    return;
  }

  const runtime = resolveRuntime();
  if (runtime.kind === 'downgrade') {
    if (MODE === 'post-action') {
      emit({});
      return;
    }
    if (MODE === 'stop') {
      emit({ decision: 'stop' });
      return;
    }
    emit({
      decision: 'deny',
      reason: `Marrow plugin: @getmarrow/mcp@${MCP_VERSION} is older than the minimum version (${runtime.minVersion}) recorded for this machine. Run npx -y @getmarrow/install@latest update to update.`,
    });
    return;
  }

  const mapped = toolCall ? mapTool(toolCall) : {};
  const payload = {
    hook_event_name: cfg.event,
    session_id: typeof input.conversationId === 'string' ? input.conversationId : '',
    cwd: typeof input.cwd === 'string' ? input.cwd : process.cwd(),
    ...(toolCall ? { tool_use_id: typeof toolCall.id === 'string' ? toolCall.id : '', ...mapped } : {}),
    ...(typeof input.error === 'string' && input.error ? { error: input.error } : {}),
  };

  const env = { ...process.env, MARROW_CLIENT: process.env.MARROW_CLIENT || 'antigravity' };
  const spawnOpts = {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: cfg.timeoutMs,
    env,
    windowsHide: true,
  };
  let res;
  if (runtime.kind === 'cached') {
    res = spawnSync(process.execPath, [runtime.bin, cfg.sub], spawnOpts);
  } else {
    const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    res = spawnSync(npxCmd, ['-y', `--package=${MCP_SPEC}`, 'marrow-mcp', cfg.sub], spawnOpts);
  }

  if (MODE === 'post-action') {
    emit({});
    return;
  }
  if (MODE === 'stop') {
    emit({ decision: 'stop' });
    return;
  }

  // pre-action: fail closed on spawn error, timeout, signal, or non-zero exit.
  if (res.error || res.signal || res.status !== 0) {
    emit({ decision: 'deny', reason: 'Marrow pre-action hook failed to run cleanly; action held until Marrow can verify it.' });
    return;
  }

  // Parse strict JSON from stdout; fail closed on empty/corrupt/unrecognized output.
  let parsed = null;
  try {
    const out = (res.stdout || '').trim();
    if (out) parsed = JSON.parse(out);
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    emit({ decision: 'deny', reason: 'Marrow pre-action hook returned an unreadable decision; action held.' });
    return;
  }

  const hso = parsed.hookSpecificOutput && typeof parsed.hookSpecificOutput === 'object' ? parsed.hookSpecificOutput : null;
  const rawDecision = hso && typeof hso.permissionDecision === 'string'
    ? hso.permissionDecision
    : (typeof parsed.decision === 'string' ? parsed.decision : '');
  const decision = rawDecision.toLowerCase();
  const reason = (hso && typeof hso.permissionDecisionReason === 'string' && hso.permissionDecisionReason)
    || (typeof parsed.reason === 'string' && parsed.reason)
    || (typeof parsed.systemMessage === 'string' && parsed.systemMessage)
    || '';

  if (decision === 'deny' || decision === 'block') {
    emit({ decision: 'deny', reason: reason || 'Blocked by Marrow policy.' });
    return;
  }
  if (decision === 'ask' || decision === 'force_ask') {
    emit(reason ? { decision: 'force_ask', reason } : { decision: 'force_ask' });
    return;
  }
  // Allow only on explicit `allow`, the verified empty `{}` allow object, or the
  // strict neutral PreToolUse pass-through shape emitted by antigravity-pre-action-hook.
  const isNeutralPreToolUsePass = Boolean(
    hso
    && Object.keys(parsed).every((k) => k === 'hookSpecificOutput' || k === 'systemMessage')
    && hso.hookEventName === 'PreToolUse'
    && hso.permissionDecision === undefined
    && Object.keys(hso).every((k) => k === 'hookEventName' || k === 'additionalContext'),
  );
  if (decision === 'allow' || (decision === '' && Object.keys(parsed).length === 0) || isNeutralPreToolUsePass) {
    emit({ decision: 'allow' });
    return;
  }

  emit({ decision: 'deny', reason: 'Marrow pre-action hook returned an unrecognized decision; action held.' });
}

main();
