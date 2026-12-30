---
description: Show the effective Agents Crew routes (tier, effort, model per role) and the config files in use
argument-hint: [--json]
---

Run this command and show its output to the user as is, with no extra commentary:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-config.mjs" $ARGUMENTS
```

If the path above still starts with `$`, this host did not expand it. Tell the user to run `crew config` in a terminal: the CLI works there on every host.
