# Vendored MCP pins check

`dist/codex-plugin-pins.js` is the `@getmarrow/mcp` 3.9.121 pack's own `package/dist/codex-plugin-pins.js`
(getmarrow/marrow-mcp commit `450630610bc2f5ab7a45d6f360a1870492468590`, built from `src/codex-plugin-pins.ts`),
which carries the SHA-256 pins for `marrow@0.1.4` and `marrow-advisory@0.1.4` (byte-identical to 3.9.120).
`scripts/codex-plugin-pins-check.cjs` is the check script of getmarrow/marrow-mcp commit
`450630610bc2f5ab7a45d6f360a1870492468590` (byte-identical to commit `e3752f3baa511bb3071b73f521ba2b3bb526d0fd`).

| Here | There |
| --- | --- |
| `scripts/codex-plugin-pins-check.cjs` | `scripts/codex-plugin-pins-check.cjs` (commit `45063061`) |
| `dist/codex-plugin-pins.js` | `dist/codex-plugin-pins.js` (the 3.9.121 pack; commit `45063061`) |

The pack is `@getmarrow/mcp` 3.9.121, sha512 integrity
`sha512-mrVk6FfF/uVN9iMoNKEeOm3zV9ugzC32Lwsq3fnRxcC3728ZTMj/1ODSHp99LI2IFqWjlg9p4TFGPGqmWGdoDw==`.

`SHA256SUMS` holds their digests; `tools/pins-check-ci.cjs` checks them before it runs anything.

The pins module is the MCP's list of the SHA-256 of the six files of each official Codex plugin
(`.codex-plugin/plugin.json`, `.mcp.json`, `scripts/marrow-launch.cjs`, `scripts/mcp-manifest.json`,
`package.json`, `package-lock.json`). It is what a published `@getmarrow/mcp` uses to decide that an
installed plugin is the official one. This repository's CI recomputes the six digests of every plugin
in `OFFICIAL_CODEX_PLUGIN_DIRS` and fails on any difference.

Refresh them only from the `@getmarrow/mcp` commit that is the deciding release for the plugin
release (see `docs/PLUGIN-RELEASE.md`): copy the two files, update `SHA256SUMS` and the commit above in
the same change.
