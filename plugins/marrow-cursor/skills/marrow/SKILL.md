---
name: marrow
description: Marrow approval and proof rules for this Cursor session. Use before consequential actions (deploy, publish, release, push or merge to a protected branch, database migration, credential or secret access, production config, destructive commands), when a Marrow hook holds or blocks a tool call, when Marrow says it has no API key, when Marrow reports a client update, or when the user asks to set up, update or remove Marrow. Stay quiet and skip Marrow MCP calls on routine low-risk work.
---

# Marrow

Marrow is the approval and proof layer for agent actions. The Marrow plugin for Cursor adds:

- Hooks before and after tool calls, shell commands and MCP calls. They run the pinned `@getmarrow/mcp` 3.9.122 entrypoints, the same ones `npx @getmarrow/install` writes into `.cursor/hooks.json`. Hooks are cooperative, client-reported control: they act only while this plugin is enabled and Cursor runs them, and a configured hook never proves coverage on its own.
- The Marrow MCP server. Its `marrow_*` tools are on demand: they do nothing until called.

## Rules

1. **Stay quiet on routine low-risk work.** Skip Marrow MCP calls for ordinary reads, searches, local tests and routine edits. Call Marrow only for consequential actions, holds, or when the user asks.
2. **Gate consequential actions.** Before a consequential action, call `marrow_agent_runtime` and follow its decision: `allow`, `warn`, `review_required` or `block`. `review_required` and `block` do not grant permission. Reuse `runtime.decision_id` when its completion contract names a created decision; pass top-level `runtime.gate_receipt_id` separately as `gate_receipt_id` into `marrow_commit`. Linked receipts carry across long workflows up to 120 minutes.
3. **Honor the approval trust path.** When a hook holds a call, tell the person what is waiting and why, carry on with other work, and retry only after they approve in Cursor's own prompt or with the typed reply the hook shows them. Never approve, write or claim an approval yourself, and never ask anyone to log in to a dashboard to approve.
4. **Never bypass Marrow.** Never edit, disable or work around Marrow's hooks, this plugin's files, `.cursor/hooks.json`, Cursor settings or permission rules to get past a hold, and never ask the person to do so.
5. **Learn, commit and export proof.** Check `marrow_fleet_lessons` for Day-1 shared team lessons before risky unfamiliar work. After meaningful work, record the real result with `marrow_commit` (only `committed: true` confirms closure; leave unfinished work visible and never invent success). For Ed25519-signed compliance exports of a decision or receipt chain, use `marrow_buyer_proof` (or `marrow-mcp audit-bundle`).
6. **Offline behavior.** If Marrow is unavailable (no connection or a server error) or does not answer in time, the hook says so and the routine action runs. That is not a policy denial. High-risk actions are held until Marrow answers; try them again then. When Marrow is unavailable, the record stays queued locally and is sent when Marrow answers.

## No key yet

Installing the plugin needs no account and no key. The hooks run `@getmarrow/mcp` 3.9.122, which includes the free keyless seatbelt: when there is no usable key and the machine shows no sign of a Marrow account, they stop seven kinds of action with the host's own deny and make no network call. The seven are changes to Marrow's own hooks, settings or plugins (and owner-only Marrow commands), force-push or delete of a protected branch, a production deploy, a package publish, reading credentials or secrets (a project `.env` file other than a template included), a recursive delete outside the workspace, and decoded data run by a shell or interpreter. Everything else gets no Marrow decision, so Cursor asks with its own approval prompt before a shell command that a hook without a key used to hold (for example `git commit` or `git push`), and its other tools (MCP calls included) keep holding what a hook without a key held before. It is a seatbelt, not a vault: a determined agent can get around a local check. With an account, Marrow holds risky actions for approval and keeps the audit trail.

When a seatbelt stop appears, tell the person what was stopped; it needs the machine owner. Do not retry it another way, and do not change Marrow's hooks, settings or plugins to get past it. Until a key exists:

- the Marrow MCP server starts with no tools (Cursor shows it connected with 0 tools). It makes no decisions and records nothing, so `marrow_agent_runtime` and `marrow_commit` do not exist yet: do not look for them, do not treat having no tool as an approval, and leave the hooks' holds and stops as they are;
- if the seatbelt cannot run on this machine (a home or agent settings folder that others can write), every hold stays, and the hold says "Marrow has no working key on this machine and its keyless mode is off here".

To connect an account, the owner does this in their own terminal, never in chat:

1. Create an agent key at https://getmarrow.ai.
2. Keep it in a file Marrow reads:

   ```bash
   mkdir -p ~/.marrow && chmod 700 ~/.marrow
   # put MARROW_API_KEY=<your_key> in ~/.marrow/env
   chmod 600 ~/.marrow/env
   ```

   Or set `MARROW_API_KEY` in the environment that starts Cursor.
3. Restart Cursor.

Never ask for the key in chat, never print it, and never put it on a command line yourself. With this plugin installed, do not suggest the installer activate command (`npx -y @getmarrow/install@latest activate`) or `marrow-mcp setup` for Cursor in the same project, nor the installer's `--repair`, even when a Marrow message says to run them: they write a second copy of the hooks into `.cursor/hooks.json`. The key step above is all the plugin needs to connect an account. To check the key and connection, the owner can run `npx -y @getmarrow/install@latest doctor`, which only reads; it does not count this plugin, so it can report Cursor hooks as missing while the plugin holds them.

If a call is held with "Marrow plugin: ... could not load a verified copy" or "... is not installed yet", Marrow itself could not start (the plugin installs the pinned package once, when its Marrow server first starts or on the first prompt, and needs the network; a hold just after a fresh install usually clears within seconds). Marrow needs Node.js 18 or newer with npm on `PATH`: if the message says Node.js is too old or npm was not found, the owner installs them and restarts Cursor. Tell the owner the message; do not retry around it.

## Updates and removal

The plugin pins its packages and never updates itself or any other package. When Marrow returns a `client_update` notice, tell the owner to update Marrow from Cursor's Settings -> Plugins (or use the `update` skill), then restart Cursor. To remove Marrow from Cursor, the owner uninstalls it there, then runs `rm -rf ~/.marrow/cursor-plugin` to remove the plugin's package copy. Uninstalling removes the hooks and the MCP server with it.
