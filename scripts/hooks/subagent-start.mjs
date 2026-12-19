#!/usr/bin/env node
// SubagentStart hook for Claude Code and Codex. Runs when a subagent starts.
// For crew roles only, tells the subagent which optional companion tools
// (CodeGraph, Caveman) are present and how to use them. Detection only:
// it never installs or initialises anything.
// Optional: the crew works without it.
// Set AGENTS_CREW_MODE=off to disable.

import { crewMode, emit, readStdin, roleOf, toolkit, toolkitLines } from "./lib.mjs";
import { touchLease } from "../dashboard/lifecycle.mjs";

try {
  const input = await readStdin();
  // Heartbeat during long turns. Touch only; touchLease checks AGENTS_CREW_UI. No ensureServer: keep it cheap.
  if (crewMode() !== "off") touchLease(input.session_id);
  if (roleOf(input.agent_type) && crewMode() !== "off") {
    const lines = toolkitLines(toolkit(input.cwd ?? process.cwd()), "crew");
    if (lines.length) emit("SubagentStart", ["Toolkit:", ...lines].join("\n"));
  }
} catch {
  // Printing nothing is a valid success.
}
