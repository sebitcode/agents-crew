#!/usr/bin/env node
// PreToolUse hook (Claude Code): blocks a crew-* dispatch that does not set
// both `model` and `effort`, so every specialist runs on a deliberate route.
// Fails open: any error means "allow".
// Codex plugins have no subagents, so this never fires there.
// Set AGENTS_CREW_MODE=off to disable.
//
// It does not check for a dispatch table in the lead's reply: in testing,
// leads often keep that table in their private reasoning, and blocking on it
// made them skip the crew entirely. The skill asks for the table in the
// final report instead.

import { crewMode, readStdin } from "./lib.mjs";

const NO_ROUTE =
  "Agents Crew: set both `model` and `effort` on every crew dispatch, from the " +
  "routing table of the crew-orchestrator skill, then dispatch again. " +
  "Do not do the specialist's work yourself instead.";

function check(input) {
  if (crewMode() === "off") return null;
  if (input.tool_name !== "Agent" && input.tool_name !== "Task") return null;
  const tool = input.tool_input ?? {};
  if (!/crew-/.test(String(tool.subagent_type ?? ""))) return null;
  return tool.model && tool.effort ? null : NO_ROUTE;
}

try {
  const reason = check(await readStdin());
  if (reason) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }),
    );
  }
} catch {
  // Fail open.
}
