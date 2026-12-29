#!/usr/bin/env node
// UserPromptSubmit hook for Claude Code and Codex.
// Adds a short reminder on every prompt so the lead keeps orchestrating
// after long sessions or context compaction.
// Opt out per prompt by starting it with "/solo", "solo:" or "no crew:".
// Set AGENTS_CREW_MODE=off to disable entirely.
// Also nudges (silently) to save notes, todos and memories when the context grows large, and adds the
// matching memories and notes; see scripts/lib/notes.mjs.

import { crewMode, loadConfig, readStdin, emit } from "./lib.mjs";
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

const crewOn = crewMode() !== "off";
const nag = crewOn && !optedOut && !tooShort && !prompt.startsWith("/");

// Context notes (silent, additionalContext only): matching memories, relevant notes and a maintenance nudge.
// Lazy import, and only when a notes DB exists. AGENTS_CREW_NOTES=off disables it.
// A short prompt still gets matching memories (promptNotes leaves out the rest).
let noteText = "";
if (crewOn && !optedOut && prompt && !prompt.startsWith("/") && String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off") {
  try {
    noteText = await (await import("../lib/notes.mjs")).promptNotes({ cwd: input.cwd ?? process.cwd(), session: input.session_id, prompt });
  } catch {}
}

// Context-pressure reminder: large context, so record notes before a compaction. Needs no notes DB.
if (crewOn && !optedOut && String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off" && typeof input.transcript_path === "string") {
  try {
    const n = loadConfig(input.cwd ?? process.cwd()).notes;
    const nl = await import("../lib/notes.mjs");
    const text = nl.pressureNudge({
      session: input.session_id,
      transcriptPath: input.transcript_path,
      threshold: n.compact_threshold_tokens ?? nl.COMPACT_THRESHOLD,
      step: n.compact_step_tokens ?? nl.COMPACT_STEP,
    });
    if (text) noteText = [noteText, text].filter(Boolean).join("\n");
  } catch {}
}

if (nag || noteText) {
  emit(
    "UserPromptSubmit",
    [
      nag &&
        "Agents Crew: triage. If not trivial, follow `crew-orchestrator`: " +
          "set role, tier, effort per task. Delegate; do not do it yourself. " +
          "First show one line: `Triage: <size> (<signal>), <roles to dispatch, or no dispatch because ...>`. Unknown cause = Large.",
      noteText,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}
