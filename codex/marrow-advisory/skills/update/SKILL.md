---
name: update
description: Update the Marrow plugin for Codex to the latest version in place, with one copy of the hooks. Use when Marrow reports a client update or the user asks to update Marrow.
---

# Update Marrow in Codex

Run this command to update the Marrow Codex marketplace plugins in place:

```bash
codex plugin marketplace upgrade getmarrow
```

If Marrow was installed via `@getmarrow/install` instead of the Codex plugin, run:

```bash
npx -y @getmarrow/install@latest update
```

Show the user the output, then tell the user to restart Codex and re-review `/hooks` if the hooks changed.

If the command fails, show the user the message and stop. Do not retry it in another shape and do not run any other command in its place.

This skill never runs Marrow's setup, activate or repair commands directly. It never asks for a key, never reads a key file and never prints a key.
