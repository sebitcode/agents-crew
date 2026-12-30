#!/usr/bin/env node
// PreToolUse hook (Claude Code): blocks a crew-* dispatch that does not set
// both `model` and `effort`, so every specialist runs on a deliberate route.
// Also shows the user a one-line notice per dispatch and logs it to
// ~/.agents-crew/log.jsonl (see scripts/crew-log.mjs).
// Optional budget (config.json / .agents-crew.json `budget`): warns, never denies. Spend comes from
// the tail of the log (last 512 KB, no SQLite) so the hook stays fast and runs on Node 18.
// Fails open: any error means "allow".
// Codex plugins have no subagents, so this never fires there.
// Set AGENTS_CREW_MODE=off to disable the gate, AGENTS_CREW_LOG=off to stop logging.
//
// It does not check for a dispatch table in the lead's reply: in testing,
// leads often keep that table in their private reasoning, and blocking on it
// made them skip the crew entirely. The skill asks for the table in the
// final report instead.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { fmtUsd } from "../lib/format.mjs";
import { costUsd } from "../lib/pricing.mjs";
import { VALID_EFFORTS, VALID_MODELS, agentCatalog, crewMode, loadConfig, logEvent, logPath, notify, readStdin, roleOf, routeInfo, shorten } from "./lib.mjs";

const TAIL_BYTES = 512 * 1024;

// Last TAIL_BYTES of the log as complete lines ("" when unreadable).
function logTail() {
  let fd;
  try {
    fd = openSync(logPath(), "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    const text = buf.toString("utf8", 0, got);
    if (start === 0) return text;
    const nl = text.indexOf("\n"); // drop the partial first line
    return nl === -1 ? "" : text.slice(nl + 1);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

const localDay = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

// { session, daily } spend in USD from the log tail. Events without a priced breakdown count 0.
function spend(sessionId, pricing) {
  const models = new Map(); // tool_use_id -> alias from the dispatch event
  const dones = [];
  for (const line of logTail().split("\n")) {
    if (!line.includes('"dispatch"') && !line.includes('"done"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.event === "dispatch" && e.tool_use_id) models.set(e.tool_use_id, e.model);
      else if (e.event === "done") dones.push(e);
    } catch {}
  }
  const today = localDay(new Date());
  let session = 0;
  let daily = 0;
  for (const e of dones) {
    const c = costUsd({ ...e, model: models.get(e.tool_use_id) ?? e.model }, pricing);
    if (c == null) continue;
    if (sessionId && e.session_id === sessionId) session += c;
    const t = new Date(e.ts);
    if (!Number.isNaN(t.getTime()) && localDay(t) === today) daily += c;
  }
  return { session, daily };
}

// { messages: [...], over: bool } when a budget is set and a threshold is reached, else null.
function budgetStatus(input) {
  const { budget, userPricing: pricing } = loadConfig(input.cwd);
  if (budget.session_usd === undefined && budget.daily_usd === undefined) return null;
  const warnAt = budget.warn_at ?? 0.8;
  const used = spend(input.session_id, pricing);
  const messages = [];
  let over = false;
  for (const [key, label] of [["session_usd", "session"], ["daily_usd", "daily"]]) {
    const limit = budget[key];
    if (limit === undefined) continue;
    const spent = used[label === "session" ? "session" : "daily"];
    if (spent >= warnAt * limit) {
      messages.push(`Budget: ${fmtUsd(spent)} of ${fmtUsd(limit)} ${label} (${Math.round((spent / limit) * 100)}%)`);
      if (spent > limit) over = true;
    }
  }
  return messages.length ? { messages, over } : null;
}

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

    // User-managed roles: disabled roles and the plugin copy of an overridden role are denied in every mode.
    let userDeny = "";
    try {
      const cat = agentCatalog();
      if (cat.disabled.has(role)) {
        userDeny = `${role} is disabled by the user. Pick another role, or ask the user to run \`crew agents enable ${role}\`.`;
      } else if (/^agents-crew[:/]/.test(String(tool.subagent_type)) && cat.overridden.has(role)) {
        userDeny = `${role} has a user-edited version. Dispatch subagent_type "${role}" instead of "agents-crew:${role}".`;
      }
    } catch {}

    if (userDeny) {
      logEvent({ ...base, event: "blocked", reason: userDeny });
      notify(`crew ✗ ${role} blocked: ${userDeny}`, {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Agents Crew: ${userDeny}`,
        },
      });
    } else if (crewMode() !== "off" && bad.length) {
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
      let notice = `crew → ${role} · ${route} · ${shorten(tool.description, 50)}`;
      let extra = {};
      try {
        const b = budgetStatus(input);
        if (b) {
          notice += "\n" + b.messages.join("\n");
          if (b.over) {
            extra = { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Over budget: prefer cheaper tier or ask user." } };
          }
        }
      } catch {
        // Budget is advisory: ignore errors.
      }
      notify(notice, extra);
    }
  }
} catch {
  // Fail open.
}
