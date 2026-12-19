#!/usr/bin/env node
// UserPromptSubmit hook for Claude Code and Codex.
// Adds a short reminder on every prompt so the lead keeps orchestrating
// after long sessions or context compaction.
// Opt out per prompt by starting it with "/solo", "solo:" or "no crew:".
// Set AGENTS_CREW_MODE=off to disable entirely.

import { crewMode, readStdin, emit } from "./lib.mjs";
import { ensureServer, touchLease } from "../dashboard/lifecycle.mjs";

const input = await readStdin();

// Heartbeat for the dashboard lease; restarts the server after an expiry. Prints nothing.
if (crewMode() !== "off") {
  try {
    if (touchLease(input.session_id)) ensureServer();
  } catch {}
}
const prompt = String(input.prompt ?? "").trim();

const optedOut = /^(\/solo\b|solo:|no crew:)/i.test(prompt);
const tooShort = prompt.length < 12 || (prompt.endsWith("?") && prompt.length < 80); // "ok", "continue", short questions

if (crewMode() !== "off" && !optedOut && !tooShort && !prompt.startsWith("/")) {
  emit(
    "UserPromptSubmit",
    "Agents Crew: triage. If not trivial, follow `crew-orchestrator`: " +
      "set role, tier, effort per task. Delegate; do not do it yourself.",
  );
}
