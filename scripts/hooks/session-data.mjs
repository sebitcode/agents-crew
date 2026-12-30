#!/usr/bin/env node
// Second SessionStart hook for Claude Code and Codex: the stored memories, todos and context notes, in an
// output of its own, because the host's size limit counts per hook output. It runs at the same time as
// session-start.mjs, in no set order, and is the only one of the two that writes: it prunes, counts the
// uses and keeps the ids injected in the session. No DB or nothing to show: no output.
// Optional: the crew works without it.
// AGENTS_CREW_MODE=off or AGENTS_CREW_NOTES=off disables it.

import { crewMode, emit, readStdin } from "./lib.mjs";
import { joinBlocks, sessionDataBlocks } from "../lib/inject.mjs";

try {
  const input = await readStdin();
  if (crewMode() !== "off" && String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off") {
    const nl = await import("../lib/notes.mjs");
    const session = input.session_id;
    // The injected text may be gone from context: let memories and notes be injected again.
    if (input.source === "compact" || input.source === "clear") nl.resetInjected(session);
    const notes = await nl.sessionNotes(input.cwd ?? process.cwd(), undefined, session);
    if (input.source === "compact") nl.resetPressure(session);
    const built = sessionDataBlocks({ notes });
    if (built.blocks.length) emit("SessionStart", joinBlocks(built.blocks));
    // What was left out for size may still be injected by a prompt.
    nl.forgetInjected(session, (notes?.ids ?? []).slice(built.shown), (notes?.memories?.shown ?? []).slice(built.memories).map((m) => m.id));
  }
} catch {
  // Printing nothing is a valid success.
}
