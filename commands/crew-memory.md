---
description: Add, edit, supersede, retire, restore, approve, remove, show, search or list memories - rules that prevent mistakes and record how you work, injected when a trigger matches
argument-hint: "[add <rule> --why <reason> --kind K --topic a,b | edit <id> | supersede <old> <new> | retire <id> | restore <id> | approve <id> | rm <id> | show <id> | search <query> | list [--pending]]"
---

Run this command and show its output to the user as is, with no extra commentary. With no arguments, run it with `list`. Quote the rule text and the reason if they have shell special characters. A memory needs `--why`, `--kind` and at least one trigger (`--session` (lead only), `--always` (lead and crew subagents), `--topic`, `--path` or `--role`) to be added.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-memory.mjs" $ARGUMENTS
```

If the path above still starts with `$`, this host did not expand it. Tell the user to run `crew memory` in a terminal: the CLI works there on every host.
