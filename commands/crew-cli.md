---
description: Run the crew CLI (config, db, server, agents, update)
argument-hint: "<command> [args]"
---

Run the crew CLI with the arguments the user gave. Run this in the shell:

```
crew $ARGUMENTS
```

If `crew` is not found on PATH, run the launcher the hooks wrote instead, with the same arguments:

- macOS and Linux: `~/.agents-crew/bin/crew`
- Windows: `~/.agents-crew/bin/crew.cmd`

If the launcher does not exist either, say the SessionStart hook has not written it yet. Tell the user to start a new chat, or to run `node "${CLAUDE_PLUGIN_ROOT}/scripts/crew.mjs" $ARGUMENTS`.

Show the command output to the user as is. Add no extra commentary.

Do not add `--yes` to `db reset` unless the user asked for it in their message. Ask first.

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say the crew CLI fallback is only available in Claude Code, where the plugin hooks run.
