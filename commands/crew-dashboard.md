---
description: Show whether the Agents Crew dashboard is running and its URL
---

Run this command and show its one-line output to the user as is:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/dashboard/status.mjs"
```

If the line contains a URL, suggest the user open it in a browser. Otherwise relay the reason and the fix it gives. Never start a server yourself; the dashboard starts and stops with the chat.

If the path still contains the literal text `${CLAUDE_PLUGIN_ROOT}`, the host does not expand it. Then say the dashboard is only available in Claude Code, where the plugin hooks run.
