---
description: Set up the current git repo (CodeGraph index, caveman-blocks, config) after you confirm
argument-hint: "[--only codegraph,blocks,config] [--with-config]"
---

The user asked for `crew init` by running this command. Check the current repo first. Run this in the shell:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew.mjs" init --check $ARGUMENTS
```

Show the table, then explain each status that is not `ready` in one line.

If a step is `missing` or `incomplete`, show the plan (same command with `--dry-run` instead of `--check`) and ask the user before you run it. Say that `blocks` creates or edits `AGENTS.md`, and edits `CLAUDE.md` and `GEMINI.md` if present. Only after the user agrees, run the same command with `--yes` instead of `--check`. Never add `--yes` on your own, and never run `crew init` when the user did not ask for it.

A `refused` step means a file or program in the repo is unsafe: show the reason and let the user check it. Never delete or replace it yourself.

A `skipped` step needs its tool: suggest `/agents-crew:crew-setup`. Do not commit the files it lists unless the user asks.

If the path above still starts with `$`, this host did not expand it. Tell the user to run `crew init` in a terminal: the CLI works there on every host.
