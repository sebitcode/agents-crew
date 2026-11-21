#!/usr/bin/env node
// PreToolUse hook (Claude Code): blocks a crew-* dispatch that does not set
// both `model` and `effort`, so every specialist runs on a deliberate route.
// Also shows the user a one-line notice per dispatch and logs it to
// ~/.agents-crew/log.jsonl (see scripts/crew-log.mjs).
// Fails open: any error means "allow".
// Codex plugins have no subagents, so this never fires there.
// Set AGENTS_CREW_MODE=off to disable the gate, AGENTS_CREW_LOG=off to stop logging.
//
// It does not check for a dispatch table in the lead's reply: in testing,
// leads often keep that table in their private reasoning, and blocking on it
// made them skip the crew entirely. The skill asks for the table in the
// final report instead.

import { crewMode, logEvent, notify, readStdin, roleOf, shorten } from "./lib.mjs";

const NO_ROUTE =
  "Agents Crew: set both `model` and `effort` from routing table, then dispatch again. " +
  "Do not do specialist work yourself.";

try {
  const input = await readStdin();
  const tool = input.tool_input ?? {};
  const role = (input.tool_name === "Agent" || input.tool_name === "Task") && roleOf(tool.subagent_type);

  if (role) {
    const base = {
      event: "dispatch",
      session_id: input.session_id,
      cwd: input.cwd,
      tool_use_id: input.tool_use_id,
      role,
      model: tool.model ?? null,
      effort: tool.effort ?? null,
      task: shorten(tool.description, 120),
    };
    const missing = ["model", "effort"].filter((k) => !tool[k]);

    if (crewMode() !== "off" && missing.length) {
      logEvent({ ...base, event: "blocked", reason: `missing ${missing.join(" and ")}` });
      notify(`crew ✗ ${role} blocked: missing ${missing.join(" and ")}`, {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: NO_ROUTE,
        },
      });
    } else {
      logEvent(base);
      const route = [tool.model ?? "inherit", tool.effort ?? "default"].join("/");
      notify(`crew → ${role} · ${route} · ${shorten(tool.description, 50)}`);
    }
  }
} catch {
  // Fail open.
}
