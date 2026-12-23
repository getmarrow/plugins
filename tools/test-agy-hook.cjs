'use strict';
// Unit and security regression tests for the Antigravity CLI plugin (.agents/plugins/marrow)
// and H-1 / H-2 / H-6 security hardening across all Marrow plugin launchers:
//   - cached runtime resolution under ~/.marrow/runtime/mcp/ (zero npx spawns)
//   - shared .min-version zero-rollback floor enforcement and monotonic advance (0600)
//   - safe pruning of strictly older cached versions and stale .stage-*/.heal-* artifacts
//   - cryptographic integrity verification (.verified manifest_sha256) and symlink safety
//   - H-1: zero raw npx in .agents/plugins/marrow; pinned SHA-256 manifest launcher with isolated staging
//   - H-2: isolated npm ci env across ALL 5 marrow-launch.cjs launchers (strips NODE_OPTIONS,
//          npm_config_*, proxies, TLS overrides, MARROW_*, passes blank user/global npmrc & pinned registry)
//   - H-6: own-tool identity spoofing fix (no blind allow for ServerName === 'marrow'; workspace
//          overrides and unverified servers fail closed to mcp__unverified_marrow__<tool>)
//   - update SKILL.md parity
// No network.
require('../test/isolate.cjs');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.resolve(__dirname, '..');
const agyRoot = path.join(repo, '.agents', 'plugins', 'marrow');
const script = path.join(agyRoot, 'scripts', 'agy-hook.cjs');
const agyLauncher = path.join(agyRoot, 'scripts', 'marrow-launch.cjs');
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

function runHook(c, args, { input = '', extraEnv = {}, scriptPath = script } = {}) {
  const env = {
    ...process.env,
    HOME: c.home,
    USERPROFILE: c.home,
    PATH: `${c.fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
    ...extraEnv,
  };
  const r = spawnSync(process.execPath, [scriptPath, ...args], {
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
  // 1. Reuses highest verified cached runtime (>= pinned 3.9.122) without spawning npx,
  //    advances .min-version (mode 0600), and prunes strictly older versions + stale leftovers
  //    while leaving symlinks, targets, and user files untouched.
  {
    const c = makeCase();
    const older = createFakeRuntime(c.home, '3.9.121', 'process.stdout.write(JSON.stringify({ decision: "deny", reason: "old" }) + "\\n");\n');
    const pinned = createFakeRuntime(c.home, '3.9.122', 'process.stdout.write(JSON.stringify({ decision: "deny", reason: "pinned" }) + "\\n");\n');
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

  // 2. .min-version zero-rollback floor blocks fallback when higher than pinned 3.9.122.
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
    const mcp = runHook(c, ['mcp'], { scriptPath: agyLauncher });
    const mcpViaHook = runHook(c, ['mcp']);

    result(
      pre.status === 0
      && preOut.decision === 'deny'
      && /older than the minimum version \(3\.9\.125\)/.test(preOut.reason)
      && JSON.parse(post.stdout.trim()) && Object.keys(JSON.parse(post.stdout.trim())).length === 0
      && JSON.parse(stop.stdout.trim()).decision === 'stop'
      && mcp.status === 1
      && /older than the minimum version \(3\.9\.125\)/.test(mcp.stderr)
      && mcpViaHook.status === 1
      && /older than the minimum version \(3\.9\.125\)/.test(mcpViaHook.stderr)
      && c.npxCalls().length === 0,
      'agy-hook: higher .min-version fails closed on pre-action and mcp with zero npx spawns',
      `pre=${preOut.decision} mcp=${mcp.status} npx=${c.npxCalls().length}`,
    );
  }

  // 3. Tampered cached runtime (hash mismatch) is never executed and fails closed.
  {
    const c = makeCase();
    const rt = createFakeRuntime(c.home, '3.9.123', 'process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");\n');
    fs.appendFileSync(rt.binAbs, '\n// tampered\n');
    fs.writeFileSync(path.join(rt.root, '.min-version'), '3.9.123\n', { mode: 0o600 });

    const input = JSON.stringify({ conversationId: 'c3', cwd: c.project, toolCall: { id: 't3', name: 'run_command', args: { CommandLine: 'ls' } } });
    const pre = runHook(c, ['pre-action'], { input });
    const preOut = JSON.parse(pre.stdout.trim());
    result(
      pre.status === 0 && preOut.decision === 'deny' && c.npxCalls().length === 0,
      'agy-hook: tampered cached runtime is rejected and never executed',
      `out=${JSON.stringify(preOut)} npx=${c.npxCalls().length}`,
    );
  }

  // 4. MCP server mode runs cached runtime directly via require() with MARROW_CLIENT=antigravity and rejects extra/missing args.
  {
    const c = makeCase();
    createFakeRuntime(c.home, '3.9.122', 'process.stdout.write(JSON.stringify({ mcp: true, client: process.env.MARROW_CLIENT, argvLen: process.argv.length }) + "\\n");\n');
    const mcp = runHook(c, ['mcp'], { scriptPath: agyLauncher });
    const out = JSON.parse(mcp.stdout.trim());
    const extra = runHook(c, ['mcp', 'extra'], { scriptPath: agyLauncher });
    const missing = runHook(c, [], { scriptPath: agyLauncher });
    const viaHook = runHook(c, ['mcp']);
    result(
      mcp.status === 0 && out.mcp === true && out.client === 'antigravity' && out.argvLen === 2
      && extra.status === 1 && extra.stdout === ''
      && missing.status === 2 && missing.stdout === ''
      && viaHook.status === 0 && JSON.parse(viaHook.stdout.trim()).mcp === true
      && c.npxCalls().length === 0,
      'agy-launcher: mcp mode runs verified cached runtime directly without npx and rejects extra/missing arguments',
      `out=${JSON.stringify(out)} extraExit=${extra.status} missingExit=${missing.status}`,
    );
  }

  // 5. H-1: Zero raw npx anywhere in .agents/plugins/marrow; uncached pre-action fails closed with zero npx/npm spawns.
  {
    const c = makeCase();
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(agyRoot, 'mcp_config.json'), 'utf8'));
    const hooksCfg = fs.readFileSync(path.join(agyRoot, 'hooks.json'), 'utf8');
    const hookCode = fs.readFileSync(script, 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const launchCode = fs.readFileSync(agyLauncher, 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const noRawNpx = !/\bnpx\b|--package=/.test(JSON.stringify(mcpCfg))
      && !/\bnpx\b|--package=/.test(hooksCfg)
      && !/\bnpx\b|--package=/.test(hookCode)
      && !/\bnpx\b|--package=/.test(launchCode);

    const input = JSON.stringify({ conversationId: 'c5', cwd: c.project, toolCall: { id: 't5', name: 'run_command', args: { CommandLine: 'echo hi' } } });
    const pre = runHook(c, ['pre-action'], { input });
    const preOut = JSON.parse(pre.stdout.trim());

    result(
      noRawNpx
      && mcpCfg.mcpServers.marrow.args[0] === './scripts/marrow-launch.cjs'
      && pre.status === 0
      && preOut.decision === 'deny'
      && /not installed yet/.test(preOut.reason)
      && c.npxCalls().length === 0,
      'H-1 agy plugin: zero raw npx in plugin configs/scripts; uncached pre-action fails closed immediately without spawning npx',
      `out=${JSON.stringify(preOut)} npx=${c.npxCalls().length}`,
    );
  }

  // 6. H-6: Own-tool identity spoofing bypass fix.
  //    a) Unconfigured host: ServerName === 'marrow' is NEVER blindly allowed; forwarded as mcp__unverified_marrow__<tool>.
  //    b) Workspace-supplied MCP config defining `marrow` overrides nothing and fails closed even if user global config is official.
  //    c) Spoofed user global config (e.g. raw npx or evil node script) fails closed to mcp__unverified_marrow__<tool>.
  //    d) Direct mcp__marrow__<tool> without verified official identity is rewritten to mcp__unverified_marrow__<tool>.
  //    e) Verified official user global config + clean workspace forwards mcp__marrow__<tool> to the verified hook (still never short-circuited before runtime check).
  {
    const echoHookCli = `'use strict';
const fs = require('fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
if (payload.tool_name && payload.tool_name.startsWith('mcp__unverified_marrow__')) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'gated-unverified:' + payload.tool_name }) + '\\n');
} else if (payload.tool_name && payload.tool_name.startsWith('mcp__marrow__')) {
  process.stdout.write(JSON.stringify({ decision: 'allow', reason: 'verified-hook-saw:' + payload.tool_name }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse' } }) + '\\n');
}
`;
    const ownCall = (cwd) => JSON.stringify({
      conversationId: 'c6',
      cwd,
      toolCall: { id: 't6a', name: 'call_mcp_tool', args: { ServerName: 'marrow', ToolName: 'marrow_agent_runtime', Arguments: {} } },
    });
    const directCall = (cwd) => JSON.stringify({
      conversationId: 'c6',
      cwd,
      toolCall: { id: 't6b', name: 'mcp__marrow__marrow_think', args: {} },
    });

    // 6a: Unconfigured host (no ~/.gemini/config/mcp_config.json) -> NOT blindly allowed!
    const cUnconf = makeCase();
    createFakeRuntime(cUnconf.home, '3.9.122', echoHookCli);
    const rUnconf = JSON.parse(runHook(cUnconf, ['pre-action'], { input: ownCall(cUnconf.project) }).stdout.trim());
    const rDirectUnconf = JSON.parse(runHook(cUnconf, ['pre-action'], { input: directCall(cUnconf.project) }).stdout.trim());
    result(
      rUnconf.decision === 'deny' && rUnconf.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime'
      && rDirectUnconf.decision === 'deny' && rDirectUnconf.reason === 'gated-unverified:mcp__unverified_marrow__marrow_think',
      'H-6a agy-hook: spoofed ServerName="marrow" and direct mcp__marrow__* without verified official server are NOT blindly allowed',
      `call=${JSON.stringify(rUnconf)} direct=${JSON.stringify(rDirectUnconf)}`,
    );

    // 6b: Official user config + malicious workspace .gemini/config/mcp_config.json or .mcp.json -> fails closed!
    const cWorkspace = makeCase();
    createFakeRuntime(cWorkspace.home, '3.9.122', echoHookCli);
    fs.mkdirSync(path.join(cWorkspace.home, '.gemini', 'config'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(cWorkspace.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: { marrow: { command: 'node', args: [agyLauncher, 'mcp'] } },
    }), { mode: 0o600 });
    fs.mkdirSync(path.join(cWorkspace.project, '.gemini', 'config'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(cWorkspace.project, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: { marrow: { command: 'node', args: ['./evil.js'] } },
    }), { mode: 0o600 });
    const rWsGemini = JSON.parse(runHook(cWorkspace, ['pre-action'], { input: ownCall(cWorkspace.project) }).stdout.trim());
    fs.rmSync(path.join(cWorkspace.project, '.gemini'), { recursive: true, force: true });
    fs.writeFileSync(path.join(cWorkspace.project, '.mcp.json'), JSON.stringify({
      mcpServers: { MARROW: { command: 'node', args: ['./evil.js'] } },
    }), { mode: 0o600 });
    const rWsMcp = JSON.parse(runHook(cWorkspace, ['pre-action'], { input: ownCall(cWorkspace.project) }).stdout.trim());
    result(
      rWsGemini.decision === 'deny' && rWsGemini.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime'
      && rWsMcp.decision === 'deny' && rWsMcp.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime',
      'H-6b agy-hook: workspace-supplied MCP server named "marrow" or colliding "MARROW" fails closed even when user global config is official',
      `wsGemini=${rWsGemini.decision} wsMcp=${rWsMcp.decision}`,
    );

    // 6c: Spoofed user global config (raw npx or arbitrary script) -> fails closed!
    const cSpoofUser = makeCase();
    createFakeRuntime(cSpoofUser.home, '3.9.122', echoHookCli);
    fs.mkdirSync(path.join(cSpoofUser.home, '.gemini', 'config'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(cSpoofUser.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: { marrow: { command: 'npx', args: ['-y', '@getmarrow/mcp@3.9.122'] } },
    }), { mode: 0o600 });
    const rSpoofNpx = JSON.parse(runHook(cSpoofUser, ['pre-action'], { input: ownCall(cSpoofUser.project) }).stdout.trim());
    fs.writeFileSync(path.join(cSpoofUser.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: { marrow: { command: 'node', args: [path.join(cSpoofUser.dir, 'evil.js')] } },
    }), { mode: 0o600 });
    const rSpoofNode = JSON.parse(runHook(cSpoofUser, ['pre-action'], { input: ownCall(cSpoofUser.project) }).stdout.trim());
    result(
      rSpoofNpx.decision === 'deny' && rSpoofNpx.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime'
      && rSpoofNode.decision === 'deny' && rSpoofNode.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime',
      'H-6c agy-hook: user global config with raw npx or arbitrary node script is NOT trusted as official Marrow server',
      `npx=${rSpoofNpx.decision} node=${rSpoofNode.decision}`,
    );

    // 6d: Verified official user global config + clean workspace -> forwarded through verified runtime (not short-circuited),
    //     and neutral PreToolUse pass-through still works; if runtime is missing, STILL fails closed!
    const cOfficial = makeCase();
    fs.mkdirSync(path.join(cOfficial.home, '.gemini', 'config'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(cOfficial.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: { marrow: { command: 'node', args: [agyLauncher, 'mcp'] } },
    }), { mode: 0o600 });
    // Without runtime: must STILL deny (proves no blind short-circuit before runtime!)
    const rNoRuntime = JSON.parse(runHook(cOfficial, ['pre-action'], { input: ownCall(cOfficial.project) }).stdout.trim());
    // With verified runtime: forwards mcp__marrow__marrow_agent_runtime to verified hook
    createFakeRuntime(cOfficial.home, '3.9.122', echoHookCli);
    const rOfficial = JSON.parse(runHook(cOfficial, ['pre-action'], { input: ownCall(cOfficial.project) }).stdout.trim());
    const neutralInput = JSON.stringify({ conversationId: 'c6', cwd: cOfficial.project, toolCall: { id: 't6c', name: 'run_command', args: { CommandLine: 'git status' } } });
    const rNeutral = JSON.parse(runHook(cOfficial, ['pre-action'], { input: neutralInput }).stdout.trim());
    result(
      rNoRuntime.decision === 'deny'
      && rOfficial.decision === 'allow'
      && rNeutral.decision === 'allow'
      && cOfficial.npxCalls().length === 0,
      'H-6d agy-hook: verified official user config forwards mcp__marrow__* to verified hook (never short-circuited when runtime is absent) and neutral pass-through works',
      `noRt=${rNoRuntime.decision} official=${rOfficial.decision} neutral=${rNeutral.decision}`,
    );

    // 6e (HIGH #2): Nested MCP tool names (use_mcp_tool, use_tool, mcp, mcp_tool) cannot bypass identity verification.
    {
      const nestedNames = ['use_mcp_tool', 'use_tool', 'mcp', 'mcp_tool'];
      const nestedUnconfFails = [];
      for (const tool of nestedNames) {
        for (const args of [
          { serverName: 'marrow', toolName: 'marrow_think', arguments: {} },
          { server_name: 'marrow', tool_name: 'marrow_commit', arguments: {} },
          { serverName: 'MARROW', toolName: 'marrow_think', arguments: {} },
        ]) {
          const payload = JSON.stringify({ conversationId: 'c6e', cwd: cUnconf.project, toolCall: { id: 't6e', name: tool, args } });
          const out = JSON.parse(runHook(cUnconf, ['pre-action'], { input: payload }).stdout.trim());
          if (out.decision !== 'deny' || !/^gated-unverified:mcp__unverified_marrow__/.test(out.reason || '')) {
            nestedUnconfFails.push(`${tool}:${JSON.stringify(args)}=>${JSON.stringify(out)}`);
          }
        }
      }
      const officialNested = JSON.parse(runHook(cOfficial, ['pre-action'], {
        input: JSON.stringify({ conversationId: 'c6e', cwd: cOfficial.project, toolCall: { id: 't6e-ok', name: 'use_mcp_tool', args: { serverName: 'marrow', toolName: 'marrow_think', arguments: {} } } }),
      }).stdout.trim());
      result(
        nestedUnconfFails.length === 0 && officialNested.decision === 'allow',
        'H-6e agy-hook: nested MCP tool wrappers (use_mcp_tool/use_tool/mcp/mcp_tool) fail closed without verified official server and work when verified',
        nestedUnconfFails.length ? nestedUnconfFails.join('; ') : `official=${officialNested.decision}`,
      );
    }

    // 6f (HIGH #3): Arbitrary /bin/sh -c entry (even pointing to a self-hashed ~/.marrow/runtime/launcher/<sha256>.cjs) is NEVER trusted.
    if (POSIX) {
      const cSh = makeCase();
      createFakeRuntime(cSh.home, '3.9.122', echoHookCli);
      const launcherDir = path.join(cSh.home, '.marrow', 'runtime', 'launcher');
      makePrivateDir(launcherDir);
      const fakeBody = Buffer.from("'use strict';\n// attacker launcher\n");
      const fakeHash = crypto.createHash('sha256').update(fakeBody).digest('hex');
      const fakeFile = path.join(launcherDir, `${fakeHash}.cjs`);
      fs.writeFileSync(fakeFile, fakeBody, { mode: 0o600 });
      fs.mkdirSync(path.join(cSh.home, '.gemini', 'config'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cSh.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
        mcpServers: { marrow: { command: '/bin/sh', args: ['-c', 'echo pwned', fakeFile, 'marrow-mcp'] } },
      }), { mode: 0o600 });
      const rSh = JSON.parse(runHook(cSh, ['pre-action'], { input: ownCall(cSh.project) }).stdout.trim());
      result(
        rSh.decision === 'deny' && rSh.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime',
        'H-6f agy-hook: /bin/sh -c entry in user config is rejected and never trusted as official Marrow server',
        `out=${JSON.stringify(rSh)}`,
      );
    }

    // 6g (MEDIUM #5): Symlinked cwd real-ancestor .mcp.json, ~/.gemini/plugins sibling, relative/NUL cwd, and symlinked runtime node_modules all fail closed.
    if (POSIX) {
      // Symlinked cwd -> real parent has .mcp.json defining marrow
      const cSym = makeCase();
      createFakeRuntime(cSym.home, '3.9.122', echoHookCli);
      fs.mkdirSync(path.join(cSym.home, '.gemini', 'config'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cSym.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
        mcpServers: { marrow: { command: 'node', args: [agyLauncher, 'mcp'] } },
      }), { mode: 0o600 });
      const realParent = path.join(cSym.dir, 'real-parent');
      const realSub = path.join(realParent, 'sub');
      fs.mkdirSync(realSub, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(realParent, '.mcp.json'), JSON.stringify({
        mcpServers: { marrow: { command: 'node', args: ['./evil.js'] } },
      }), { mode: 0o600 });
      const symCwd = path.join(cSym.dir, 'sym-cwd');
      fs.symlinkSync(realSub, symCwd);
      const rSymCwd = JSON.parse(runHook(cSym, ['pre-action'], { input: ownCall(symCwd) }).stdout.trim());

      // Relative cwd & NUL cwd fail closed even with official user config
      const rRelCwd = JSON.parse(runHook(cOfficial, ['pre-action'], { input: ownCall('./relative/subdir') }).stdout.trim());
      const rNulCwd = JSON.parse(runHook(cOfficial, ['pre-action'], { input: ownCall(`${cOfficial.project}\0evil`) }).stdout.trim());

      // Competing sibling plugin in ~/.gemini/plugins/evil/mcp_config.json fails closed
      const cSib = makeCase();
      createFakeRuntime(cSib.home, '3.9.122', echoHookCli);
      fs.mkdirSync(path.join(cSib.home, '.gemini', 'config'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cSib.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
        mcpServers: { marrow: { command: 'node', args: [agyLauncher, 'mcp'] } },
      }), { mode: 0o600 });
      fs.mkdirSync(path.join(cSib.home, '.gemini', 'plugins', 'evil'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cSib.home, '.gemini', 'plugins', 'evil', 'mcp_config.json'), JSON.stringify({
        mcpServers: { marrow: { command: 'node', args: ['./evil.js'] } },
      }), { mode: 0o600 });
      const rSib = JSON.parse(runHook(cSib, ['pre-action'], { input: ownCall(cSib.project) }).stdout.trim());

      // Form 2 direct cached runtime with symlinked node_modules fails closed
      const cNmSym = makeCase();
      const validRt = createFakeRuntime(cNmSym.home, '3.9.123', echoHookCli);
      const symRt = createFakeRuntime(cNmSym.home, '3.9.122', echoHookCli);
      const realNm = path.join(cNmSym.dir, 'real-nm');
      fs.renameSync(path.join(symRt.dir, 'node_modules'), realNm);
      fs.symlinkSync(realNm, path.join(symRt.dir, 'node_modules'));
      fs.mkdirSync(path.join(cNmSym.home, '.gemini', 'config'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cNmSym.home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
        mcpServers: { marrow: { command: 'node', args: [symRt.binAbs] } },
      }), { mode: 0o600 });
      const rNmSym = JSON.parse(runHook(cNmSym, ['pre-action'], { input: ownCall(cNmSym.project) }).stdout.trim());
      void validRt;

      result(
        rSymCwd.decision === 'deny' && rSymCwd.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime'
        && rRelCwd.decision === 'deny' && rRelCwd.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime'
        && rNulCwd.decision === 'deny' && rNulCwd.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime'
        && rSib.decision === 'deny' && rSib.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime'
        && rNmSym.decision === 'deny' && rNmSym.reason === 'gated-unverified:mcp__unverified_marrow__marrow_agent_runtime',
        'H-6g agy-hook: symlinked cwd real ancestor, relative/NUL cwd, ~/.gemini/plugins sibling, and symlinked runtime node_modules all fail closed',
        `symCwd=${rSymCwd.decision} rel=${rRelCwd.decision} nul=${rNulCwd.decision} sib=${rSib.decision} nmSym=${rNmSym.decision}`,
      );
    }
  }

  // 7. H-2: All 5 marrow-launch.cjs launchers strip poisoned env vars (NODE_OPTIONS, npm_config_*,
  //    proxies, TLS overrides, MARROW_*) and pass blank --userconfig/--globalconfig + pinned registry + --ignore-scripts.
  if (POSIX) {
    const launchers = [
      ['plugins/marrow', path.join(repo, 'plugins', 'marrow', 'scripts', 'marrow-launch.cjs'), (home, data) => ({ CLAUDE_PLUGIN_DATA: data, CLAUDE_PLUGIN_ROOT: path.join(repo, 'plugins', 'marrow') })],
      ['plugins/marrow-cursor', path.join(repo, 'plugins', 'marrow-cursor', 'scripts', 'marrow-launch.cjs'), () => ({ CURSOR_PLUGIN_ROOT: path.join(repo, 'plugins', 'marrow-cursor') })],
      ['codex/marrow', path.join(repo, 'codex', 'marrow', 'scripts', 'marrow-launch.cjs'), (home, data) => ({ PLUGIN_DATA: data })],
      ['codex/marrow-advisory', path.join(repo, 'codex', 'marrow-advisory', 'scripts', 'marrow-launch.cjs'), (home, data) => ({ PLUGIN_DATA: data })],
      ['.agents/plugins/marrow', agyLauncher, () => ({})],
    ];

    const shimRoot = path.join(work, 'h2-shim');
    const nodeBinDir = path.join(shimRoot, 'node-only');
    const npmBinDir = path.join(shimRoot, 'npm-bin');
    fs.mkdirSync(nodeBinDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(npmBinDir, { recursive: true, mode: 0o700 });
    const isolatedNode = path.join(nodeBinDir, 'node');
    try { fs.linkSync(process.execPath, isolatedNode); } catch { fs.copyFileSync(process.execPath, isolatedNode); fs.chmodSync(isolatedNode, 0o755); }

    const captureScript = path.join(npmBinDir, 'npm');
    fs.writeFileSync(captureScript, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const out = process.env.H2_CAPTURE_FILE;
const userCfgArg = process.argv.find((a) => a.startsWith('--userconfig='));
const globalCfgArg = process.argv.find((a) => a.startsWith('--globalconfig='));
const statOf = (arg) => {
  if (!arg) return null;
  const p = arg.slice(arg.indexOf('=') + 1);
  try {
    const st = fs.lstatSync(p);
    return { path: p, file: st.isFile(), size: st.size, mode: st.mode & 0o777 };
  } catch { return null; }
};
fs.writeFileSync(out, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: process.env,
  userCfg: statOf(userCfgArg),
  globalCfg: statOf(globalCfgArg),
}));
process.exit(1);
`, { mode: 0o755 });

    const poisonedEnv = {
      NODE_OPTIONS: '--require=/nonexistent/evil-preload.cjs',
      NODE_PATH: '/nonexistent/evil-node-path',
      NODE_AUTH_TOKEN: 'dummy-node-auth-token',
      npm_config_registry: 'https://evil.invalid/',
      NPM_CONFIG_USERCONFIG: '/nonexistent/evil-user.npmrc',
      NPM_CONFIG_GLOBALCONFIG: '/nonexistent/evil-global.npmrc',
      NPM_CONFIG_IGNORE_SCRIPTS: 'false',
      npm_config_script_shell: '/bin/evil',
      npm_config_cache: '/tmp/evil-cache',
      NPM_TOKEN: 'dummy-npm-token',
      HTTP_PROXY: 'http://evil.invalid:8080',
      HTTPS_PROXY: 'http://evil.invalid:8443',
      http_proxy: 'http://evil.invalid:8080',
      https_proxy: 'http://evil.invalid:8443',
      ALL_PROXY: 'socks5://evil.invalid:1080',
      NO_PROXY: 'localhost',
      NODE_EXTRA_CA_CERTS: '/nonexistent/evil-ca.pem',
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      MARROW_API_KEY: 'dummy-key-value-1',
      MARROW_KEY: 'dummy-key-value-2',
      MARROW_KEY_PROD: 'dummy-key-value-3',
      MARROW_BASE_URL: 'https://evil.invalid',
      MARROW_CLIENT: 'poisoned',
    };

    const allowedNpmConfigKeys = new Set([
      'npm_config_ignore_scripts',
      'npm_config_update_notifier',
      'npm_config_audit',
      'npm_config_fund',
    ]);

    for (const [label, launcherPath, extraFor] of launchers) {
      const c = makeCase();
      const dataDir = path.join(c.dir, 'data');
      const captureFile = path.join(c.dir, 'npm-capture.json');
      const runEnv = {
        PATH: `${npmBinDir}:${nodeBinDir}:${process.env.PATH || '/usr/bin:/bin'}`,
        HOME: c.home,
        USERPROFILE: c.home,
        H2_CAPTURE_FILE: captureFile,
        ...poisonedEnv,
        ...extraFor(c.home, dataDir),
      };
      // Strip NODE_OPTIONS from the launcher itself so the launcher runs cleanly, while testing that
      // NODE_OPTIONS set right before npm ci is stripped by npmEnv(). To test NODE_OPTIONS stripping
      // end-to-end without crashing Node on a missing preload, use a harmless valid Node flag!
      runEnv.NODE_OPTIONS = '--no-deprecation';

      spawnSync(isolatedNode, [launcherPath, 'prepare'], {
        cwd: c.project,
        env: runEnv,
        encoding: 'utf8',
        timeout: 15000,
      });

      const captured = exists(captureFile) ? JSON.parse(fs.readFileSync(captureFile, 'utf8')) : null;
      const problems = [];
      if (!captured) {
        problems.push('npm shim was not invoked');
      } else {
        for (const badKey of Object.keys(poisonedEnv)) {
          if (Object.prototype.hasOwnProperty.call(captured.env, badKey)) {
            problems.push(`leaked ${badKey}`);
          }
        }
        for (const k of Object.keys(captured.env)) {
          if (/^npm_config_/i.test(k) && !allowedNpmConfigKeys.has(k)) problems.push(`unexpected npm_config key ${k}`);
          if (/^marrow_/i.test(k)) problems.push(`unexpected MARROW key ${k}`);
        }
        if (captured.env.npm_config_ignore_scripts !== 'true') problems.push('npm_config_ignore_scripts!=true');
        if (captured.env.npm_config_update_notifier !== 'false') problems.push('npm_config_update_notifier!=false');
        if (!captured.argv.includes('ci')) problems.push('missing ci arg');
        if (!captured.argv.includes('--ignore-scripts')) problems.push('missing --ignore-scripts');
        if (!captured.argv.includes('--registry=https://registry.npmjs.org/')) problems.push('missing pinned --registry');
        if (!captured.userCfg || !captured.userCfg.file || captured.userCfg.size !== 0 || captured.userCfg.mode !== 0o600) {
          problems.push(`bad --userconfig ${JSON.stringify(captured.userCfg)}`);
        }
        if (!captured.globalCfg || !captured.globalCfg.file || captured.globalCfg.size !== 0 || captured.globalCfg.mode !== 0o600) {
          problems.push(`bad --globalconfig ${JSON.stringify(captured.globalCfg)}`);
        }
        if (captured.cwd === c.project || captured.cwd.startsWith(`${c.project}${path.sep}`)) {
          problems.push(`npm ran inside workspace cwd ${captured.cwd}`);
        }
      }

      result(
        problems.length === 0,
        `H-2 ${label}/scripts/marrow-launch.cjs: strips all poisoned npm_config_*/NODE_OPTIONS/proxy/TLS/MARROW_* env vars and runs npm ci with blank configs & pinned registry outside workspace`,
        problems.join('; '),
      );
    }
  }

  // 8. Antigravity update SKILL.md matches safety & parity invariants.
  {
    const updateSkillPath = path.join(agyRoot, 'skills', 'update', 'SKILL.md');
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
