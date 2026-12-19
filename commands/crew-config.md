---
description: Show the effective Agents Crew routes (tier, effort, model per role) and the config files in use
argument-hint: [--json]
---

Run this command and show its output to the user as is, with no extra commentary:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-config.mjs" $ARGUMENTS
```

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say the route config is only available in Claude Code, where the plugin hooks run.
