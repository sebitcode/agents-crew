#!/usr/bin/env node
// Background-process guard for crew subagents (Claude Code).
//
// PreToolUse (Bash|PowerShell|Monitor): denies a crew role starting anything
// that outlives the call: `run_in_background`, the Monitor tool, or a
// detached shell command (nohup, setsid, disown, trailing `&`, Start-Process,
// `start /b`).
//
// SubagentStop: if a crew role still has background tasks running, blocks the
// stop once and tells it to stop them. If it stops again with tasks still
// running, lets it go, logs a "leak" event and shows the user a warning.
//
// Scope: crew-* roles only. AGENTS_CREW_BG_GUARD=all covers every subagent,
// =off disables the guard. Fails open.

import { readFileSync, statSync } from "node:fs";
import { logEvent, notify, readStdin, roleOf, shorten } from "./lib.mjs";

const scope = String(process.env.AGENTS_CREW_BG_GUARD ?? "crew").toLowerCase();

const DETACHED = [
  /\bnohup\b/i,
  /\bsetsid\b/i,
  /\bdisown\b/i,
  /\bStart-Process\b/i,
  /\bstart\s+(\/b|\/min|"")/i,
  /(^|[^&|>])&\s*($|\n|;|\))/, // bash: `cmd &` (not &&, not >&, not |&)
];

const DENY =
  "Agents Crew: crew roles must not start background or detached processes " +
  "(run_in_background, Monitor, nohup, setsid, disown, trailing &, Start-Process, start /b). " +
  "They outlive you and keep running. Run in the foreground with a timeout, or tell the lead " +
  "what must run long and let the lead start it.";

// Commands this agent ran with run_in_background, read from its transcript.
function backgroundCommands(transcriptPath) {
  const found = new Set();
  try {
    if (!transcriptPath || statSync(transcriptPath).size > 20 * 1024 * 1024) return found;
    for (const line of readFileSync(transcriptPath, "utf8").split("\n")) {
      if (!line.includes("run_in_background")) continue;
      try {
        for (const c of JSON.parse(line).message?.content ?? []) {
          if (c?.type === "tool_use" && c.input?.run_in_background === true && c.input.command) {
            found.add(String(c.input.command));
          }
        }
      } catch {
        // Skip bad lines.
      }
    }
  } catch {
    // No transcript: nothing attributed to this agent.
  }
  return found;
}

function inScope(agentType) {
  if (scope === "off" || !agentType) return null;
  const role = roleOf(agentType);
  if (role) return role;
  return scope === "all" ? String(agentType) : null;
}

function startsBackground(input) {
  const tool = input.tool_input ?? {};
  if (input.tool_name === "Monitor") return "Monitor";
  if (tool.run_in_background === true) return "run_in_background";
  // Quoted text is data (a grep pattern, an echo), not a command: blank it before matching.
  const cmd = String(tool.command ?? "").replace(/"[^"]*"|'[^']*'/g, '""');
  const hit = DETACHED.find((re) => re.test(cmd));
  return hit ? `detached command (${shorten(cmd, 40)})` : null;
}

try {
  const input = await readStdin();
  const who = inScope(input.agent_type);

  if (who && input.hook_event_name === "PreToolUse") {
    const what = startsBackground(input);
    if (what) {
      logEvent({ event: "bg_blocked", session_id: input.session_id, agent_id: input.agent_id, role: who, what });
      notify(`crew ✗ ${who} tried to start a background process: ${what}`, {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: DENY,
        },
      });
    }
  } else if (who && input.hook_event_name === "SubagentStop") {
    const running = (input.background_tasks ?? []).filter(
      (t) => t && t.type !== "subagent" && t.status === "running" && t.id !== input.agent_id,
    );
    // Only tasks this agent started (found in its own transcript), never the
    // lead's tasks such as a dev server.
    const started = backgroundCommands(input.agent_transcript_path);
    const mine = running.filter((t) => started.has(String(t.command ?? "")));

    if (mine.length) {
      const list = mine.map((t) => `${t.id} (${shorten(t.command ?? t.description, 50)})`).join(", ");
      if (!input.stop_hook_active) {
        process.stdout.write(
          JSON.stringify({
            decision: "block",
            reason:
              `Agents Crew: background tasks you started are still running: ${list}. ` +
              "Stop each one (TaskStop with its id, or kill the process) before you finish, " +
              "and say in your report that you stopped them.",
          }),
        );
      } else {
        logEvent({ event: "leak", session_id: input.session_id, agent_id: input.agent_id, role: who, tasks: list });
        notify(`crew ⚠ ${who} finished with background tasks still running: ${list}. Stop them with TaskStop.`);
      }
    }
  }
} catch {
  // Fail open.
}
