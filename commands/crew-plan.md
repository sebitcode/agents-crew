---
description: Show Agents Crew dispatch plan for task without running it
argument-hint: [task]
---

Use `crew-orchestrator` skill, but stop after routing. May dispatch `crew-scout` (fast tier, low effort) to understand code. Dispatch no other role. Edit no files.

Return:

1. Triage size (trivial, small, medium or large) and why, one line.
2. Dispatch table: subtask, role, tier, effort, depends on.
3. Rows that can run in parallel.
4. Rough relative cost: `fast` = 1, `balanced` = 3, `deep` = 5, `frontier` = 10 per dispatch.

Then ask whether to run it.

Task: $ARGUMENTS
