#!/usr/bin/env node
// SubagentStart hook for Claude Code and Codex. Runs when a subagent starts.
// For crew roles only, tells the subagent which optional companion tools
// (CodeGraph, Caveman) are present and how to use them. Detection only:
// it never installs or initialises anything.
// Also adds the memories with a trigger for that role and the `always` ones (scripts/lib/memories.mjs;
// AGENTS_CREW_NOTES=off).
// Optional: the crew works without it.
// Asks for a `Blocked:` line at the end of the report: what the agent could not do as told.
// Puts the user's rules for that role first (scripts/lib/rules.mjs), also with AGENTS_CREW_NOTES=off.
// Set AGENTS_CREW_MODE=off to disable.

import { crewMode, emit, logEvent, readStdin, roleOf, toolkit } from "./lib.mjs";
import { touchLease } from "../dashboard/lifecycle.mjs";
import { joinBlocks, subagentBlocks } from "../lib/inject.mjs";
import { loadRules } from "../lib/rules.mjs";

try {
  const input = await readStdin();
  // Heartbeat during long turns. Touch only; touchLease checks AGENTS_CREW_UI. No ensureServer: keep it cheap.
  if (crewMode() !== "off") touchLease(input.session_id);
  const role = roleOf(input.agent_type);
  // Proof the subagent really started: a dispatch that never gets one (e.g. "Agent type not found") is "not_started".
  // SubagentStart carries no tool_use_id; the DB pairs by session and role (or agent_id).
  if (role && crewMode() !== "off") {
    logEvent({ event: "started", session_id: input.session_id, agent_id: input.agent_id ?? null, role });
  }
  if (role && crewMode() !== "off") {
    const t = toolkit(input.cwd ?? process.cwd());
    const { lines: rules, unopened } = await loadRules(input.cwd ?? process.cwd(), role);
    let memoryLines = [];
    if (!unopened && String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off") {
      try {
        const { subagentMemories } = await import("../lib/memories.mjs");
        memoryLines = await subagentMemories(input.cwd ?? process.cwd(), role);
      } catch {
        // Optional.
      }
    }
    const blocks = subagentBlocks({ t, agentType: input.agent_type, memoryLines, rules });
    if (blocks.length) emit("SubagentStart", joinBlocks(blocks));
  }
} catch {
  // Printing nothing is a valid success.
}
