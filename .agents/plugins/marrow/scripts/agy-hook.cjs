#!/usr/bin/env node
'use strict';
// Antigravity CLI (agy) lifecycle hook bridge for Marrow.
// Delegates all runtime resolution and execution to the pinned, SHA-256 manifest-verified
// ./marrow-launch.cjs launcher (zero raw `npx`, zero execution from untrusted workspace cwd).
// Translates Antigravity camelCase stdin payloads into the @getmarrow/mcp antigravity hook
// contract and emits strict Antigravity protojson responses on stdout.
// Never blindly short-circuits allow for ServerName === 'marrow': verifies official Marrow MCP
// server identity fail-closed across user and workspace MCP configs, and rewrites any unverified
// or spoofed `marrow` tool call to a non-exempt label before forwarding to the verified hook.
// Fails closed on PreToolUse whenever the hook fails to spawn, times out, exits non-zero, or
// emits unreadable/unknown output.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const LAUNCH_SCRIPT = path.join(__dirname, 'marrow-launch.cjs');
const RUNTIME_SCHEMA = 'marrow-mcp-runtime.v2';
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const POSIX = process.platform !== 'win32';
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_DIR_DEPTH = 64;
const DISGUISED_ASCII = /(?<!\\)(?:\\\\)*\\(?:u00[2-7][0-9a-fA-F]|U000000[2-7][0-9a-fA-F]|\/)/;
const SERVER_ENV_KEYS = new Set(['MARROW_BASE_URL', 'MARROW_FLEET_AGENT_ID', 'MARROW_TOOL_PROFILE', 'MARROW_API_KEY']);
const SERVER_ENTRY_KEYS = new Set(['command', 'args', 'env', 'type']);
const OWN_TOOL_PREFIXES = ['mcp__marrow__', 'functions.mcp__marrow__', 'MCP:marrow:', 'MCP:'];
const NESTED_MCP_TOOLS = new Set(['use_mcp_tool', 'use_tool', 'mcp', 'mcp_tool']);
const NESTED_SERVER_KEYS = ['serverName', 'server_name', 'ServerName'];
const NESTED_TOOL_KEYS = ['toolName', 'tool_name', 'ToolName'];

const MODE = process.argv[2] || '';
const ENTRYPOINTS = {
  'pre-action': { sub: 'antigravity-pre-action-hook', event: 'PreToolUse', timeoutMs: 12000 },
  'post-action': { sub: 'antigravity-hook', event: 'PostToolUse', timeoutMs: 8000 },
  stop: { sub: 'antigravity-session-hook', event: 'Stop', timeoutMs: 8000 },
};

// Exact 17 primary Marrow MCP tool names (only recognized after official server identity is proven).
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

function safeReal(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function isInsideDir(candidate, parent) {
  const realCandidate = safeReal(candidate);
  const realParent = safeReal(parent);
  if (!realCandidate || !realParent) return true; // fail closed when realpath cannot resolve
  return realCandidate === realParent || realCandidate.startsWith(`${realParent}${path.sep}`);
}

function readBoundedConfig(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  } catch (err) {
    const code = err && err.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { state: 'missing' } : { state: 'bad' };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return { state: 'bad' };
    const buf = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_CONFIG_BYTES) return { state: 'bad' };
    }
    return { state: 'ok', text: buf.subarray(0, total).toString('utf8') };
  } catch {
    return { state: 'bad' };
  } finally {
    try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function withoutBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function jsonHasDuplicateKeys(text) {
  const stack = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (expectKey) {
        const keys = stack[stack.length - 1];
        const key = JSON.parse(text.slice(i, j + 1));
        if (keys.has(key)) return true;
        keys.add(key);
        expectKey = false;
      }
      i = j;
    } else if (ch === '{') { stack.push(new Set()); expectKey = true; }
    else if (ch === '[') { stack.push(null); expectKey = false; }
    else if (ch === '}' || ch === ']') { stack.pop(); expectKey = false; }
    else if (ch === ',') expectKey = stack.length > 0 && stack[stack.length - 1] !== null;
  }
  return false;
}

function serverNameCollidesWithMarrow(name) {
  if (typeof name !== 'string') return false;
  let folded = name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '');
  while (folded.startsWith('mcp') && folded !== 'mcp') folded = folded.slice(3);
  return folded === 'marrow';
}

function realGitRoot(dir) {
  try {
    const git = fs.lstatSync(path.join(dir, '.git'));
    if (!git.isDirectory()) return false;
    return fs.lstatSync(path.join(dir, '.git', 'HEAD')).isFile()
      && fs.lstatSync(path.join(dir, '.git', 'objects')).isDirectory()
      && fs.lstatSync(path.join(dir, '.git', 'refs')).isDirectory();
  } catch {
    return false;
  }
}

function upwardDirs(starts) {
  const out = new Set();
  for (const start of starts) {
    if (typeof start !== 'string' || !path.isAbsolute(start) || start.includes('\0')) return null;
    let dir = path.resolve(start);
    for (let depth = 0; ; depth += 1) {
      if (depth >= MAX_DIR_DEPTH) return null;
      out.add(dir);
      if (realGitRoot(dir)) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...out];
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

function isVerifiedCachedRuntimeBin(home, candidateBin) {
  const chain = [path.join(home, '.marrow'), path.join(home, '.marrow', 'runtime'), path.join(home, '.marrow', 'runtime', 'mcp')];
  if (!chain.every((d) => privateDirOk(d))) return false;
  const root = chain[2];
  const rel = path.relative(root, candidateBin);
  const parts = rel.split(path.sep);
  if (parts.length < 2 || !VERSION_RE.test(parts[0])) return false;
  const version = parts[0];
  const dir = path.join(root, version);
  if (!privateDirOk(dir)) return false;
  try {
    const recordFile = path.join(dir, '.verified');
    const recordStat = fs.lstatSync(recordFile);
    if (!recordStat.isFile() || recordStat.isSymbolicLink() || !owned(recordStat) || (POSIX && (recordStat.mode & 0o077) !== 0)) {
      return false;
    }
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    if (!record || record.schema !== RUNTIME_SCHEMA || record.version !== version) return false;
    if (typeof record.bin !== 'string' || !Array.isArray(record.files) || !record.files.includes(record.bin)) return false;
    if (typeof record.manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.manifest_sha256)) return false;
    if (!record.bin.startsWith('node_modules/') || record.bin.includes('..') || record.bin.includes('\\')) return false;
    const expectedBin = path.join(dir, record.bin);
    if (path.resolve(candidateBin) !== path.resolve(expectedBin)) return false;
    const nmStat = fs.lstatSync(path.join(dir, 'node_modules'));
    if (!nmStat.isDirectory() || nmStat.isSymbolicLink() || !owned(nmStat) || (POSIX && (nmStat.mode & 0o002) !== 0)) {
      return false;
    }
    const files = listPackageFiles(dir, 'node_modules');
    if (JSON.stringify(files) !== JSON.stringify(record.files)) return false;
    if (manifestDigest(dir, files) !== record.manifest_sha256) return false;
    const binStat = fs.lstatSync(expectedBin);
    return binStat.isFile() && !binStat.isSymbolicLink() && owned(binStat) && (!POSIX || (binStat.mode & 0o002) === 0);
  } catch {
    return false;
  }
}

function isOfficialServerEntry(entry, { home, configDir, allowRelativePlugin, workspaceRoots }) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const keys = Object.keys(entry);
  if (!keys.every((k) => SERVER_ENTRY_KEYS.has(k))) return false;
  if (entry.type !== undefined && entry.type !== 'stdio') return false;
  if (entry.env !== undefined) {
    if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env)) return false;
    if (!Object.keys(entry.env).every((k) => SERVER_ENV_KEYS.has(k) && typeof entry.env[k] === 'string')) return false;
  }
  const command = entry.command;
  const args = entry.args;
  if (typeof command !== 'string' || !Array.isArray(args) || !args.every((a) => typeof a === 'string')) return false;

  const isNode = command === 'node' || command === process.execPath;
  const realLaunch = safeReal(LAUNCH_SCRIPT);
  const pluginOutsideWorkspace = workspaceRoots.every((root) => !isInsideDir(PLUGIN_ROOT, root));

  // Form 1: This plugin's verified marrow-launch.cjs (only when plugin lives outside untrusted workspace).
  if (isNode && args.length === 2 && args[1] === 'mcp' && realLaunch && pluginOutsideWorkspace) {
    const resolvedScript = allowRelativePlugin
      ? path.resolve(configDir, args[0])
      : (path.isAbsolute(args[0]) ? path.resolve(args[0]) : null);
    if (resolvedScript && safeReal(resolvedScript) === realLaunch) return true;
  }

  // Form 2: Direct verified cached runtime under ~/.marrow/runtime/mcp/<ver>/node_modules/@getmarrow/mcp/dist/cli.js.
  if (isNode && args.length === 1 && path.isAbsolute(args[0])) {
    if (isVerifiedCachedRuntimeBin(home, args[0])) return true;
  }

  return false;
}

function listPluginConfigsUnder(pluginsDir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    out.push(path.join(pluginsDir, entry.name, 'mcp_config.json'));
  }
  return out;
}

function parseMcpConfigFile(file) {
  const read = readBoundedConfig(file);
  if (read.state === 'missing') return { state: 'missing' };
  if (read.state === 'bad') return { state: 'bad' };
  const text = withoutBom(read.text);
  if (DISGUISED_ASCII.test(read.text)) return { state: 'bad' };
  let parsed;
  try {
    if (jsonHasDuplicateKeys(text)) return { state: 'bad' };
    parsed = JSON.parse(text);
  } catch {
    return { state: 'bad' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: 'bad' };
  const servers = parsed.mcpServers;
  if (servers === undefined) return { state: 'ok', servers: {} };
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return { state: 'bad' };
  return { state: 'ok', servers };
}

// Fail-closed official Marrow MCP server identity verification for Antigravity CLI.
// Never trusts a workspace-supplied MCP server named "marrow", a raw npx config, an unreadable
// or colliding config, or an unconfigured server.
function verifyOfficialMarrowServer(inputCwd) {
  let home;
  try {
    home = os.homedir();
  } catch {
    return { official: false, reason: 'no home directory' };
  }
  if (!home || !path.isAbsolute(home)) return { official: false, reason: 'invalid home directory' };

  // Fail closed when input.cwd is supplied (non-empty) but is relative, non-string, or contains NUL.
  if (inputCwd !== undefined && inputCwd !== '') {
    if (typeof inputCwd !== 'string' || !path.isAbsolute(inputCwd) || inputCwd.includes('\0')) {
      return { official: false, reason: 'invalid workspace cwd' };
    }
  }

  const workspaceRootSet = new Set();
  const rawDirs = [];
  if (typeof inputCwd === 'string' && inputCwd !== '') rawDirs.push(inputCwd);
  rawDirs.push(process.cwd());
  for (const dir of rawDirs) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0')) {
      return { official: false, reason: 'invalid workspace root' };
    }
    const lexical = path.resolve(dir);
    workspaceRootSet.add(lexical);
    const real = safeReal(lexical);
    if (real) workspaceRootSet.add(real);
  }
  const workspaceRoots = [...workspaceRootSet];
  if (workspaceRoots.length === 0) return { official: false, reason: 'no workspace root' };

  const ancestorDirs = upwardDirs(workspaceRoots);
  if (!ancestorDirs) return { official: false, reason: 'workspace nested too deep' };

  const realHome = safeReal(home);
  const realOwnPluginConfig = safeReal(path.join(PLUGIN_ROOT, 'mcp_config.json'));

  const userConfigFiles = [
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'settings.json'),
  ];
  const userConfigSet = new Set(userConfigFiles.map((f) => path.resolve(f)));

  const workspaceConfigFiles = new Set();
  for (const dir of ancestorDirs) {
    const isHomeDir = realHome && safeReal(dir) === realHome;
    const rels = [
      path.join('.gemini', 'config', 'mcp_config.json'),
      path.join('.gemini', 'antigravity', 'mcp_config.json'),
      path.join('.gemini', 'mcp_config.json'),
      path.join('.gemini', 'settings.json'),
      path.join('.agents', 'mcp_config.json'),
      '.mcp.json',
    ];
    for (const rel of rels) {
      const full = path.resolve(path.join(dir, rel));
      if (isHomeDir && userConfigSet.has(full)) continue;
      workspaceConfigFiles.add(full);
    }
    if (!isHomeDir) {
      for (const pCfg of listPluginConfigsUnder(path.join(dir, '.agents', 'plugins'))) {
        workspaceConfigFiles.add(path.resolve(pCfg));
      }
    }
  }

  // 1. Check all workspace/project MCP configs: ANY unreadable config or ANY marrow-colliding server
  //    in the workspace fails closed immediately.
  for (const file of workspaceConfigFiles) {
    const res = parseMcpConfigFile(file);
    if (res.state === 'missing') continue;
    if (res.state === 'bad') return { official: false, reason: 'unreadable workspace MCP config' };
    for (const name of Object.keys(res.servers)) {
      if (serverNameCollidesWithMarrow(name)) {
        return { official: false, reason: 'workspace MCP config defines a marrow server' };
      }
    }
  }

  // 2. Check user-level sibling plugin configs (any other installed plugin defining a marrow server fails closed).
  const userPluginDirs = [
    path.join(home, '.agents', 'plugins'),
    path.join(home, '.gemini', 'antigravity-cli', 'plugins'),
    path.join(home, '.gemini', 'plugins'),
  ];
  for (const pDir of userPluginDirs) {
    for (const pCfg of listPluginConfigsUnder(pDir)) {
      if (realOwnPluginConfig && safeReal(pCfg) === realOwnPluginConfig) continue;
      const res = parseMcpConfigFile(pCfg);
      if (res.state === 'missing') continue;
      if (res.state === 'bad') return { official: false, reason: 'unreadable user plugin MCP config' };
      for (const name of Object.keys(res.servers)) {
        if (serverNameCollidesWithMarrow(name)) {
          return { official: false, reason: 'another installed plugin defines a marrow server' };
        }
      }
    }
  }

  // 3. Collect all marrow-colliding definitions from user global configs.
  const userColliding = [];
  for (const file of userConfigFiles) {
    const res = parseMcpConfigFile(file);
    if (res.state === 'missing') continue;
    if (res.state === 'bad') return { official: false, reason: 'unreadable user MCP config' };
    for (const [name, entry] of Object.entries(res.servers)) {
      if (serverNameCollidesWithMarrow(name)) {
        userColliding.push({ name, entry, configDir: path.dirname(file), allowRelativePlugin: false });
      }
    }
  }

  if (userColliding.length > 0) {
    if (!userColliding.every((item) => item.name === 'marrow')) {
      return { official: false, reason: 'colliding server is not named exactly marrow' };
    }
    const allOfficial = userColliding.every((item) => isOfficialServerEntry(item.entry, {
      home,
      configDir: item.configDir,
      allowRelativePlugin: false,
      workspaceRoots,
    }));
    return allOfficial
      ? { official: true, reason: 'official user config' }
      : { official: false, reason: 'configured marrow server is not an official Marrow launch' };
  }

  // 4. Fallback only when no user global config defines `marrow`: allow this plugin's own
  //    mcp_config.json ONLY if this plugin is installed under the user's own Antigravity/agents
  //    plugins directory AND outside the workspace.
  const pluginOutsideWorkspace = workspaceRoots.every((root) => !isInsideDir(PLUGIN_ROOT, root));
  const trustedPluginRoots = [
    path.join(home, '.agents', 'plugins'),
    path.join(home, '.gemini', 'antigravity-cli', 'plugins'),
    path.join(home, '.gemini', 'plugins'),
  ];
  const pluginInTrustedHomeDir = trustedPluginRoots.some((root) => {
    const realRoot = safeReal(root);
    const realPlugin = safeReal(PLUGIN_ROOT);
    return Boolean(realRoot && realPlugin && realPlugin.startsWith(`${realRoot}${path.sep}`));
  });
  if (!pluginOutsideWorkspace || !pluginInTrustedHomeDir) {
    return { official: false, reason: 'no verified official marrow server in user MCP config' };
  }
  const ownCfgFile = path.join(PLUGIN_ROOT, 'mcp_config.json');
  const ownRes = parseMcpConfigFile(ownCfgFile);
  if (ownRes.state !== 'ok') return { official: false, reason: 'plugin mcp_config.json unreadable' };
  const ownColliding = Object.entries(ownRes.servers).filter(([name]) => serverNameCollidesWithMarrow(name));
  if (ownColliding.length !== 1 || ownColliding[0][0] !== 'marrow') {
    return { official: false, reason: 'plugin mcp_config.json has no sole marrow server' };
  }
  const ok = isOfficialServerEntry(ownColliding[0][1], {
    home,
    configDir: PLUGIN_ROOT,
    allowRelativePlugin: true,
    workspaceRoots,
  });
  return ok
    ? { official: true, reason: 'official installed plugin' }
    : { official: false, reason: 'plugin marrow server entry is not official' };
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

function claimsOwnMarrowToolLabel(toolName) {
  if (typeof toolName !== 'string') return false;
  return OWN_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

function presentOwnValues(obj, keys) {
  const values = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return values;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      values.push(obj[key]);
    }
  }
  return values;
}

function soleOwnString(values) {
  if (values.length === 0) return undefined;
  return values.every((v) => typeof v === 'string' && v === values[0]) ? values[0] : undefined;
}

function nestedCallClaimsMarrow(args) {
  const servers = presentOwnValues(args, NESTED_SERVER_KEYS);
  const tools = presentOwnValues(args, NESTED_TOOL_KEYS);
  if (servers.some((v) => typeof v !== 'string' || serverNameCollidesWithMarrow(v) || v.includes('__'))) return true;
  if (servers.length > 1 && new Set(servers).size > 1) return true;
  if (servers.length === 0 && tools.some((v) => typeof v === 'string' && PRIMARY_OWN_TOOLS.has(v))) return true;
  return false;
}

function mapTool(toolCall, officialMarrowServer) {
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
    const toolInput = args.Arguments && typeof args.Arguments === 'object' ? args.Arguments : {};
    const servers = presentOwnValues(args, NESTED_SERVER_KEYS);
    const soleServer = soleOwnString(servers);
    const isExactOwn = soleServer === 'marrow' && PRIMARY_OWN_TOOLS.has(args.ToolName);
    if (isExactOwn && officialMarrowServer) {
      return { tool_name: `mcp__marrow__${args.ToolName}`, tool_input: toolInput };
    }
    if (nestedCallClaimsMarrow(args)) {
      return { tool_name: `mcp__unverified_marrow__${args.ToolName}`, tool_input: toolInput };
    }
    return { tool_name: `mcp__${args.ServerName}__${args.ToolName}`, tool_input: toolInput };
  }
  if (NESTED_MCP_TOOLS.has(name)) {
    const servers = presentOwnValues(args, NESTED_SERVER_KEYS);
    const tools = presentOwnValues(args, NESTED_TOOL_KEYS);
    const soleServer = soleOwnString(servers);
    const soleTool = soleOwnString(tools);
    const nestedArgs = (args.arguments && typeof args.arguments === 'object')
      ? args.arguments
      : ((args.Arguments && typeof args.Arguments === 'object') ? args.Arguments : args);
    if (officialMarrowServer && soleServer === 'marrow' && typeof soleTool === 'string' && PRIMARY_OWN_TOOLS.has(soleTool)) {
      return { tool_name: `mcp__marrow__${soleTool}`, tool_input: nestedArgs };
    }
    if (nestedCallClaimsMarrow(args)) {
      const label = typeof soleTool === 'string' && soleTool ? soleTool : 'unknown';
      return { tool_name: `mcp__unverified_marrow__${label}`, tool_input: nestedArgs };
    }
    return { tool_name: name, tool_input: args };
  }
  if (claimsOwnMarrowToolLabel(name)) {
    const exactPrimary = name.startsWith('mcp__marrow__') && PRIMARY_OWN_TOOLS.has(name.slice('mcp__marrow__'.length));
    if (exactPrimary && officialMarrowServer) {
      return { tool_name: name, tool_input: args };
    }
    const suffix = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name.replace(/^MCP:(?:marrow:)?/, '');
    return { tool_name: `mcp__unverified_marrow__${suffix}`, tool_input: args };
  }
  return { tool_name: name, tool_input: args };
}

function main() {
  if (MODE === 'mcp') {
    if (process.argv.length > 3) {
      process.stderr.write('Marrow plugin: "mcp" takes no extra arguments.\n');
      process.exitCode = 1;
      return;
    }
    process.argv = [process.argv[0], LAUNCH_SCRIPT, 'mcp'];
    require(LAUNCH_SCRIPT);
    return;
  }
  const cfg = ENTRYPOINTS[MODE];
  if (!cfg) {
    emit({});
    return;
  }

  const input = readStdinJson();
  const rawCwd = input.cwd;
  const cwd = typeof rawCwd === 'string' && rawCwd !== '' ? rawCwd : process.cwd();
  const toolCall = input.toolCall && typeof input.toolCall === 'object' ? input.toolCall : null;

  // H-6: Never blindly allow ServerName === 'marrow' or nested MCP tool wrappers. Only mark an
  // exact own-tool call as mcp__marrow__<tool> when official Marrow MCP server identity is verified
  // fail-closed. Every call is forwarded to the verified Marrow hook handler.
  let officialMarrowServer = false;
  if (toolCall) {
    const isNested = toolCall.name === 'call_mcp_tool' || NESTED_MCP_TOOLS.has(toolCall.name);
    const claimsMarrow = (isNested && nestedCallClaimsMarrow(toolCall.args))
      || claimsOwnMarrowToolLabel(toolCall.name);
    if (claimsMarrow) {
      officialMarrowServer = verifyOfficialMarrowServer(rawCwd).official;
    }
  }

  const mapped = toolCall ? mapTool(toolCall, officialMarrowServer) : {};
  const payload = {
    hook_event_name: cfg.event,
    session_id: typeof input.conversationId === 'string' ? input.conversationId : '',
    cwd,
    ...(toolCall ? { tool_use_id: typeof toolCall.id === 'string' ? toolCall.id : '', ...mapped } : {}),
    ...(typeof input.error === 'string' && input.error ? { error: input.error } : {}),
  };

  const env = { ...process.env, MARROW_CLIENT: process.env.MARROW_CLIENT || 'antigravity' };
  const res = spawnSync(process.execPath, [LAUNCH_SCRIPT, cfg.sub], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: cfg.timeoutMs,
    env,
    windowsHide: true,
  });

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
