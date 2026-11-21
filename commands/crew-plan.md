---
description: Show the Agents Crew dispatch plan for a task without running it
argument-hint: [task]
---

Use the `crew-orchestrator` skill, but stop after routing. You may dispatch
`crew-scout` (fast tier, low effort) to understand the code. Do not dispatch
any other role and do not edit files.

Return:

1. Triage size (trivial, small, medium or large) and why, in one line.
2. The dispatch table: subtask, role, tier, effort, depends on.
3. Which rows can run in parallel.
4. A rough relative cost, counting `fast` = 1, `balanced` = 3, `deep` = 5,
   `frontier` = 10 per dispatch.

Then ask whether to run it.

Task: $ARGUMENTS
