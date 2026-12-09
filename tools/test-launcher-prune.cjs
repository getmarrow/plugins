'use strict';
// Cache-pruning and zero-rollback (.min-version) rows of the launcher tests.
// Called by tools/test-launcher.cjs, which counts the rows; it can also run alone:
//   node tools/test-launcher-prune.cjs [claude|cursor]
// Every child runs under the private offline npm environment of test/npm-env.cjs and the
// loopback network guard of test/net-guard.cjs.
require('../test/isolate.cjs'); // private HOME and spawn guard for every child this tool starts (test/child-isolation.cjs)
const netGuard = require('../test/net-guard.cjs');
const npmEnvironment = require('../test/npm-env.cjs');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const POSIX = process.platform !== 'win32';
const STALE_MS = 135000;
const OWN_DENY = /no API key|MARROW SEATBELT stopped this action/;

function start({ host, repo, result }) {
  const CURSOR = host === 'cursor';
  const source = path.join(repo, 'plugins', CURSOR ? 'marrow-cursor' : 'marrow');
  const rootVar = CURSOR ? 'CURSOR_PLUGIN_ROOT' : 'CLAUDE_PLUGIN_ROOT';
  const PRE = CURSOR ? 'cursor-pre-action-hook' : 'claude-pre-action-hook';
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `marrow-prune-${host}-`));
  const NPM = npmEnvironment.create({ root: work });
  let counter = 0;

  const SPY = path.join(work, 'spawn-spy.cjs');
  fs.writeFileSync(SPY, `'use strict';
const fs = require('fs');
const cp = require('child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const original = cp[name];
  cp[name] = function spied(...args) {
    try { fs.appendFileSync(process.env.SPAWN_LOG, name + ' ' + String(args[0]).split('/').pop() + '\\n'); } catch {}
    return original.apply(this, args);
  };
}
`);
  let spyCount = 0;
  function spied() {
    spyCount += 1;
    const log = path.join(work, `spawn-${spyCount}.log`);
    fs.writeFileSync(log, '');
    return {
      env: { NODE_OPTIONS: `--require=${SPY}`, SPAWN_LOG: log },
      calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
    };
  }

  const OFFLINE = () => ({
    npm_config_registry: 'http://127.0.0.1:9/',
    npm_config_cache: fs.mkdtempSync(path.join(work, 'empty-cache-')),
    npm_config_fetch_retries: '0',
    npm_config_fetch_timeout: '2000',
  });

  function setup({ withModules = false } = {}) {
    counter += 1;
    const dir = path.join(work, `case-${counter}`);
    const pluginDir = path.join(dir, 'plugin');
    const home = path.join(dir, 'home');
    const project = path.join(home, 'project');
    fs.mkdirSync(project, { recursive: true });
    fs.cpSync(source, pluginDir, { recursive: true, filter: (p) => !p.includes(`${path.sep}node_modules`) });
    if (withModules) {
      const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
        cwd: pluginDir,
        env: NPM.env({ HOME: home, USERPROFILE: home }),
        stdio: 'ignore',
      });
      if (r.status !== 0) throw new Error('npm ci failed');
    }
    const data = CURSOR ? path.join(home, '.marrow', 'cursor-plugin') : path.join(home, '.claude-data');
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'scripts', 'mcp-manifest.json'), 'utf8'));
    const id = `mcp-${manifest.mcp.version}-${manifest.sha256.slice(0, 16)}`;
    return { dir, pluginDir, home, project, data, id, version: manifest.mcp.version };
  }

  function pushEvent(project) {
    return JSON.stringify(CURSOR
      ? { hook_event_name: 'preToolUse', conversation_id: 't', generation_id: 'g', tool_name: 'Shell', tool_input: { command: 'git push --force origin main' }, workspace_roots: [project], cwd: project }
      : { session_id: 't', cwd: project, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force origin main' }, tool_use_id: `t-${Date.now()}` });
  }

  function run(c, args, { extra = {}, input = '' } = {}) {
    const env = NPM.env({
      HOME: c.home,
      USERPROFILE: c.home,
      [rootVar]: c.pluginDir,
      ...(CURSOR ? {} : { CLAUDE_PLUGIN_DATA: c.data }),
      ...extra,
    });
    const r = spawnSync(process.execPath, [path.join(c.pluginDir, 'scripts', 'marrow-launch.cjs'), ...args], {
      cwd: c.project,
      env,
      input,
      encoding: 'utf8',
      timeout: 180000,
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
  const heldByLauncher = (r) => (CURSOR
    ? r.status === 2 && /Marrow plugin:/.test(r.stderr) && /"permission":"deny"/.test(r.stdout)
    : r.status === 0 && /"permissionDecision":"deny"/.test(r.stdout) && /Marrow plugin:/.test(r.stdout));
  const genuine = (r) => OWN_DENY.test(r.stdout + r.stderr);

  async function main() {
    // 1. After verifying the active copy, older mcp-<old>-<hash> dirs and stale leftovers are pruned,
    //    while non-mcp-* user files/dirs, non-matching mcp-* names, plain files, and symlinks (+ targets) survive.
    {
      const c = setup();
      fs.mkdirSync(c.data, { recursive: true, mode: 0o700 });
      const oldA = path.join(c.data, 'mcp-3.9.106-0123456789abcdef');
      const oldB = path.join(c.data, 'mcp-3.9.120-fedcba9876543210');
      const oldHash = path.join(c.data, `mcp-${c.version}-0000000000000000`);
      const staleStage = path.join(c.data, 'mcp-3.9.106-0123456789abcdef.stage-1-aaaa');
      const staleLockOld = path.join(c.data, 'mcp-3.9.106-0123456789abcdef.lock.old-2-bbbb');
      const staleOldLock = path.join(c.data, 'mcp-3.9.106-0123456789abcdef.lock');
      for (const dir of [oldA, oldB, oldHash, staleStage, staleLockOld, staleOldLock]) {
        fs.mkdirSync(dir, { mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'marker.txt'), 'old');
      }
      const staleTime = new Date(Date.now() - STALE_MS - 10000);
      for (const dir of [staleStage, staleLockOld, staleOldLock]) fs.utimesSync(dir, staleTime, staleTime);

      const userFile = path.join(c.data, 'user-notes.txt');
      const userDir = path.join(c.data, 'user-folder');
      const customMcpDir = path.join(c.data, 'mcp-custom-backup');
      const plainMcpFile = path.join(c.data, 'mcp-3.9.105-1111111111111111');
      fs.writeFileSync(userFile, 'keep-me');
      fs.mkdirSync(userDir, { mode: 0o700 });
      fs.writeFileSync(path.join(userDir, 'keep.txt'), 'keep-dir');
      fs.mkdirSync(customMcpDir, { mode: 0o700 });
      fs.writeFileSync(path.join(customMcpDir, 'keep.txt'), 'keep-custom');
      fs.writeFileSync(plainMcpFile, 'plain-file');

      let symTarget;
      let symCopy;
      let symStageTarget;
      let symStage;
      if (POSIX) {
        symTarget = path.join(c.dir, 'precious-target');
        fs.mkdirSync(symTarget, { mode: 0o700 });
        fs.writeFileSync(path.join(symTarget, 'secret.txt'), 'precious');
        symCopy = path.join(c.data, 'mcp-3.9.100-abcdef0123456789');
        fs.symlinkSync(symTarget, symCopy);

        symStageTarget = path.join(c.dir, 'precious-stage-target');
        fs.mkdirSync(symStageTarget, { mode: 0o700 });
        fs.writeFileSync(path.join(symStageTarget, 'keep.txt'), 'precious-stage');
        symStage = path.join(c.data, 'mcp-3.9.100-abcdef0123456789.stage-9-cccc');
        fs.symlinkSync(symStageTarget, symStage);
        fs.lutimesSync(symStage, staleTime, staleTime);
      }

      const prep = run(c, ['prepare']);
      const activeCopy = path.join(c.data, c.id);
      const minFile = path.join(c.data, '.min-version');
      const prunedAll = [oldA, oldB, oldHash, staleStage, staleLockOld, staleOldLock].every((p) => !exists(p));
      result(prep.status === 0 && exists(activeCopy) && prunedAll,
        'prune: prepare removes all older mcp-<ver>-<hash> sibling dirs and stale leftovers once active copy verifies',
        `exit ${prep.status}`);

      const userKept = fs.readFileSync(userFile, 'utf8') === 'keep-me'
        && fs.readFileSync(path.join(userDir, 'keep.txt'), 'utf8') === 'keep-dir'
        && fs.readFileSync(path.join(customMcpDir, 'keep.txt'), 'utf8') === 'keep-custom'
        && fs.readFileSync(plainMcpFile, 'utf8') === 'plain-file';
      const symlinksKept = !POSIX || (
        fs.lstatSync(symCopy).isSymbolicLink()
        && fs.readFileSync(path.join(symTarget, 'secret.txt'), 'utf8') === 'precious'
        && fs.lstatSync(symStage).isSymbolicLink()
        && fs.readFileSync(path.join(symStageTarget, 'keep.txt'), 'utf8') === 'precious-stage'
      );
      result(userKept && symlinksKept,
        'prune: non-mcp-* user files/dirs, non-matching mcp-* dirs, plain files and symlinks (plus targets) are untouched');

      const minStat = exists(minFile) ? fs.lstatSync(minFile) : null;
      const minModeOk = !POSIX || (minStat && (minStat.mode & 0o777) === 0o600);
      const minText = minStat && minStat.isFile() ? fs.readFileSync(minFile, 'utf8').trim() : '';
      result(Boolean(minStat && minStat.isFile() && minModeOk && minText === c.version),
        'prune: .min-version is written with mode 0600 and the active version',
        `mode ${minStat ? (minStat.mode & 0o777).toString(8) : 'missing'}, text ${minText}`);

      // 2a. An already-installed verified copy also prunes stray older mcp-* dirs on subsequent launch.
      const stray = path.join(c.data, 'mcp-3.9.99-aaaaaaaaaaaaaaaa');
      fs.mkdirSync(stray, { mode: 0o700 });
      const hook = run(c, [PRE], { input: pushEvent(c.project) });
      result(genuine(hook) && !exists(stray),
        'prune: already-verified data copy prunes stray older mcp-* dir on launch');
    }

    // 2b. Fast path (bundled ROOT/node_modules) prunes old mcp-* dirs and writes .min-version when data dir already exists.
    {
      const c = setup({ withModules: true });
      fs.mkdirSync(c.data, { recursive: true, mode: 0o700 });
      const oldDir = path.join(c.data, 'mcp-3.9.106-1234567890abcdef');
      fs.mkdirSync(oldDir, { mode: 0o700 });
      const hook = run(c, [PRE], { input: pushEvent(c.project) });
      const minFile = path.join(c.data, '.min-version');
      const minOk = exists(minFile) && fs.readFileSync(minFile, 'utf8').trim() === c.version
        && (!POSIX || (fs.lstatSync(minFile).mode & 0o777) === 0o600);
      result(genuine(hook) && !exists(oldDir) && minOk,
        'prune: bundled node_modules fast path prunes old data copies and records .min-version when data dir exists');
    }

    // 3a. .min-version blocks staging and launching a downgraded MCP version (no npm, fail closed).
    {
      const c = setup();
      fs.mkdirSync(c.data, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(c.data, '.min-version'), '9.9.9\n', { mode: 0o600 });
      const spy = spied();
      const prep = run(c, ['prepare'], { extra: spy.env });
      const mcp = run(c, ['mcp'], { extra: spy.env });
      const pre = run(c, [PRE], { extra: spy.env, input: pushEvent(c.project) });
      const onlyMarker = fs.readdirSync(c.data).join(',') === '.min-version';
      result(prep.status === 1 && /older @getmarrow\/mcp/.test(prep.stderr) && mcp.status === 1 && mcp.stdout === ''
        && heldByLauncher(pre) && /older @getmarrow\/mcp/.test(pre.stdout + pre.stderr)
        && spy.calls().length === 0 && onlyMarker,
      'min-version: higher .min-version blocks prepare, mcp and pre-action without running npm or staging anything',
      `prep=${prep.status} mcp=${mcp.status} pre=${pre.status} spawns=${spy.calls().length}`);
    }

    // 3b. Semver comparison is numeric, not lexicographical: 3.10.0 > 3.9.121 > 3.9.99.
    {
      const blocked = setup();
      fs.mkdirSync(blocked.data, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(blocked.data, '.min-version'), '3.10.0\n', { mode: 0o600 });
      const spy = spied();
      const rBlocked = run(blocked, ['prepare'], { extra: spy.env });
      result(rBlocked.status === 1 && /older @getmarrow\/mcp/.test(rBlocked.stderr) && spy.calls().length === 0,
        'min-version: semver comparison treats 3.10.0 as newer than 3.9.x (not lexicographical)',
        `exit ${rBlocked.status}`);

      const upgraded = setup();
      fs.mkdirSync(upgraded.data, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(upgraded.data, '.min-version'), '3.9.99\n', { mode: 0o600 });
      const rUpgraded = run(upgraded, ['prepare']);
      const afterText = fs.readFileSync(path.join(upgraded.data, '.min-version'), 'utf8').trim();
      const modeOk = !POSIX || (fs.lstatSync(path.join(upgraded.data, '.min-version')).mode & 0o777) === 0o600;
      result(rUpgraded.status === 0 && afterText === upgraded.version && modeOk,
        'min-version: semver comparison allows upgrading 3.9.99 -> active version and advances .min-version (mode 0600)',
        `exit ${rUpgraded.status}, min=${afterText}`);
    }

    // 3c. Even an already-verified data copy OR bundled node_modules cannot bypass .min-version.
    {
      const c = setup();
      const first = run(c, ['prepare']);
      const bumped = '9.0.0';
      fs.writeFileSync(path.join(c.data, '.min-version'), `${bumped}\n`, { mode: 0o600 });
      const pre = run(c, [PRE], { input: pushEvent(c.project) });
      const prep = run(c, ['prepare']);
      const stayed = fs.readFileSync(path.join(c.data, '.min-version'), 'utf8').trim() === bumped;
      result(first.status === 0 && heldByLauncher(pre) && !genuine(pre) && prep.status === 1 && stayed,
        'min-version: already-verified data copy is refused once .min-version is higher and .min-version is never lowered');

      const bundled = setup({ withModules: true });
      fs.mkdirSync(bundled.data, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(bundled.data, '.min-version'), `${bumped}\n`, { mode: 0o600 });
      const preBundled = run(bundled, [PRE], { input: pushEvent(bundled.project) });
      const stayedBundled = fs.readFileSync(path.join(bundled.data, '.min-version'), 'utf8').trim() === bumped;
      result(heldByLauncher(preBundled) && !genuine(preBundled) && stayedBundled,
        'min-version: bundled ROOT/node_modules copy is also refused once .min-version is higher');
    }

    // 3d. Failed install (offline) does NOT prune existing dirs and does NOT write .min-version.
    {
      const c = setup();
      fs.mkdirSync(c.data, { recursive: true, mode: 0o700 });
      const oldDir = path.join(c.data, 'mcp-3.9.106-0123456789abcdef');
      fs.mkdirSync(oldDir, { mode: 0o700 });
      const prep = run(c, ['prepare'], { extra: OFFLINE() });
      result(prep.status === 1 && exists(oldDir) && !exists(path.join(c.data, '.min-version')),
        'prune: failed install never prunes older dirs or writes .min-version before active copy verifies');
    }

    // 3e. Symlinked .min-version is never followed or overwritten (POSIX).
    if (POSIX) {
      const c = setup();
      fs.mkdirSync(c.data, { recursive: true, mode: 0o700 });
      const outside = path.join(c.dir, 'outside-min-version');
      fs.writeFileSync(outside, '9.9.9\n', { mode: 0o600 });
      const link = path.join(c.data, '.min-version');
      fs.symlinkSync(outside, link);
      const prep = run(c, ['prepare']);
      result(prep.status === 0 && fs.lstatSync(link).isSymbolicLink() && fs.readFileSync(outside, 'utf8') === '9.9.9\n',
        'min-version: symlinked .min-version is never followed or overwritten',
        `exit ${prep.status}`);
    }

    // 3f. Unified floor: verified startup advances BOTH pluginDataDir/.min-version and ~/.marrow/runtime/mcp/.min-version (mode 0600).
    {
      const c = setup();
      const sharedDir = path.join(c.home, '.marrow', 'runtime', 'mcp');
      const sharedMin = path.join(sharedDir, '.min-version');
      fs.mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
      if (POSIX) {
        fs.chmodSync(path.join(c.home, '.marrow'), 0o700);
        fs.chmodSync(path.join(c.home, '.marrow', 'runtime'), 0o700);
        fs.chmodSync(sharedDir, 0o700);
      }
      fs.writeFileSync(sharedMin, '3.9.99\n', { mode: 0o600 });
      const prep = run(c, ['prepare']);
      const localMin = path.join(c.data, '.min-version');
      const localOk = exists(localMin) && fs.readFileSync(localMin, 'utf8').trim() === c.version
        && (!POSIX || (fs.lstatSync(localMin).mode & 0o777) === 0o600);
      const sharedOk = exists(sharedMin) && fs.readFileSync(sharedMin, 'utf8').trim() === c.version
        && (!POSIX || (fs.lstatSync(sharedMin).mode & 0o777) === 0o600);
      result(prep.status === 0 && localOk && sharedOk,
        'unified min-version: verified startup monotonically advances both pluginDataDir/.min-version and ~/.marrow/runtime/mcp/.min-version (mode 0600)',
        `exit ${prep.status}`);
    }

    // 3g. Unified floor: higher ~/.marrow/runtime/mcp/.min-version blocks prepare, mcp, pre-action, and bundled fast path even when pluginDataDir/.min-version is absent or lower.
    {
      const c = setup();
      const sharedDir = path.join(c.home, '.marrow', 'runtime', 'mcp');
      const sharedMin = path.join(sharedDir, '.min-version');
      fs.mkdirSync(c.data, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(c.data, '.min-version'), '3.9.99\n', { mode: 0o600 });
      fs.mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
      if (POSIX) {
        fs.chmodSync(path.join(c.home, '.marrow'), 0o700);
        fs.chmodSync(path.join(c.home, '.marrow', 'runtime'), 0o700);
        fs.chmodSync(sharedDir, 0o700);
      }
      fs.writeFileSync(sharedMin, '9.9.9\n', { mode: 0o600 });
      const spy = spied();
      const prep = run(c, ['prepare'], { extra: spy.env });
      const mcp = run(c, ['mcp'], { extra: spy.env });
      const pre = run(c, [PRE], { extra: spy.env, input: pushEvent(c.project) });
      const sharedStayed = fs.readFileSync(sharedMin, 'utf8').trim() === '9.9.9';
      result(prep.status === 1 && /older @getmarrow\/mcp/.test(prep.stderr) && mcp.status === 1 && mcp.stdout === ''
        && heldByLauncher(pre) && /older @getmarrow\/mcp/.test(pre.stdout + pre.stderr)
        && spy.calls().length === 0 && sharedStayed,
      'unified min-version: higher ~/.marrow/runtime/mcp/.min-version blocks prepare, mcp and pre-action without running npm',
      `prep=${prep.status} mcp=${mcp.status} pre=${pre.status} spawns=${spy.calls().length}`);

      const bundled = setup({ withModules: true });
      const bSharedDir = path.join(bundled.home, '.marrow', 'runtime', 'mcp');
      const bSharedMin = path.join(bSharedDir, '.min-version');
      fs.mkdirSync(bSharedDir, { recursive: true, mode: 0o700 });
      if (POSIX) {
        fs.chmodSync(path.join(bundled.home, '.marrow'), 0o700);
        fs.chmodSync(path.join(bundled.home, '.marrow', 'runtime'), 0o700);
        fs.chmodSync(bSharedDir, 0o700);
      }
      fs.writeFileSync(bSharedMin, '9.9.9\n', { mode: 0o600 });
      const preBundled = run(bundled, [PRE], { input: pushEvent(bundled.project) });
      result(heldByLauncher(preBundled) && !genuine(preBundled) && fs.readFileSync(bSharedMin, 'utf8').trim() === '9.9.9',
        'unified min-version: higher ~/.marrow/runtime/mcp/.min-version blocks bundled ROOT/node_modules fast path too');
    }

    // 3h. Unified floor: non-private ~/.marrow (0755) or symlinked ~/.marrow/runtime/mcp/.min-version is never followed, mutated or overwritten (POSIX).
    if (POSIX) {
      const c = setup();
      const marrowDir = path.join(c.home, '.marrow');
      const runtimeDir = path.join(marrowDir, 'runtime');
      const mcpDir = path.join(runtimeDir, 'mcp');
      fs.mkdirSync(mcpDir, { recursive: true, mode: 0o755 });
      fs.chmodSync(marrowDir, 0o755);
      fs.writeFileSync(path.join(mcpDir, '.min-version'), '9.9.9\n', { mode: 0o600 });
      const prepLoose = run(c, ['prepare']);
      const modeUnchanged = (fs.lstatSync(marrowDir).mode & 0o777) === 0o755;
      const contentUnchanged = fs.readFileSync(path.join(mcpDir, '.min-version'), 'utf8') === '9.9.9\n';
      result(prepLoose.status === 0 && modeUnchanged && contentUnchanged,
        'unified min-version: non-private ~/.marrow (0755) is ignored for shared floor and never chmodded or overwritten',
        `exit ${prepLoose.status}`);

      const s = setup();
      const sMarrow = path.join(s.home, '.marrow');
      const sRuntime = path.join(sMarrow, 'runtime');
      const sMcp = path.join(sRuntime, 'mcp');
      fs.mkdirSync(sMcp, { recursive: true, mode: 0o700 });
      fs.chmodSync(sMarrow, 0o700);
      fs.chmodSync(sRuntime, 0o700);
      fs.chmodSync(sMcp, 0o700);
      const outside = path.join(s.dir, 'outside-shared-min');
      fs.writeFileSync(outside, '9.9.9\n', { mode: 0o600 });
      const sLink = path.join(sMcp, '.min-version');
      fs.symlinkSync(outside, sLink);
      const prepSym = run(s, ['prepare']);
      result(prepSym.status === 0 && fs.lstatSync(sLink).isSymbolicLink() && fs.readFileSync(outside, 'utf8') === '9.9.9\n',
        'unified min-version: symlinked ~/.marrow/runtime/mcp/.min-version is never followed or overwritten',
        `exit ${prepSym.status}`);
    }
  }

  async function finish() {
    try {
      await main();
      const canary = netGuard.canaryRow(work);
      result(canary.ok, 'NET canary: a child under the shared guard is refused on a public-looking name, IP literals, a mapped address, a decimal form and a look-alike, one tagged line each, and loopback is left alone', canary.detail);
      const attempts = (() => { try { return netGuard.assertNoAttempts([NPM.log]); } catch (error) { return String(error.message); } })();
      result(attempts === 0, 'NET no program this tool started reached a non-loopback host: the network guard log holds 0 attempts', String(attempts));
    } finally {
      if (POSIX) spawnSync('chmod', ['-R', 'u+rwX', work], { stdio: 'ignore' });
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  return { finish };
}

module.exports = { start };

if (require.main === module) {
  const host = process.argv[2] === 'cursor' ? 'cursor' : 'claude';
  let pass = 0;
  let fail = 0;
  start({
    host,
    repo: path.resolve(__dirname, '..'),
    result: (ok, name, detail) => {
      if (ok) pass += 1; else fail += 1;
      process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}\n`);
    },
  }).finish().then(() => {
    process.stdout.write(`RESULT pass=${pass} fail=${fail}\n`);
    process.exit(fail ? 1 : 0);
  });
}
