#!/usr/bin/env node
// UserPromptSubmit hook for Claude Code and Codex.
// Adds a short reminder on every prompt so the lead keeps orchestrating
// after long sessions or context compaction.
// Opt out per prompt by starting it with "solo" or writing "no crew".
// Set AGENTS_CREW_MODE=off to disable entirely.

import { crewMode, readStdin, emit } from "./lib.mjs";

const input = await readStdin();
const prompt = String(input.prompt ?? "").trim();

const optedOut = /^solo\b/i.test(prompt) || /\bno crew\b/i.test(prompt);
const tooShort = prompt.length < 12; // "ok", "yes", "continue"...

if (crewMode() !== "off" && !optedOut && !tooShort && !prompt.startsWith("/")) {
  emit(
    "UserPromptSubmit",
    "Agents Crew: triage. If not trivial, follow `crew-orchestrator`: " +
      "set role, tier, effort per task. Delegate; do not do it yourself.",
  );
}
