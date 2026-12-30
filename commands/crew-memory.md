---
description: Add, edit, supersede, retire, remove, show, search or list memories - rules that prevent mistakes and record how you work, injected when a trigger matches. Approving and restoring are done in the panel, the dashboard or your own terminal
argument-hint: "[add <rule> --why <reason> --kind K --topic a,b | edit <id> | supersede <old> <new> | retire <id> | rm <id> | show <id> | search <query> | list [--pending]]"
---

Run this command and show its output to the user as is, with no extra commentary. With no arguments, run it with `list`. Quote the rule text and the reason if they have shell special characters. A memory needs `--why`, `--kind` and at least one trigger (`--session` (lead only), `--always` (lead and crew subagents), `--topic`, `--path` or `--role`) to be added.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-memory.mjs" $ARGUMENTS
```

`rm` removes for good, so it is refused here for an approved memory: `retire <id>` instead (restore undoes it), or the user runs `crew memory rm <id>` in their own terminal. On your own, remove only your pending memories.

A user who typed this command means it themselves: when it is `add` or `edit` without `--source`, put `--source user` right after `add` or `edit`. Never add it to a command the user did not type: without a terminal the default is `lead`, and a new memory waits for their approval.

`approve` and `restore` are the user's own steps and are refused here (no terminal). Tell the user to approve in the panel, in the dashboard Project tab, or with `crew memory approve <id>` in their own terminal; to restore, to use Undo in the panel or dashboard right after a discard; else `crew memory restore <id>` in their own terminal.

If the path above still starts with `$`, this host did not expand it. Tell the user to run `crew memory` in a terminal: the CLI works there on every host.
