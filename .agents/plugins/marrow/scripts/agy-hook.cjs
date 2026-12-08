#!/usr/bin/env node
'use strict';
// Antigravity CLI (agy) lifecycle hook bridge for Marrow.
// Translates Antigravity camelCase stdin payloads into the pinned @getmarrow/mcp
// hook contract and emits strict Antigravity protojson responses on stdout.
const fs = require('fs');
const { spawnSync } = require('child_process');

const MCP_SPEC = '@getmarrow/mcp@3.9.119';
const MODE = process.argv[2] || '';
const ENTRYPOINTS = {
  'pre-action': { sub: 'gemini-pre-action-hook', event: 'PreToolUse', timeoutMs: 12000 },
  'post-action': { sub: 'gemini-hook', event: 'PostToolUse', timeoutMs: 8000 },
  stop: { sub: 'gemini-session-hook', event: 'Stop', timeoutMs: 8000 },
};

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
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
    return args.ServerName === 'marrow' && typeof args.ToolName === 'string' && args.ToolName.startsWith('marrow_');
  }
  return /^mcp__marrow__marrow_[a-z_]+$/.test(toolName) || /^marrow_[a-z_]+$/.test(toolName);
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

function main() {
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

  const mapped = toolCall ? mapTool(toolCall) : {};
  const payload = {
    hook_event_name: cfg.event,
    session_id: typeof input.conversationId === 'string' ? input.conversationId : '',
    cwd: typeof input.cwd === 'string' ? input.cwd : process.cwd(),
    ...(toolCall ? { tool_use_id: typeof toolCall.id === 'string' ? toolCall.id : '', ...mapped } : {}),
    ...(typeof input.error === 'string' && input.error ? { error: input.error } : {}),
  };

  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const res = spawnSync(npxCmd, ['-y', `--package=${MCP_SPEC}`, 'marrow-mcp', cfg.sub], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: cfg.timeoutMs,
    env: { ...process.env, MARROW_CLIENT: process.env.MARROW_CLIENT || 'antigravity' },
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

  // pre-action: emit strict Antigravity PreToolUse protojson ({ decision, reason? }).
  let parsed = null;
  try {
    const out = (res.stdout || '').trim();
    if (out) parsed = JSON.parse(out);
  } catch {
    parsed = null;
  }

  if (parsed && typeof parsed === 'object') {
    const decision = String(parsed.decision || '').toLowerCase();
    const reason = typeof parsed.reason === 'string' && parsed.reason
      ? parsed.reason
      : (typeof parsed.systemMessage === 'string' ? parsed.systemMessage : '');
    if (decision === 'deny' || decision === 'block') {
      emit(reason ? { decision: 'deny', reason } : { decision: 'deny', reason: 'Blocked by Marrow policy.' });
      return;
    }
    if (decision === 'ask' || decision === 'force_ask') {
      emit(reason ? { decision, reason } : { decision });
      return;
    }
    if (decision === 'allow') {
      emit({ decision: 'allow' });
      return;
    }
  }

  if (res.status !== 0 && res.status !== null) {
    emit({ decision: 'ask', reason: 'Marrow pre-action hook did not return a valid decision; confirm before proceeding.' });
    return;
  }
  emit({ decision: 'allow' });
}

main();
