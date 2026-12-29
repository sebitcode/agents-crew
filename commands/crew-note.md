---
description: Add, remove, edit, search or list context notes - decisions, commands and facts the crew injects at session start
argument-hint: [add <text> | rm <id> | edit <id> | search <query> | categories | list]
---

Run this command and show its output to the user as is, with no extra commentary. With no arguments, run it with `list`. Quote the note text if it has shell special characters. Notes hold decisions, commands and facts only. Use `/agents-crew:crew-todo` for pending work and `/agents-crew:crew-memory` for rules and preferences.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-notes.mjs" $ARGUMENTS
```

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say context notes are only available in Claude Code, where the plugin is loaded.
