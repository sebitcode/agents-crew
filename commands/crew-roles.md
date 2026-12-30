---
description: List Agents Crew roles with the model tier and effort in use, your own agents included
---

Run both:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew.mjs" config
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew.mjs" agents list
```

Print one table from them: role, tier, effort, model. The routes of `config` are the ones in use (config files override the defaults). Add the user's own agents from `agents list`; one with no route gets `–`. Leave out disabled roles and name them under the table. Then one line per role: what it may and may not change (read-only or which files). Run no task.

A command fails, or the paths above still start with `$` (this host did not expand them): print the "Default route per role" table of the `crew-orchestrator` skill's `references/routing.md`, and say that it shows the defaults, not the routes in use.
