---
name: marrow
description: Marrow approval and proof rules for Codex and MCP hosts. Use before consequential actions (deploy, publish, release, push or merge to a protected branch, database migration, credential or secret access, production config, destructive commands), when a Marrow hook holds or blocks an action, when Marrow reports a client update, or when the user asks to set up, update or remove Marrow. Stay quiet and skip Marrow MCP calls on routine low-risk work.
license: MIT
metadata:
  author: getmarrow
  version: "0.3.0"
  install-package: "@getmarrow/install@latest"
  mcp-package: "@getmarrow/mcp@3.9.119"
---

# Marrow

Marrow checks consequential agent actions against the owner's policy, routes approvals to the owner, and keeps verifiable receipts.

- **Hooks** (from the Marrow plugin or `@getmarrow/install`) provide cooperative, client-reported control and lifecycle receipts once the host restarts and hooks are trusted.
- **MCP tools** (`marrow_*`) are on demand and do nothing until called.
- **Governed wrapper** (`npx -y @getmarrow/install@latest run -- -- <command>`) covers only the single command it wraps.

A model name, API key, installed configuration or detected hook file never proves coverage or enforcement on its own.

## Rules when Marrow is connected

1. **Stay quiet on routine low-risk work.** Skip Marrow MCP calls for ordinary reads, searches, local tests and routine edits. Call Marrow only for consequential actions, holds, or when the user asks.
2. **Gate consequential actions.** Before a deploy, publish, release, protected-branch push/merge, migration, secret access or destructive command, call `marrow_agent_runtime` and follow its decision (`allow`, `warn`, `review_required` or `block`). Reuse `runtime.decision_id` when its completion contract names a created decision, and pass top-level `runtime.gate_receipt_id` separately as `gate_receipt_id` into `marrow_commit`. Linked receipts carry across long workflows up to 120 minutes.
3. **Honor the approval trust path.** When a hook holds an action, tell the person what is waiting and why, continue other independent work, and retry only after they approve in the host's prompt or with the typed reply the hook shows. Never approve, write or claim an approval yourself, and never ask someone to log in to a dashboard to approve.
4. **Never bypass Marrow.** Never edit, disable or work around Marrow's hooks, MCP entry, host settings, hook trust or permission rules to get past a hold, and never ask the person to do so.
5. **Learn and record truthfully.** Check `marrow_fleet_lessons` for Day-1 shared team lessons before risky unfamiliar work. After meaningful work, record the real outcome with `marrow_commit` (only `committed: true` confirms closure). For Ed25519-signed compliance exports of a decision or receipt chain, use `marrow_buyer_proof` (or `marrow-mcp audit-bundle`).
6. **Offline behavior.** If Marrow is unreachable, low-risk work continues and records queue locally; high-risk actions remain held until Marrow answers.

## Setup

The owner runs setup, update and removal commands in their own terminal; run them yourself only when the owner asks in this session. Never ask for a key in chat, print it, or place it on a command line.

**Codex plugin** (install `marrow` for hooks or `marrow-advisory` for warn-only MCP tools, never both — both name their MCP server `marrow`):

```bash
codex plugin marketplace add getmarrow/plugins
codex plugin add marrow@getmarrow
```

No account or key is needed to install. Codex `0.1.4` pins `@getmarrow/mcp@3.9.119`, which includes the free keyless seatbelt (stops seven high-risk classes locally with no network call). Start a new Codex session and trust the hooks in `/hooks`. Use the plugin or the installer for Codex, never both.

To connect a Marrow account (for approval routing, Day-1 shared team learning and signed audit trails), the owner creates a key at https://getmarrow.ai and saves it in `~/.marrow/env` in their own terminal:

```bash
mkdir -p ~/.marrow && chmod 700 ~/.marrow
${EDITOR:-nano} ~/.marrow/env          # one line: MARROW_API_KEY=<your_key>
chmod 600 ~/.marrow/env
```

Or sets `MARROW_API_KEY` in the environment that starts the host, then restarts Codex. Do not run `npx -y @getmarrow/install@latest activate` alongside a Marrow plugin — that writes a second copy of the hooks.

For other hosts (Claude Code, Cursor, Antigravity CLI, Gemini CLI, Windsurf, Cline, Grok), see [references/hosts.md](references/hosts.md). Verify any setup with `npx -y @getmarrow/install@latest doctor`.

## Updates and removal

Packages never update themselves. When Marrow returns a `client_update` notice, tell the operator and give the update command; run it only when asked:

- **Codex plugin:** `codex plugin marketplace upgrade getmarrow` (or `npx -y @getmarrow/install@latest update`), then restart Codex and re-review `/hooks` if hooks changed.
- **Remove Codex plugin:** `codex plugin remove marrow@getmarrow` (or `marrow-advisory@getmarrow`), then `rm -rf ~/.codex/plugins/data/marrow-getmarrow`.
- **Remove installer hooks:** `npx -y @getmarrow/install@latest uninstall` (previews entries; add `--yes` to remove). `uninstall` requires an interactive terminal (stdin, stdout and stderr attached to a TTY), so give the owner the command to run in their own terminal.
