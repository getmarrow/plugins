'use strict';
// Codex launcher. Starts one pinned @getmarrow/mcp entrypoint for this plugin's hooks, or the MCP
// server when the explicit `mcp` argument is given (no argument at all refuses). It adds no policy: every decision comes from the same Codex
// entrypoints that `npx @getmarrow/install` writes into .codex/hooks.json.
//
// Only a copy whose files match mcp-manifest.json byte for byte ever runs:
//   1. node_modules in this plugin, if present;
//   2. an already-verified copy in ~/.marrow/runtime/mcp/<version>/node_modules (read-only reuse);
//   3. otherwise a private copy in the plugin data directory (${PLUGIN_DATA}), installed once with
//      `npm ci` from the same lockfile (install scripts off, outside the project directory) and
//      checked against the manifest.
// Only `prepare` (the SessionStart hook) and the MCP server install that copy. The tool hooks have a
// 5-second limit, so they never install: they only look for a verified copy.
// Nothing resolves a version at run time and nothing runs from the project's node_modules.
// When no verified copy can be loaded, the pre-action hook holds the tool call (fail closed) and
// the other entrypoints exit with a non-blocking error.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const POSIX = process.platform !== 'win32';
const PRE_ACTION = 'codex-pre-action-hook';
const PREPARE = 'prepare';
const MCP_MODE = 'mcp';
const ENTRYPOINTS = new Set([
  MCP_MODE,
  PREPARE,
  'codex-context-hook',
  'codex-pre-action-hook',
  'codex-hook',
  'codex-session-hook',
]);
const NPM_TIMEOUT_MS = 120000;
const LOCK_WAIT_MS = 150000;
const LOCK_STALE_MS = 120000;
const MIN_NODE_MAJOR = 18;

const args = process.argv.slice(2);

function fail(reason) {
  const fix = 'Reconnect to the network and start a new Codex session so the plugin can install it, '
    + 'or ask the owner to reinstall the plugin: codex plugin remove marrow@getmarrow, then codex plugin add marrow@getmarrow.';
  if (args[0] === PRE_ACTION) {
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Marrow plugin: ${reason} The action is held until Marrow can start. ${fix}`,
      },
    })}\n`);
    process.exitCode = 0;
    return;
  }
  process.stderr.write(`Marrow plugin: ${reason} ${fix}\n`);
  process.exitCode = 1;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadManifest() {
  try {
    const pin = readJson(path.join(ROOT, 'package.json')).dependencies['@getmarrow/mcp'];
    const manifest = readJson(path.join(__dirname, 'mcp-manifest.json'));
    const ok = VERSION_RE.test(String(pin))
      && manifest.schema === 'marrow-plugin-mcp-manifest.v1'
      && manifest.mcp && manifest.mcp.version === pin
      && /^[0-9a-f]{64}$/.test(String(manifest.sha256))
      && Array.isArray(manifest.files)
      && typeof manifest.bin === 'string'
      && manifest.files.includes(manifest.bin);
    return ok ? manifest : null;
  } catch {
    return null;
  }
}

function owned(stat) {
  return !POSIX || typeof process.getuid !== 'function' || stat.uid === process.getuid();
}

// Package files as sorted relative paths. npm's own lock copy and .bin links are not package files.
// Anything that is not a plain file or directory (links, FIFOs, sockets, devices) and anything
// writable by every user rejects the whole copy.
function listFiles(base, relative) {
  const out = [];
  const entries = fs.readdirSync(path.join(base, relative))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of entries) {
    const rel = relative ? `${relative}/${name}` : name;
    if (rel === '.bin' || rel === '.package-lock.json') continue;
    const stat = fs.lstatSync(path.join(base, rel));
    if (POSIX && (stat.mode & 0o002) !== 0) throw new Error('writable');
    if (stat.isDirectory()) out.push(...listFiles(base, rel));
    else if (stat.isFile()) out.push(rel);
    else throw new Error('type');
  }
  return out;
}

// Returns the entry file when `base` (a node_modules directory) matches the manifest exactly.
function verifiedEntry(manifest, base) {
  try {
    const stat = fs.lstatSync(base);
    if (!stat.isDirectory() || !owned(stat) || (POSIX && (stat.mode & 0o002) !== 0)) return null;
    const files = listFiles(base, '');
    if (JSON.stringify(files) !== JSON.stringify(manifest.files)) return null;
    const hash = crypto.createHash('sha256');
    for (const file of files) {
      hash.update(file);
      hash.update('\0');
      hash.update(fs.readFileSync(path.join(base, file)));
      hash.update('\0');
    }
    return hash.digest('hex') === manifest.sha256 ? path.join(base, manifest.bin) : null;
  } catch {
    return null;
  }
}

// A directory this plugin owns: real directory, this user's, closed to group and others.
function privateDir(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && owned(stat) && (!POSIX || (stat.mode & 0o077) === 0);
  } catch {
    return false;
  }
}

function sharedRuntimeCopy(manifest) {
  try {
    const home = os.homedir();
    if (!home) return null;
    const base = path.join(home, '.marrow', 'runtime', 'mcp', manifest.mcp.version);
    if (!privateDir(base)) return null;
    return verifiedEntry(manifest, path.join(base, 'node_modules'));
  } catch {
    return null;
  }
}

function npmCommand() {
  const bin = path.dirname(process.execPath);
  const candidates = POSIX
    ? [path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '/usr/share/nodejs/npm/bin/npm-cli.js']
    : [path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const cli of candidates) {
    try {
      if (fs.statSync(cli).isFile()) return { file: process.execPath, prefix: [cli] };
    } catch {
      // try the next location
    }
  }
  // POSIX PATH lookup never searches the current directory unless PATH asks for it; no shell.
  return POSIX ? { file: 'npm', prefix: [] } : null;
}

const NPM_STRIP_EXACT = new Set([
  'node_options',
  'node_path',
  'node_auth_token',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'proxy',
  'node_extra_ca_certs',
  'node_tls_reject_unauthorized',
  'node_use_env_proxy',
  'ssl_cert_file',
  'ssl_cert_dir',
  'openssl_conf',
  'openssl_modules',
  'npm_token',
]);
const NPM_STRIP_RE = /^(?:npm_config_|npm_lifecycle_|npm_package_|npm_command$|npm_execpath$|npm_node_execpath$|marrow_)/i;
const PINNED_REGISTRY = 'https://registry.npmjs.org/';

function npmEnv() {
  const clean = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (NPM_STRIP_EXACT.has(key.toLowerCase()) || NPM_STRIP_RE.test(key)) continue;
    clean[key] = value;
  }
  clean.npm_config_ignore_scripts = 'true';
  clean.npm_config_update_notifier = 'false';
  clean.npm_config_audit = 'false';
  clean.npm_config_fund = 'false';
  return clean;
}

function removeQuietly(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // a leftover directory is removed by the next successful install
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ownerGone(lock) {
  try {
    const raw = fs.readFileSync(path.join(lock, 'owner'), 'utf8').trim();
    const pid = Number(raw.split(':')[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return Boolean(err && err.code === 'ESRCH');
    }
  } catch {
    return false;
  }
}

function releaseLock(lock, token) {
  try {
    const raw = fs.readFileSync(path.join(lock, 'owner'), 'utf8').trim();
    if (raw === `${process.pid}:${token}`) removeQuietly(lock);
  } catch {
    // lock already gone or replaced by another owner
  }
}

function installCopy(data, id, manifest) {
  const npm = npmCommand();
  if (!npm) return false;
  const stage = path.join(data, `${id}.stage-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const npmrcDir = path.join(stage, '.npmrc-empty');
  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    fs.mkdirSync(npmrcDir, { mode: 0o700 });
    const blankUser = path.join(npmrcDir, 'user');
    const blankGlobal = path.join(npmrcDir, 'global');
    fs.writeFileSync(blankUser, '', { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(blankGlobal, '', { mode: 0o600, flag: 'wx' });
    for (const file of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(ROOT, file), path.join(stage, file));
    }
    const { spawnSync } = require('child_process');
    const result = spawnSync(npm.file, [...npm.prefix, 'ci', '--ignore-scripts', '--no-bin-links', '--omit=dev',
      '--no-audit', '--no-fund', '--loglevel=error', `--registry=${PINNED_REGISTRY}`,
      `--userconfig=${blankUser}`, `--globalconfig=${blankGlobal}`], {
      cwd: stage,
      env: npmEnv(),
      stdio: 'ignore',
      timeout: NPM_TIMEOUT_MS,
      windowsHide: true,
    });
    removeQuietly(npmrcDir);
    if (result.status !== 0 || !verifiedEntry(manifest, path.join(stage, 'node_modules'))) return false;
    fs.renameSync(stage, path.join(data, id));
    return true;
  } catch {
    return false;
  } finally {
    removeQuietly(stage);
  }
}

// The plugin data directory. Codex sets PLUGIN_DATA (and CLAUDE_PLUGIN_DATA) for plugin hooks only;
// a plugin MCP server gets no path variables, so it uses the same directory Codex gives the hooks:
// <codex home>/plugins/data/<plugin>-<marketplace> for a copy cached at
// <codex home>/plugins/cache/<marketplace>/<plugin>/<version>. Any other layout has no data directory.
function dataDir() {
  const given = process.env.PLUGIN_DATA || process.env.CLAUDE_PLUGIN_DATA;
  if (given) return path.isAbsolute(given) ? given : null;
  const plugin = path.dirname(ROOT);
  const marketplace = path.dirname(plugin);
  const cache = path.dirname(marketplace);
  if (path.basename(cache) !== 'cache' || path.basename(path.dirname(cache)) !== 'plugins') return null;
  return path.join(path.dirname(cache), 'data', `${path.basename(plugin)}-${path.basename(marketplace)}`);
}

// One-time install into the plugin data directory; concurrent starts wait on a lock directory.
// Without `install`, only an already verified copy is used.
function dataCopy(manifest, install) {
  const data = dataDir();
  if (!data || !path.isAbsolute(data)) return null;
  const id = `mcp-${manifest.mcp.version}-${manifest.sha256.slice(0, 16)}`;
  const dir = path.join(data, id);
  const check = () => (privateDir(dir) ? verifiedEntry(manifest, path.join(dir, 'node_modules')) : null);
  let entry = check();
  if (entry || !install) return entry;
  try {
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(data);
    if (!stat.isDirectory() || !owned(stat) || (POSIX && (stat.mode & 0o002) !== 0)) return null;
  } catch {
    return null;
  }
  const lock = path.join(data, `${id}.lock`);
  const token = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, 'owner'), `${process.pid}:${token}\n`, { mode: 0o600 });
    } catch {
      try {
        const lstat = fs.lstatSync(lock);
        const ageMs = Date.now() - lstat.mtimeMs;
        if (!lstat.isDirectory() || ageMs > LOCK_STALE_MS || (ageMs > 2000 && ownerGone(lock))) {
          removeQuietly(lock);
        }
      } catch {
        // lock released meanwhile
      }
      sleep(250);
      entry = check();
      if (entry) return entry;
      continue;
    }
    try {
      entry = check();
      if (entry) return entry;
      removeQuietly(dir);
      return installCopy(data, id, manifest) ? check() : null;
    } finally {
      releaseLock(lock, token);
    }
  }
  return null;
}

function main() {
  const major = Number(String(process.versions.node || '').split('.')[0]);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    return fail(`Node.js ${MIN_NODE_MAJOR}+ is required (found ${process.version}).`);
  }
  if (args.length === 0) {
    process.stderr.write('Marrow plugin: no entrypoint given (the MCP server needs the explicit "mcp" argument). Nothing was started.\n');
    process.exitCode = 2;
    return;
  }
  if (args.length > 1 || !ENTRYPOINTS.has(args[0])) {
    process.stderr.write('Marrow plugin: unknown entrypoint.\n');
    process.exitCode = 1;
    return;
  }
  const manifest = loadManifest();
  if (!manifest) return fail('its pinned @getmarrow/mcp manifest is missing or does not match package.json.');
  const install = args[0] === MCP_MODE || args[0] === PREPARE;
  const entry = verifiedEntry(manifest, path.join(ROOT, 'node_modules'))
    || sharedRuntimeCopy(manifest)
    || dataCopy(manifest, install);
  if (!entry) return fail('could not load a verified copy of the pinned @getmarrow/mcp.');
  if (args[0] === PREPARE) return;
  process.argv = [process.argv[0], entry, ...(args[0] === MCP_MODE ? [] : args)];
  require(entry);
}

main();
