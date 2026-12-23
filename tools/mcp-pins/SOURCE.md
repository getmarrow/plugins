# Vendored MCP pins check

`dist/codex-plugin-pins.js` is the `@getmarrow/mcp` 3.9.134 pack's own `package/dist/codex-plugin-pins.js`
(getmarrow/marrow-mcp commit `d6ac3d01dc7cffb97212d2e07609da3e0f291b04`, built from `src/codex-plugin-pins.ts`),
which carries the SHA-256 pins for `marrow@0.1.5` and `marrow-advisory@0.1.5` (alongside 0.1.1, 0.1.3, and 0.1.4).
`scripts/codex-plugin-pins-check.cjs` is the check script of getmarrow/marrow-mcp commit
`d6ac3d01dc7cffb97212d2e07609da3e0f291b04`.

| Here | There |
| --- | --- |
| `scripts/codex-plugin-pins-check.cjs` | `scripts/codex-plugin-pins-check.cjs` (commit `d6ac3d01`) |
| `dist/codex-plugin-pins.js` | `dist/codex-plugin-pins.js` (the 3.9.134 pack; commit `d6ac3d01`) |

The pack is `@getmarrow/mcp` 3.9.134, sha512 integrity
`sha512-gT0iqYJTTTnYdA5xC3VeDdNBwFTDQIoZMztUplzgbMtHjtESSanNf+3YhoPOsm6o1zkL887i1EONwfkwS1PftQ==`.

`SHA256SUMS` holds their digests; `tools/pins-check-ci.cjs` checks them before it runs anything.

The pins module is the MCP's list of the SHA-256 of the six files of each official Codex plugin
(`.codex-plugin/plugin.json`, `.mcp.json`, `scripts/marrow-launch.cjs`, `scripts/mcp-manifest.json`,
`package.json`, `package-lock.json`). It is what a published `@getmarrow/mcp` uses to decide that an
installed plugin is the official one. This repository's CI recomputes the six digests of every plugin
in `OFFICIAL_CODEX_PLUGIN_DIRS` and fails on any difference.

Refresh them only from the `@getmarrow/mcp` commit that is the deciding release for the plugin
release (see `docs/PLUGIN-RELEASE.md`): copy the two files, update `SHA256SUMS` and the commit above in
the same change.
