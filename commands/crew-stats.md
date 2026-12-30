---
description: Show Agents Crew stats - dispatches, tokens and time per role and model, from the crew log
argument-hint: "[--since ISO] [--repo PATH]"
---

Run this command and show its Markdown output to the user as is, with no extra commentary:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-stats.mjs" $ARGUMENTS
```

If the path above still starts with `$`, this host did not expand it. Tell the user to run `crew stats` in a terminal: the CLI works there on every host.
