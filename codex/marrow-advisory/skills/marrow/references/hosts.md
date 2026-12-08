# Host steps for Marrow plugins and `npx -y @getmarrow/install@latest activate`

The installer writes only for hosts it detects in the project (or, for Grok and Claude Code, in the home directory). It reconciles only Marrow's own entries and keeps the owner's other hooks and settings. Hooks are cooperative and client-reported until the host has restarted and the owner has finished its review; a configured hook never proves coverage.

| Host | Detected from | Written to / Plugin path | After install |
| --- | --- | --- | --- |
| Codex | a `.codex` directory, or an `AGENTS.md` with the owner's own content | Plugin: `codex/marrow` or `codex/marrow-advisory` (install one, never both). Installer: `.codex/hooks.json`, MCP config, Marrow block in `AGENTS.md` | Prefer the Marrow Codex plugin (`codex plugin marketplace add getmarrow/plugins`, then `codex plugin add marrow@getmarrow`). Codex `0.1.4` pins `@getmarrow/mcp` 3.9.119 and includes the free keyless seatbelt (no account, no key). Restart Codex and trust the hooks in `/hooks`. Do not use both the plugin and the installer in one project |
| Claude Code | `.claude/settings.json` or `CLAUDE.md` in the project, or Claude Code installed for the user | Plugin: `plugins/marrow`. Installer: `.claude/settings.json`, `.mcp.json` | Prefer the plugin (`/plugin install marrow@getmarrow`): it includes the free keyless seatbelt (no account, no key). Do not use both in one project |
| Cursor, Composer | a `.cursor` directory | Plugin: `plugins/marrow-cursor`. Installer: `.cursor/hooks.json`, `.cursor/mcp.json` | Prefer the Marrow plugin for Cursor: it includes the free keyless seatbelt (no account, no key). Otherwise restart Cursor and review the hooks in `/hooks`. Do not use both in one project |
| Antigravity CLI (`agy`) | `.agents/plugins/marrow/` in the workspace or `~/.gemini/config/plugins/marrow/` | `.agents/plugins/marrow/` (`plugin.json`, `mcp_config.json`, `hooks.json`, `skills/marrow/SKILL.md`) | Copy `.agents/plugins/marrow` into your workspace `.agents/plugins/` or `~/.gemini/config/plugins/` and restart `agy`. Put `MARROW_API_KEY` in `~/.marrow/env` (mode 600) to connect an account |
| Gemini CLI | a `.gemini` directory | `.gemini/settings.json` | Restart, then review and approve the project fingerprint in `/hooks panel` |
| Windsurf | a `.windsurf` directory | `.windsurf/hooks.json` | Restart, review workspace trust, and leave Restricted Mode |
| Cline | a `.clinerules` directory | `.clinerules/hooks/` | Turn on Enable Hooks, trust the executables and the workspace, then restart |
| Grok | `~/.grok` or `.grok` | `~/.grok/hooks/marrow.json` | Restart, then inspect `/hooks`; Grok hooks stay user-toggleable |

Codex: to remove the plugin, run `codex plugin remove marrow@getmarrow` (or `marrow-advisory@getmarrow`), then `rm -rf ~/.codex/plugins/data/marrow-getmarrow`.

Other agents (OpenCode, DeepSeek, Qwen, Kimi, MiniMax, GLM and custom hosts) are not detected automatically. Govern their consequential commands with the wrapper, `npx -y @getmarrow/install@latest run -- -- <command>`, labelled with `MARROW_CLIENT`; a custom host needs a bounded event adapter.

After the restart and review, verify once: `npx -y @getmarrow/install@latest doctor`.
