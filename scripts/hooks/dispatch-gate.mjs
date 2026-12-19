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

import { VALID_EFFORTS, VALID_MODELS, crewMode, logEvent, notify, readStdin, roleOf, routeInfo, shorten } from "./lib.mjs";

// Default route for a role, from routing.md + platforms.md: "fast/low = model haiku, effort low".
function defaultRoute(role, cwd) {
  try {
    const { routes, tierModel } = routeInfo(cwd);
    const r = routes.get(role);
    if (!r) return "";
    const model = tierModel.get(r.tier);
    return ` Default: ${r.tier}/${r.effort} = model ${model ?? "?"}, effort ${r.effort}.`;
  } catch {
    return "";
  }
}

// Problems with model/effort, or [] when both are valid.
function problems(tool) {
  const out = [];
  for (const [field, valid] of [["model", VALID_MODELS], ["effort", VALID_EFFORTS]]) {
    const v = tool[field];
    if (v == null || v === "") out.push(`missing ${field} (use ${valid.join("|")})`);
    else if (!valid.includes(v)) out.push(`invalid ${field} ${JSON.stringify(v)} (use ${valid.join("|")})`);
  }
  return out;
}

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
    const bad = problems(tool);

    if (crewMode() !== "off" && bad.length) {
      const reason = `${role}: ${bad.join("; ")}.${defaultRoute(role, input.cwd)}`;
      logEvent({ ...base, event: "blocked", reason: bad.join("; ") });
      notify(`crew ✗ ${role} blocked: ${bad.join("; ")}`, {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Agents Crew: ${reason} Set both from routing table, then dispatch again. Do not do specialist work yourself.`,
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
