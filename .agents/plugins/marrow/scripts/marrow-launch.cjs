#!/usr/bin/env node
'use strict';
// Antigravity CLI (agy) runtime launcher for Marrow.
// Starts one pinned @getmarrow/mcp entrypoint for Antigravity hooks, or the MCP server when the
// explicit `mcp` argument is given (no argument at all refuses).
//
// Only a cryptographically verified copy ever runs — never raw `npx`, never from workspace cwd:
//   1. an already-verified cached runtime in ~/.marrow/runtime/mcp/<version> (>= max(pin, .min-version))
//      whose files match its .verified manifest_sha256 byte for byte (advancing .min-version and
//      safely pruning strictly older cached versions and stale leftovers);
//   2. node_modules bundled in this plugin whose files match scripts/mcp-manifest.json byte for byte;
//   3. otherwise a private copy in ~/.marrow/antigravity-plugin/mcp-<ver>-<hash>, installed once
//      with isolated `npm ci --ignore-scripts` from package-lock.json (blank user/global npmrc,
//      pinned registry https://registry.npmjs.org/, stripped env, outside workspace cwd) and verified
//      byte for byte against scripts/mcp-manifest.json.
// Only `mcp` and `prepare` install the private copy. Tool hooks never run npm: when no verified
// copy can be loaded, antigravity-pre-action-hook fails closed immediately and other hooks exit 1.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const POSIX = process.platform !== 'win32';
const PRE_ACTION = 'antigravity-pre-action-hook';
const PREPARE = 'prepare';
const MCP_MODE = 'mcp';
const INSTALLERS = new Set([MCP_MODE, PREPARE]);
const ENTRYPOINTS = new Set([
  MCP_MODE,
  PREPARE,
  'antigravity-pre-action-hook',
  'antigravity-hook',
  'antigravity-session-hook',
]);
const RUNTIME_SCHEMA = 'marrow-mcp-runtime.v2';
const MIN_VERSION_FILE = '.min-version';
const MCP_COPY_RE = /^mcp-[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]+$/;
const MCP_LEFTOVER_RE = /^mcp-[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]+\.(?:stage-|lock\.old-)[^/\\]+$/;
const MCP_OLD_LOCK_RE = /^mcp-[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]+\.lock$/;
const MIN_VERSION_TMP_RE = /^\.min-version\.tmp-[^/\\]+$/;
const OWNER_FILE = /^owner\.(\d{1,6})$/;
const NPM_TIMEOUT_MS = 120000;
const LOCK_WAIT_MS = 150000;
const LOCK_STALE_MS = NPM_TIMEOUT_MS + 15000;
const STALE_ARTIFACT_MS = 300000;
const NODE_MIN = 18;
const PINNED_REGISTRY = 'https://registry.npmjs.org/';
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

const args = process.argv.slice(2);

function fail(reason) {
  if (args[0] === PRE_ACTION) {
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason })}\n`);
    process.exitCode = 0;
    return;
  }
  process.stderr.write(`${reason}\n`);
  process.exitCode = 1;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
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

function privateDir(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && owned(stat) && (!POSIX || (stat.mode & 0o077) === 0);
  } catch {
    return false;
  }
}

function safeDataDir(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && owned(stat) && (!POSIX || (stat.mode & 0o002) === 0);
  } catch {
    return false;
  }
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

function byName(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listFiles(base, relative) {
  const out = [];
  for (const name of fs.readdirSync(path.join(base, relative)).sort(byName)) {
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

function verifiedEntry(manifest, base) {
  try {
    const stat = fs.lstatSync(base);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || (POSIX && (stat.mode & 0o002) !== 0)) return null;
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

function sharedRuntimeChain() {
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

function pluginDataDir() {
  try {
    const home = os.homedir();
    if (!home || !path.isAbsolute(home)) return null;
    return path.join(home, '.marrow', 'antigravity-plugin');
  } catch {
    return null;
  }
}

function readMinVersionFile(dir, strictPrivate) {
  if (strictPrivate ? !privateDir(dir) : !safeDataDir(dir)) return null;
  try {
    const file = path.join(dir, MIN_VERSION_FILE);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || !owned(stat) || stat.size > 64) return null;
    if (POSIX && (stat.mode & (strictPrivate ? 0o077 : 0o002)) !== 0) return null;
    const value = fs.readFileSync(file, 'utf8').trim();
    return VERSION_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

function readSharedMinVersion() {
  const chain = sharedRuntimeChain();
  if (!chain || !chain.every((dir) => privateDir(dir))) return null;
  return readMinVersionFile(chain[2], true);
}

function readEffectiveMinVersion(data) {
  return maxSemver(data ? readMinVersionFile(data, false) : null, readSharedMinVersion());
}

function ensureSharedRuntimeDir() {
  const chain = sharedRuntimeChain();
  if (!chain) return null;
  for (const dir of chain) {
    let exists = false;
    try {
      fs.lstatSync(dir);
      exists = true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return null;
    }
    if (!exists) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
        if (POSIX) fs.chmodSync(dir, 0o700);
      } catch (err) {
        if (!err || err.code !== 'EEXIST') return null;
      }
    }
    if (!privateDir(dir)) return null;
  }
  return chain[2];
}

function writeMinVersionFile(dir, version, current) {
  if (!VERSION_RE.test(String(version))) return;
  try {
    if (current && compareSemver(current, version) >= 0) return;
    const target = path.join(dir, MIN_VERSION_FILE);
    try {
      const existing = fs.lstatSync(target);
      if (!existing.isFile() || existing.isSymbolicLink() || !owned(existing)) return;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return;
    }
    const tmp = path.join(dir, `${MIN_VERSION_FILE}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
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

function verifyCachedVersion(root, version) {
  const dir = path.join(root, version);
  if (!privateDir(dir)) return null;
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
  const chain = sharedRuntimeChain();
  if (!chain || chain[2] !== root || !chain.every((dir) => privateDir(dir))) return;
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

function sharedRuntimeCopy(manifest, effectiveMin) {
  const floor = maxSemver(manifest.mcp.version, effectiveMin);
  const chain = sharedRuntimeChain();
  if (!chain || !chain.every((dir) => privateDir(dir))) return null;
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
      writeMinVersionFile(root, verified.version, readSharedMinVersion());
      pruneOlderCachedVersions(root, verified.version);
      return verified;
    }
  }
  return null;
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
      // try next
    }
  }
  return POSIX ? { file: 'npm', prefix: [] } : null;
}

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
    fs.rmSync(target, POSIX ? { recursive: true, force: true } : { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  } catch {
    // best effort
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const TRANSIENT_RENAME = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRIES = 6;
function renameDir(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      if (POSIX || attempt >= RENAME_RETRIES || !error || !TRANSIENT_RENAME.has(error.code) || fs.existsSync(to)) throw error;
      sleep(100 * (attempt + 1));
    }
  }
}

function installCopy(data, id, manifest) {
  const npm = npmCommand();
  if (!npm) return 'npm';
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
    if (result.error) return result.error.code === 'ETIMEDOUT' ? 'timeout' : 'npm';
    if (result.status !== 0) return result.status === null ? 'copy' : 'network';
    if (!verifiedEntry(manifest, path.join(stage, 'node_modules'))) return 'mismatch';
    const final = path.join(data, id);
    try {
      renameDir(stage, final);
    } catch {
      return privateDir(final) && verifiedEntry(manifest, path.join(final, 'node_modules')) ? '' : 'copy';
    }
    return '';
  } catch {
    return 'copy';
  } finally {
    removeQuietly(stage);
  }
}

function ownerGone(owner) {
  if (!owner || owner.host !== os.hostname()) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return Boolean(error) && error.code === 'ESRCH';
  }
}

function lockState(lock) {
  let stat;
  try {
    stat = fs.lstatSync(lock);
  } catch {
    return { gone: true };
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat)) return { dir: false, mtime: stat.mtimeMs };
  let gen = 0;
  try {
    for (const name of fs.readdirSync(lock)) {
      const match = OWNER_FILE.exec(name);
      if (match && Number(match[1]) > gen) gen = Number(match[1]);
    }
  } catch {
    return { dir: false, mtime: stat.mtimeMs };
  }
  if (gen === 0) return { dir: true, gen, owner: null, mtime: stat.mtimeMs };
  try {
    const file = path.join(lock, `owner.${gen}`);
    const info = fs.lstatSync(file);
    let owner = null;
    if (info.isFile() && !info.isSymbolicLink() && owned(info) && info.size <= 512) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
        && typeof parsed.host === 'string' && typeof parsed.token === 'string') owner = parsed;
    }
    return { dir: true, gen, owner, mtime: info.mtimeMs };
  } catch {
    return { dir: true, gen, owner: null, mtime: stat.mtimeMs };
  }
}

function writeOwner(lock, gen) {
  const token = crypto.randomBytes(16).toString('hex');
  const temp = path.join(lock, `owner.tmp-${process.pid}-${token.slice(0, 8)}`);
  try {
    fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, host: os.hostname(), token, created: Date.now() }), { flag: 'wx', mode: 0o600 });
    fs.linkSync(temp, path.join(lock, `owner.${gen}`));
    return token;
  } catch {
    return '';
  } finally {
    try { fs.unlinkSync(temp); } catch { /* already gone */ }
  }
}

function claimLock(data, id, lock) {
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
    return writeOwner(lock, 1) || '';
  } catch (error) {
    if (!error || error.code !== 'EEXIST') return 'folder';
  }
  const state = lockState(lock);
  if (state.gone) return '';
  const stale = Date.now() - state.mtime > LOCK_STALE_MS || (state.dir && ownerGone(state.owner));
  if (!stale) return '';
  if (state.dir) return state.gen < 999999 ? writeOwner(lock, state.gen + 1) : '';
  const aside = path.join(data, `${id}.lock.old-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.renameSync(lock, aside);
    removeQuietly(aside);
  } catch {
    // another start won
  }
  return '';
}

function releaseLock(lock, token) {
  const state = lockState(lock);
  if (state.dir && state.owner && state.owner.token === token) removeQuietly(lock);
}

function sweep(data) {
  if (!safeDataDir(data)) return;
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(data)) {
      if (!MCP_LEFTOVER_RE.test(name)) continue;
      const target = path.join(data, name);
      let stat;
      try { stat = fs.lstatSync(target); } catch { continue; }
      if (stat.isDirectory() && !stat.isSymbolicLink() && owned(stat) && now - stat.mtimeMs > LOCK_STALE_MS) removeQuietly(target);
    }
  } catch {
    // best effort
  }
}

function pruneOldCopies(data, id) {
  if (!safeDataDir(data)) return;
  try {
    const now = Date.now();
    const activeLock = `${id}.lock`;
    for (const name of fs.readdirSync(data)) {
      if (name === id || name === activeLock || name === MIN_VERSION_FILE) continue;
      const target = path.join(data, name);
      let stat;
      try { stat = fs.lstatSync(target); } catch { continue; }
      if (stat.isSymbolicLink() || !owned(stat)) continue;
      if (MCP_COPY_RE.test(name)) {
        if (stat.isDirectory()) removeQuietly(target);
        continue;
      }
      if (MCP_LEFTOVER_RE.test(name) || MCP_OLD_LOCK_RE.test(name)) {
        if (stat.isDirectory() && now - stat.mtimeMs > LOCK_STALE_MS) removeQuietly(target);
        continue;
      }
      if (MIN_VERSION_TMP_RE.test(name) && stat.isFile() && now - stat.mtimeMs > LOCK_STALE_MS) {
        try { fs.unlinkSync(target); } catch { /* best effort */ }
      }
    }
  } catch {
    // best effort
  }
}

function finalizeVerifiedCopy(data, id, version) {
  if (data && safeDataDir(data)) {
    writeMinVersionFile(data, version, readMinVersionFile(data, false));
    if (id) pruneOldCopies(data, id);
  }
  const shared = ensureSharedRuntimeDir();
  if (shared) writeMinVersionFile(shared, version, readSharedMinVersion());
}

function dataCopy(manifest, install) {
  const data = pluginDataDir();
  if (!data) return { why: install ? 'folder' : 'idle' };
  const minVersion = readEffectiveMinVersion(data);
  if (minVersion && compareSemver(manifest.mcp.version, minVersion) < 0) return { why: 'downgrade', minVersion };
  const id = `mcp-${manifest.mcp.version}-${manifest.sha256.slice(0, 16)}`;
  const dir = path.join(data, id);
  const check = () => (privateDir(dir) ? verifiedEntry(manifest, path.join(dir, 'node_modules')) : null);
  let entry = check();
  if (entry) {
    finalizeVerifiedCopy(data, id, manifest.mcp.version);
    return { entry };
  }
  if (!install) return { why: 'idle' };
  try {
    const marrowDir = path.dirname(data);
    fs.mkdirSync(marrowDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(data);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || (POSIX && (stat.mode & 0o002) !== 0)) return { why: 'folder' };
  } catch {
    return { why: 'folder' };
  }
  const lock = path.join(data, `${id}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    const token = claimLock(data, id, lock);
    if (token === 'folder') return { why: 'folder' };
    if (!token) {
      sleep(250);
      const latestMin = readEffectiveMinVersion(data);
      if (latestMin && compareSemver(manifest.mcp.version, latestMin) < 0) return { why: 'downgrade', minVersion: latestMin };
      entry = check();
      if (entry) {
        finalizeVerifiedCopy(data, id, manifest.mcp.version);
        return { entry };
      }
      continue;
    }
    try {
      const latestMin = readEffectiveMinVersion(data);
      if (latestMin && compareSemver(manifest.mcp.version, latestMin) < 0) return { why: 'downgrade', minVersion: latestMin };
      entry = check();
      if (entry) {
        finalizeVerifiedCopy(data, id, manifest.mcp.version);
        return { entry };
      }
      sweep(data);
      removeQuietly(dir);
      const why = installCopy(data, id, manifest);
      if (why) return { why };
      entry = check();
      if (!entry) return { why: 'mismatch' };
      const postMin = readEffectiveMinVersion(data);
      if (postMin && compareSemver(manifest.mcp.version, postMin) < 0) {
        removeQuietly(dir);
        return { why: 'downgrade', minVersion: postMin };
      }
      finalizeVerifiedCopy(data, id, manifest.mcp.version);
      return { entry };
    } finally {
      releaseLock(lock, token);
    }
  }
  return { why: 'lock' };
}

function failReason(why, manifest, minVersion) {
  if (why === 'downgrade') {
    return `Marrow plugin: @getmarrow/mcp@${manifest.mcp.version} is older than the minimum version (${minVersion}) recorded for this machine. Update Marrow before continuing.`;
  }
  if (why === 'idle') {
    return 'Marrow plugin: the pinned @getmarrow/mcp runtime is not installed yet; action held until Marrow verifies and installs it.';
  }
  if (why === 'mismatch') {
    return 'Marrow plugin: the installed copy of the pinned @getmarrow/mcp does not match its SHA-256 manifest; action held.';
  }
  if (why === 'npm') {
    return `Marrow plugin: npm was not found or could not be started (Node.js ${NODE_MIN}+ with npm is required).`;
  }
  if (why === 'folder') {
    return 'Marrow plugin: the Marrow plugin data folder is missing, not owned by this user, or open to other users.';
  }
  if (why === 'timeout') {
    return `Marrow plugin: installing the pinned @getmarrow/mcp with npm took longer than ${NPM_TIMEOUT_MS / 1000} seconds.`;
  }
  if (why === 'lock') {
    return `Marrow plugin: another Marrow start was still installing the pinned @getmarrow/mcp after ${LOCK_WAIT_MS / 1000} seconds.`;
  }
  return 'Marrow plugin: could not load a verified copy of the pinned @getmarrow/mcp; action held.';
}

function main() {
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
  const nodeMajor = Number.parseInt(process.versions.node, 10);
  if (!(nodeMajor >= NODE_MIN)) {
    return fail(`Marrow plugin: Node.js ${NODE_MIN}+ is required (found ${process.version}).`);
  }
  const manifest = loadManifest();
  if (!manifest) {
    return fail('Marrow plugin: its pinned @getmarrow/mcp manifest is missing or does not match package.json.');
  }

  const data = pluginDataDir();
  const minVersion = readEffectiveMinVersion(data);

  // 1. Prefer the highest verified cached runtime under ~/.marrow/runtime/mcp/ (>= max(pin, .min-version)).
  const cached = sharedRuntimeCopy(manifest, minVersion);
  if (cached) {
    if (data && safeDataDir(data)) writeMinVersionFile(data, cached.version, readMinVersionFile(data, false));
    if (args[0] === PREPARE) return;
    process.env.MARROW_CLIENT = process.env.MARROW_CLIENT || 'antigravity';
    process.argv = [process.argv[0], cached.bin, ...(args[0] === MCP_MODE ? [] : args)];
    require(cached.bin);
    return;
  }

  // 2. Enforce zero-rollback floor before falling back to bundled or plugin-data pinned copies.
  if (minVersion && compareSemver(manifest.mcp.version, minVersion) < 0) {
    return fail(failReason('downgrade', manifest, minVersion));
  }

  // 3. Check bundled plugin node_modules or private plugin data copy (installing only for mcp/prepare).
  const install = INSTALLERS.has(args[0]);
  let entry = verifiedEntry(manifest, path.join(ROOT, 'node_modules'));
  if (entry) {
    finalizeVerifiedCopy(data, `mcp-${manifest.mcp.version}-${manifest.sha256.slice(0, 16)}`, manifest.mcp.version);
  } else {
    const copy = dataCopy(manifest, install);
    if (!copy.entry) return fail(failReason(copy.why, manifest, copy.minVersion || minVersion));
    entry = copy.entry;
  }

  if (args[0] === PREPARE) return;
  process.env.MARROW_CLIENT = process.env.MARROW_CLIENT || 'antigravity';
  process.argv = [process.argv[0], entry, ...(args[0] === MCP_MODE ? [] : args)];
  require(entry);
}

main();
