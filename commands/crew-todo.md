---
description: Add, finish, change, remove, search or list todos - pending or half-finished work the crew shows at session start
argument-hint: [add <text> | done <id> | start <id> | block <id> | reopen <id> | edit <id> | rm <id> | search <query> | list]
---

Run this command and show its output to the user as is, with no extra commentary. With no arguments, run it with `list`. Quote the todo text if it has shell special characters.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-todo.mjs" $ARGUMENTS
```

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say todos are only available in Claude Code, where the plugin is loaded.
