---
name: marrow
description: >-
  Marrow approval and proof rules for Antigravity CLI (agy) sessions. Use before
  consequential actions (deploy, publish, release, push or merge to a protected
  branch, database migration, credential or secret access, production config,
  destructive commands), when a Marrow hook holds or blocks a tool call, when
  Marrow reports a client update, or when the user asks to set up, update or
  remove Marrow. Stay quiet and skip Marrow MCP calls on routine low-risk work.
---

# Marrow for Antigravity CLI

Marrow checks consequential agent actions against the owner's policy, routes approvals to the owner, and keeps verifiable receipts.

- **Hooks** (`hooks.json`): `PreToolUse`, `PostToolUse` and `Stop` provide cooperative, client-reported control and lifecycle receipts while this plugin is enabled.
- **MCP server** (`mcp_config.json`): `marrow_*` tools are on demand and do nothing until called. No API key is stored in plugin config.

## Rules

1. **Stay quiet on routine low-risk work.** Skip Marrow MCP calls for ordinary file reads, searches, local tests and routine edits. Call Marrow only before consequential actions, when a hook holds an action, or when the user asks.
2. **Gate consequential actions.** Before a deploy, publish, release, protected-branch push/merge, migration, secret access or destructive command, call `marrow_agent_runtime` and follow its decision (`allow`, `warn`, `review_required` or `block`). Reuse `runtime.decision_id` when its completion contract names a created decision, and pass top-level `runtime.gate_receipt_id` separately as `gate_receipt_id` into `marrow_commit`. Linked receipts carry across long workflows up to 120 minutes.
3. **Honor the approval trust path.** When a hook holds or asks confirmation for a tool call, tell the person what is waiting and why, carry on with independent work, and retry only after they approve in Antigravity's own prompt or with the typed reply shown. Never approve, write or claim an approval yourself, and never ask someone to log in to a dashboard to approve.
4. **Never bypass Marrow.** Never edit, disable or work around `hooks.json`, `mcp_config.json`, plugin files or Antigravity permission rules to get past a hold, and never ask the person to do so.
5. **Learn, commit and export proof.** Check `marrow_fleet_lessons` for Day-1 shared team lessons before risky unfamiliar work. After meaningful work, record the real outcome with `marrow_commit` (only `committed: true` confirms closure). For Ed25519-signed compliance exports of a decision or receipt chain, use `marrow_buyer_proof` (or `marrow-mcp audit-bundle`).
6. **Offline behavior.** If Marrow is unreachable, routine work continues and records queue locally; high-risk actions remain held until Marrow answers.

## Connecting a Marrow account

Without a key, Marrow's free keyless seatbelt stops seven high-risk classes locally with no network call. To connect an account (for approval routing, Day-1 shared team learning and signed audit trails), the owner creates a key at https://getmarrow.ai and saves it in `~/.marrow/env` in their own terminal (never in chat, never on a command line):

```bash
mkdir -p ~/.marrow && chmod 700 ~/.marrow
${EDITOR:-nano} ~/.marrow/env          # one line: MARROW_API_KEY=<your_key>
chmod 600 ~/.marrow/env
```

Or sets `MARROW_API_KEY` in the environment that starts `agy`, then restarts the session. Verify with `npx -y @getmarrow/install@latest doctor`.
