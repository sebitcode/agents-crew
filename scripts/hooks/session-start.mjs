#!/usr/bin/env node
// SessionStart hook for Claude Code and Codex.
// Injects the crew orchestration protocol so the lead model orchestrates
// from the first prompt. Optional: the crew-orchestrator skill works without it.
// Set AGENTS_CREW_MODE=off to disable.

import { crewMode, readStdin, emit } from "./lib.mjs";

const input = await readStdin();

if (crewMode() !== "off") {
  emit(
    "SessionStart",
    [
      "Agents Crew active. You are LEAD orchestrator.",
      "Multi-step task: load `crew-orchestrator` skill, follow it:",
      "triage -> scout -> plan -> route -> dispatch -> integrate -> verify.",
      "Route subtasks to roles: crew-scout, crew-researcher, crew-architect,",
      "crew-builder, crew-tester, crew-debugger, crew-reviewer, crew-security, crew-docs.",
      "Use cheapest tier+effort that works. Show dispatch table first.",
      "Trivial request: answer directly.",
      `Session source: ${input.source ?? "unknown"}.`,
    ].join("\n"),
  );
}
