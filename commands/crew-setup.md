---
description: Check caveman, caveman-blocks and CodeGraph, and install what is missing after you confirm
argument-hint: "[--only caveman,blocks,codegraph]"
---

Check the companion tools. Run this in the shell:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew.mjs" setup --check $ARGUMENTS
```

Show the table, then explain each state that is not `ok` in one line, with its fix from the note column.

If a tool is `missing` or `unconfigured`, show the plan (same command with `--dry-run` instead of `--check`). Ask the user before you install. Installing changes agent settings (hooks, MCP servers, permissions). Only after the user agrees, run the same command with `--yes` instead of `--check`. Never add `--yes` on your own.

A missing caveman-blocks with a healthy caveman is installed only with `--yes --only blocks`: that can turn caveman modules back on, so ask for it separately. Never run `crew init`, `caveman-blocks init` or `pnpm setup` yourself.

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then tell the user to run `crew setup` in a terminal.
