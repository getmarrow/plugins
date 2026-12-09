'use strict';
// Unit tests for the Antigravity CLI plugin (.agents/plugins/marrow):
//   - cached runtime resolution under ~/.marrow/runtime/mcp/ (no npx spawn)
//   - shared .min-version zero-rollback floor enforcement and monotonic advance (0600)
//   - safe pruning of strictly older cached versions and stale .stage-*/.heal-* artifacts
//   - cryptographic integrity verification (.verified manifest_sha256) and symlink safety
//   - MCP server mode (`mcp`) and safe npx fallback when no cached runtime exists
//   - own-tool allowlist, neutral PreToolUse pass-through, and update SKILL.md parity
// No network.
require('../test/isolate.cjs');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.resolve(__dirname, '..');
const script = path.join(repo, '.agents', 'plugins', 'marrow', 'scripts', 'agy-hook.cjs');
const POSIX = process.platform !== 'win32';
const STALE_MS = 300000;

let pass = 0;
let fail = 0;
function result(ok, name, detail = '') {
  if (ok) pass += 1; else fail += 1;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}\n`);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'marrow-agy-hook-'));

function makePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (POSIX) fs.chmodSync(dir, 0o700);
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

function createFakeRuntime(home, version, cliBody) {
  const marrowDir = path.join(home, '.marrow');
  const runtimeDir = path.join(marrowDir, 'runtime');
  const root = path.join(runtimeDir, 'mcp');
  const dir = path.join(root, version);
  const pkgDir = path.join(dir, 'node_modules', '@getmarrow', 'mcp', 'dist');
  for (const d of [marrowDir, runtimeDir, root, dir]) makePrivateDir(d);
  fs.mkdirSync(pkgDir, { recursive: true, mode: 0o700 });
  const binRel = 'node_modules/@getmarrow/mcp/dist/cli.js';
  const binAbs = path.join(dir, binRel);
  fs.writeFileSync(binAbs, cliBody, { mode: 0o600 });
  const files = [binRel];
  const record = {
    schema: 'marrow-mcp-runtime.v2',
    version,
    integrity: `sha512-${'A'.repeat(86)}==`,
    bin: binRel,
    files,
    manifest_sha256: manifestDigest(dir, files),
  };
  fs.writeFileSync(path.join(dir, '.verified'), JSON.stringify(record), { mode: 0o600 });
  if (POSIX) fs.chmodSync(path.join(dir, '.verified'), 0o600);
  return { root, dir, binAbs };
}

function makeFakeNpxBin(dir, logFile, responseLine) {
  const binDir = path.join(dir, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const npxPath = path.join(binDir, 'npx');
  fs.writeFileSync(npxPath, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(${JSON.stringify(responseLine)} + '\\n');
`, { mode: 0o755 });
  return binDir;
}

let caseIdx = 0;
function makeCase() {
  caseIdx += 1;
  const dir = path.join(work, `case-${caseIdx}`);
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'project');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  const npxLog = path.join(dir, 'npx.log');
  fs.writeFileSync(npxLog, '');
  const fakeBin = makeFakeNpxBin(dir, npxLog, JSON.stringify({ decision: 'allow', via: 'npx' }));
  return {
    dir,
    home,
    project,
    npxLog,
    fakeBin,
    npxCalls: () => fs.readFileSync(npxLog, 'utf8').split('\n').filter(Boolean),
  };
}

function runHook(c, args, { input = '', extraEnv = {} } = {}) {
  const env = {
    ...process.env,
    HOME: c.home,
    USERPROFILE: c.home,
    PATH: `${c.fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
    ...extraEnv,
  };
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: c.project,
    env,
    input,
    encoding: 'utf8',
    timeout: 15000,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };

try {
  // 1. Reuses highest verified cached runtime (>= pinned 3.9.121) without spawning npx,
  //    advances .min-version (mode 0600), and prunes strictly older versions + stale leftovers
  //    while leaving symlinks, targets, and user files untouched.
  {
    const c = makeCase();
    const older = createFakeRuntime(c.home, '3.9.120', 'process.stdout.write(JSON.stringify({ decision: "deny", reason: "old" }) + "\\n");\n');
    const pinned = createFakeRuntime(c.home, '3.9.121', 'process.stdout.write(JSON.stringify({ decision: "deny", reason: "pinned" }) + "\\n");\n');
    const newer = createFakeRuntime(c.home, '3.9.123', `'use strict';
const fs = require('fs');
const raw = fs.readFileSync(0, 'utf8');
const sub = process.argv[2] || '';
if (sub === 'antigravity-pre-action-hook') {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'from-3.9.123:' + process.env.MARROW_CLIENT } }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ ok: true, sub, len: raw.length }) + '\\n');
}
`);
    const root = newer.root;
    const staleStage = path.join(root, '.stage-old-123');
    const staleHeal = path.join(root, '.heal-3.9.120.failed');
    const freshStage = path.join(root, '.stage-live-999');
    const userFile = path.join(root, 'notes.txt');
    makePrivateDir(staleStage);
    fs.writeFileSync(staleHeal, 'x', { mode: 0o600 });
    makePrivateDir(freshStage);
    fs.writeFileSync(userFile, 'keep', { mode: 0o600 });
    const staleDate = new Date(Date.now() - STALE_MS - 10000);
    fs.utimesSync(staleStage, staleDate, staleDate);
    fs.utimesSync(staleHeal, staleDate, staleDate);

    let symTarget;
    let symVersion;
    if (POSIX) {
      symTarget = path.join(c.dir, 'precious');
      makePrivateDir(symTarget);
      fs.writeFileSync(path.join(symTarget, 'keep.txt'), 'secret');
      symVersion = path.join(root, '3.9.119');
      fs.symlinkSync(symTarget, symVersion);
    }

    const input = JSON.stringify({ conversationId: 'conv-1', cwd: c.project, toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git push' } } });
    const r = runHook(c, ['pre-action'], { input });
    const out = JSON.parse(r.stdout.trim());
    const minFile = path.join(root, '.min-version');
    const minStat = exists(minFile) ? fs.lstatSync(minFile) : null;
    const minModeOk = !POSIX || (minStat && (minStat.mode & 0o777) === 0o600);
    const minVal = minStat && minStat.isFile() ? fs.readFileSync(minFile, 'utf8').trim() : '';

    result(
      r.status === 0
      && out.decision === 'force_ask'
      && out.reason === 'from-3.9.123:antigravity'
      && c.npxCalls().length === 0
      && !exists(older.dir)
      && !exists(pinned.dir)
      && exists(newer.dir)
      && !exists(staleStage)
      && !exists(staleHeal)
      && exists(freshStage)
      && fs.readFileSync(userFile, 'utf8') === 'keep'
      && (!POSIX || (fs.lstatSync(symVersion).isSymbolicLink() && fs.readFileSync(path.join(symTarget, 'keep.txt'), 'utf8') === 'secret'))
      && minModeOk
      && minVal === '3.9.123',
      'agy-hook: reuses highest verified cached runtime without npx, advances .min-version (0600), prunes older dirs/stale leftovers, preserves symlinks and user files',
      `out=${JSON.stringify(out)} npx=${c.npxCalls().length} min=${minVal}`,
    );
  }

  // 2. .min-version zero-rollback floor blocks fallback npx when higher than pinned 3.9.121.
  {
    const c = makeCase();
    const marrowDir = path.join(c.home, '.marrow');
    const runtimeDir = path.join(marrowDir, 'runtime');
    const root = path.join(runtimeDir, 'mcp');
    for (const d of [marrowDir, runtimeDir, root]) makePrivateDir(d);
    fs.writeFileSync(path.join(root, '.min-version'), '3.9.125\n', { mode: 0o600 });

    const input = JSON.stringify({ conversationId: 'c2', cwd: c.project, toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'ls' } } });
    const pre = runHook(c, ['pre-action'], { input });
    const preOut = JSON.parse(pre.stdout.trim());
    const post = runHook(c, ['post-action'], { input });
    const stop = runHook(c, ['stop'], { input: JSON.stringify({ conversationId: 'c2' }) });
    const mcp = runHook(c, ['mcp']);

    result(
      pre.status === 0
      && preOut.decision === 'deny'
      && /older than the minimum version \(3\.9\.125\)/.test(preOut.reason)
      && JSON.parse(post.stdout.trim()) && Object.keys(JSON.parse(post.stdout.trim())).length === 0
      && JSON.parse(stop.stdout.trim()).decision === 'stop'
      && mcp.status === 1
      && /older than the minimum version \(3\.9\.125\)/.test(mcp.stderr)
      && c.npxCalls().length === 0,
      'agy-hook: higher .min-version fails closed on pre-action and mcp with zero npx spawns',
      `pre=${preOut.decision} mcp=${mcp.status} npx=${c.npxCalls().length}`,
    );
  }

  // 3. Tampered cached runtime (hash mismatch) is never executed; falls back to next valid or npx (or fails closed if .min-version blocks fallback).
  {
    const c = makeCase();
    const rt = createFakeRuntime(c.home, '3.9.122', 'process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");\n');
    fs.appendFileSync(rt.binAbs, '\n// tampered\n');
    fs.writeFileSync(path.join(rt.root, '.min-version'), '3.9.122\n', { mode: 0o600 });

    const input = JSON.stringify({ conversationId: 'c3', cwd: c.project, toolCall: { id: 't3', name: 'run_command', args: { CommandLine: 'ls' } } });
    const pre = runHook(c, ['pre-action'], { input });
    const preOut = JSON.parse(pre.stdout.trim());
    result(
      pre.status === 0 && preOut.decision === 'deny' && c.npxCalls().length === 0,
      'agy-hook: tampered cached runtime is rejected and never executed',
      `out=${JSON.stringify(preOut)} npx=${c.npxCalls().length}`,
    );
  }

  // 4. MCP server mode runs cached runtime directly via require() with MARROW_CLIENT=antigravity and rejects extra args.
  {
    const c = makeCase();
    createFakeRuntime(c.home, '3.9.122', 'process.stdout.write(JSON.stringify({ mcp: true, client: process.env.MARROW_CLIENT, argvLen: process.argv.length }) + "\\n");\n');
    const mcp = runHook(c, ['mcp']);
    const out = JSON.parse(mcp.stdout.trim());
    const extra = runHook(c, ['mcp', 'extra']);
    result(
      mcp.status === 0 && out.mcp === true && out.client === 'antigravity' && out.argvLen === 2
      && extra.status === 1 && extra.stdout === '' && c.npxCalls().length === 0,
      'agy-hook: mcp mode runs verified cached runtime directly without npx and rejects extra arguments',
      `out=${JSON.stringify(out)} extraExit=${extra.status}`,
    );
  }

  // 5. Safe fallback to pinned npx when ~/.marrow/runtime/mcp/ is absent (for both hooks and mcp).
  {
    const c = makeCase();
    const input = JSON.stringify({ conversationId: 'c5', cwd: c.project, toolCall: { id: 't5', name: 'run_command', args: { CommandLine: 'echo hi' } } });
    const pre = runHook(c, ['pre-action'], { input });
    const preOut = JSON.parse(pre.stdout.trim());
    const mcp = runHook(c, ['mcp']);
    const calls = c.npxCalls().map((l) => JSON.parse(l));
    result(
      pre.status === 0 && preOut.decision === 'allow'
      && mcp.status === 0 && calls.length === 2
      && calls[0].includes('--package=@getmarrow/mcp@3.9.121') && calls[0].includes('antigravity-pre-action-hook')
      && calls[1].includes('--package=@getmarrow/mcp@3.9.121') && calls[1][calls[1].length - 1] === 'marrow-mcp',
      'agy-hook: falls back safely to pinned @getmarrow/mcp@3.9.121 via npx when cached runtime is absent',
      `calls=${calls.length}`,
    );
  }

  // 6. Own-tool allowlist and neutral PreToolUse pass-through still hold.
  {
    const c = makeCase();
    createFakeRuntime(c.home, '3.9.121', 'process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse" } }) + "\\n");\n');
    const ownInput = JSON.stringify({ conversationId: 'c6', cwd: c.project, toolCall: { id: 't6a', name: 'call_mcp_tool', args: { ServerName: 'marrow', ToolName: 'marrow_agent_runtime', Arguments: {} } } });
    const ownRes = runHook(c, ['pre-action'], { input: ownInput });
    const neutralInput = JSON.stringify({ conversationId: 'c6', cwd: c.project, toolCall: { id: 't6b', name: 'run_command', args: { CommandLine: 'git status' } } });
    const neutralRes = runHook(c, ['pre-action'], { input: neutralInput });
    result(
      JSON.parse(ownRes.stdout.trim()).decision === 'allow'
      && JSON.parse(neutralRes.stdout.trim()).decision === 'allow'
      && c.npxCalls().length === 0,
      'agy-hook: own-tool allowlist and strict neutral PreToolUse pass-through work with cached runtime',
    );
  }

  // 7. Antigravity update SKILL.md matches safety & parity invariants.
  {
    const updateSkillPath = path.join(repo, '.agents', 'plugins', 'marrow', 'skills', 'update', 'SKILL.md');
    const text = fs.readFileSync(updateSkillPath, 'utf8');
    const asciiOnly = [...text].every((ch) => ch === '\n' || (ch >= ' ' && ch <= '~'));
    const hasCmd = text.includes('npx -y @getmarrow/install@latest update');
    const hasGuard = text.includes("This skill never runs Marrow's setup, activate or repair commands directly.");
    const noSecrets = !/MARROW_|API_KEY|\.marrow|\.env|process\.env/.test(text);
    result(asciiOnly && hasCmd && hasGuard && noSecrets, 'agy update SKILL.md: printable ASCII, exact update command, safety guard, no key references');
  }
} finally {
  if (POSIX) spawnSync('chmod', ['-R', 'u+rwX', work], { stdio: 'ignore' });
  fs.rmSync(work, { recursive: true, force: true });
}

process.stdout.write(`RESULT pass=${pass} fail=${fail}\n`);
process.exit(fail ? 1 : 0);
