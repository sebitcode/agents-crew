---
description: Show what the Agents Crew did - each dispatch with role, model, effort, status, duration and tokens
argument-hint: [--sessions N | --all | --session <id>]
---

Run this command and show its Markdown output to the user as is, with no extra commentary:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-log.mjs" $ARGUMENTS
```

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say the crew log is only recorded in Claude Code, where the plugin hooks run.
