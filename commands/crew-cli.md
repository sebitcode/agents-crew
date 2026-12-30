---
description: Run the crew CLI (config, db, server, assets, agents, update, setup, init)
argument-hint: "<command> [args]"
---

Run the crew CLI with the arguments the user gave. Run this in the shell:

```
crew $ARGUMENTS
```

If `crew` is not found on PATH, run the launcher the hooks wrote instead, with the same arguments:

- macOS and Linux: `~/.agents-crew/bin/crew`
- Windows: `~/.agents-crew/bin/crew.cmd`

If the launcher does not exist either (the SessionStart hook writes it, and OpenCode has no hooks), run `node "${CLAUDE_PLUGIN_ROOT}/scripts/crew.mjs" $ARGUMENTS` with the same arguments.

Show the command output to the user as is. Add no extra commentary.

`--yes` skips the question before a change (`db reset`, `update`, `setup`, `init`). Do not add it unless the user asked for it in their message. Ask first. `db reset --include-notes` works only in the user's own terminal.

If the path above still starts with `$`, this host did not expand it. Tell the user to run `node <plugin folder>/scripts/crew.mjs` in a terminal: the CLI works there on every host.
