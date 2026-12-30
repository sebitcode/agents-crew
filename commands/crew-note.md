---
description: Add, remove, edit, search or list context notes - decisions, commands and facts the crew injects at session start
argument-hint: [add <text> | rm <id> | edit <id> | search <query> | categories | list | prune]
---

Run this command and show its output to the user as is, with no extra commentary. With no arguments, run it with `list`. Quote the note text if it has shell special characters. Notes hold decisions, commands and facts only. Use `/agents-crew:crew-todo` for pending work and `/agents-crew:crew-memory` for rules and preferences.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-notes.mjs" $ARGUMENTS
```

A user who typed this command means it themselves: when it is `add` or `edit` without `--source`, put `--source user` right after `add` or `edit`. Never add it to a command the user did not type: without a terminal the default is `lead`, and a new memory (`--kind preference` and the like) waits for their approval.

If the path above still starts with `$`, this host did not expand it. Tell the user to run `crew notes` in a terminal: the CLI works there on every host.
