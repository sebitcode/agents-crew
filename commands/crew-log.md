---
description: Show what the Agents Crew did - each dispatch with role, model, effort, status, duration and tokens
argument-hint: [--sessions N | --all | --session <id>]
---

Run this command and show its Markdown output to the user as is, with no extra commentary:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-log.mjs" $ARGUMENTS
```

If the path above still starts with `$`, this host did not expand it. Tell the user to run `crew log` in a terminal: the CLI works there on every host.
