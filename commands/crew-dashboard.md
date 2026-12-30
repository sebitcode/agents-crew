---
description: Show whether the Agents Crew dashboard is running and its URL, and open it when asked
---

Run this command and show its one-line output to the user as is:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/dashboard/status.mjs"
```

Relay the reason and the fix it gives, if any. Then offer to open the dashboard: a bare URL is read-only, and approving or editing needs the key. When the user asks to open it, or to approve or edit there, run:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/crew.mjs" server open
```

It starts the server if needed and opens the page with its key. It only opens the page: the user still presses the button. Never start a server or open the page unasked.

If the paths above still start with `$`, this host did not expand them. Tell the user to run `crew dashboard` or `crew server open` in a terminal: the CLI works there on every host.
