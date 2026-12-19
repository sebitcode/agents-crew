---
description: Show Agents Crew stats - dispatches, tokens and time per role and model, from the crew log
argument-hint: [--since ISO] [--repo PATH]
---

Run this command and show its Markdown output to the user as is, with no extra commentary:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-stats.mjs" $ARGUMENTS
```

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say the crew stats are only available in Claude Code, where the plugin hooks run.
