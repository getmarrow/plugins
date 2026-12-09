---
name: update
description: Update Marrow for Antigravity CLI to the latest version in place, with one copy of the hooks. Use when Marrow reports a client update or the user asks to update Marrow.
---

# Update Marrow in Antigravity CLI

Run this one command, and only this command:

```bash
npx -y @getmarrow/install@latest update
```

The installer finds how Marrow is installed, updates the cached runtime and configs in place, and refuses to roll back to an older version.

Show the user the version before and the version after that the installer prints, then tell the user to restart Antigravity CLI (`agy`) so the new hooks and Marrow server load.

If the installer says it cannot tell how Marrow is installed, or the command fails, show the user the installer's message and stop. Do not retry it in another shape and do not run any other command in its place.

This skill never runs Marrow's setup, activate or repair commands directly. It never asks for a key, never reads a key file and never prints a key.
