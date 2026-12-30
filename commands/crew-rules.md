---
description: Propose, list or show your rules - mandatory instructions loaded first. Approving, editing and removing is done in your own terminal or the dashboard
argument-hint: [add <rule> --why <reason> --audience lead|all|<role> --scope repo|global | list [--all] | show <id>]
---

Run this command and show its output to the user as is, with no extra commentary. With no arguments, run it with `list`. Quote the rule text and the reason if they have shell special characters. Only `add`, `list` and `show` work from here: `edit`, `approve`, `off` and `rm` need the user's own terminal (`crew rules ...`) or the dashboard Project tab. Do not try to get around that. `add` proposes a rule that waits for the user's approval; propose only a standing must or never that the user stated.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew-rules.mjs" $ARGUMENTS
```

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say rules commands are only available in Claude Code, where the plugin is loaded.
