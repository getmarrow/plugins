#!/usr/bin/env node
'use strict';
// Antigravity CLI (agy) lifecycle hook bridge for Marrow.
// Translates Antigravity camelCase stdin payloads into the pinned @getmarrow/mcp
// antigravity hook contract and emits strict Antigravity protojson responses on stdout.
// Fails closed on PreToolUse whenever the hook fails to spawn, times out, exits
// non-zero, or emits unreadable/unknown output.
const fs = require('fs');
const { spawnSync } = require('child_process');

// Pinned @getmarrow/mcp 3.9.121 (sha512-mrVk6FfF/uVN9iMoNKEeOm3zV9ugzC32Lwsq3fnRxcC3728ZTMj/1ODSHp99LI2IFqWjlg9p4TFGPGqmWGdoDw==).
const MCP_SPEC = '@getmarrow/mcp@3.9.121';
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
