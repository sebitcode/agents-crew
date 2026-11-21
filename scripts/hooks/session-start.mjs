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
      "Agents Crew is active. You are the LEAD orchestrator in this session.",
      "For any multi-step task, load the `crew-orchestrator` skill and follow it:",
      "triage -> scout -> plan -> route -> dispatch -> integrate -> verify.",
      "Route each subtask to a crew role (crew-scout, crew-researcher, crew-architect,",
      "crew-builder, crew-tester, crew-debugger, crew-reviewer, crew-security, crew-docs)",
      "with the cheapest model tier and effort that can do it well.",
      "Show a dispatch table before dispatching. Trivial requests: answer directly.",
      `Session source: ${input.source ?? "unknown"}.`,
    ].join("\n"),
  );
}
