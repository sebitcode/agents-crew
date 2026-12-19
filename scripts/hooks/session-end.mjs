#!/usr/bin/env node
// SessionEnd hook for Claude Code and Codex.
// Drops this chat's dashboard lease. Prints nothing. The dashboard server
// watches the leases and stops itself when none is live.

import { readStdin } from "./lib.mjs";
import { removeLease } from "../dashboard/lifecycle.mjs";

try {
  const input = await readStdin();
  removeLease(input.session_id);
} catch {
  // Never fail the session.
}
