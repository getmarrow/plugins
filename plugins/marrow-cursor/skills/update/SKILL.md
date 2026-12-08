---
name: update
description: Update the Marrow plugin for Cursor to the latest version in place, with one copy of the hooks. Use when Marrow reports a client update or the user asks to update Marrow.
---

# Update Marrow in Cursor

For marketplace installs, update Marrow from Cursor's Settings -> Plugins, then restart Cursor so the new hooks and Marrow server load.

If Marrow was installed via `@getmarrow/install`, run this one command:

```bash
npx -y @getmarrow/install@latest update
```

Show the user the version before and the version after that the installer prints, then tell the user to restart Cursor.

If the command fails or says it cannot tell how Marrow is installed, show the user the message and stop. Do not retry it in another shape and do not run any other command in its place.

This skill never runs Marrow's setup, activate or repair commands directly. It never asks for a key, never reads a key file and never prints a key.
