#!/usr/bin/env node
// PostToolUse (Agent|Task) and SubagentStop hook (Claude Code).
// Records when a crew specialist launches and finishes, with the resolved
// model, duration and token use, in ~/.agents-crew/log.jsonl, and shows the
// user a one-line notice when a specialist finishes.
// Ignores every non-crew agent. Never blocks anything. Fails silent.
// Set AGENTS_CREW_LOG=off to stop logging.

import { readFileSync, statSync } from "node:fs";
import { touchLease } from "../dashboard/lifecycle.mjs";
import { logEvent, notify, readRecentEvents, readStdin, roleOf } from "./lib.mjs";

const MAX_TRANSCRIPT_BYTES = 20 * 1024 * 1024;

const n = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

// Token breakdown fields of a usage object (or all null).
const BREAKDOWN = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"];
const breakdownOf = (u) => Object.fromEntries(BREAKDOWN.map((k) => [k, u?.[k] ?? null]));

// "ok" or "failed" from the Agent tool_response status; null when it says neither.
function outcomeOf(res) {
  const status = String(res?.status ?? "").toLowerCase();
  if (status === "completed") return "ok";
  if (status === "failed" || status === "error") return "failed";
  return null;
}

function parseResponse(response) {
  if (response && typeof response === "object") return response;
  try {
    return JSON.parse(String(response ?? ""));
  } catch {
    return {};
  }
}

// Sums token usage over the subagent's own transcript. Returns the total plus the breakdown
// (input, output, cache read, cache writes with the 5m/1h split), or null.
// Cache writes without a split count as 5m.
function usageOf(transcriptPath) {
  try {
    if (!transcriptPath || statSync(transcriptPath).size > MAX_TRANSCRIPT_BYTES) return null;
    const seen = new Set();
    let total = 0;
    let input = 0;
    let output = 0;
    let read = 0;
    let w5 = 0;
    let w1 = 0;
    for (const line of readFileSync(transcriptPath, "utf8").split("\n")) {
      if (!line.includes('"usage"')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = entry.message;
      if (!msg?.usage || seen.has(msg.id)) continue; // one count per API message
      seen.add(msg.id);
      const u = msg.usage;
      total += (u.input_tokens ?? 0) + (u.output_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      input += n(u.input_tokens);
      output += n(u.output_tokens);
      read += n(u.cache_read_input_tokens);
      const created = n(u.cache_creation_input_tokens);
      const m5 = n(u.cache_creation?.ephemeral_5m_input_tokens);
      const h1 = n(u.cache_creation?.ephemeral_1h_input_tokens);
      w1 += h1;
      w5 += m5 + Math.max(0, created - m5 - h1); // no split, or a remainder: 5m
    }
    if (!total) return null;
    return {
      tokens: total,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: read,
      cache_write_tokens: w5 + w1,
      cache_write_5m_tokens: w5,
      cache_write_1h_tokens: w1,
    };
  } catch {
    return null;
  }
}

function formatDuration(ms) {
  if (ms == null) return "";
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function formatTokens(n) {
  if (!n) return "";
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`;
}

try {
  const input = await readStdin();
  try {
    touchLease(input.session_id); // heartbeat only; no-op when the dashboard is off
  } catch {}

  // Two orders exist:
  // - Foreground agent: SubagentStop fires first (no launch logged yet), then
  //   PostToolUse with status "completed". SubagentStop only records tokens
  //   ("stop"); PostToolUse closes the row and notifies.
  // - Background agent: PostToolUse fires at launch ("launched"), then
  //   SubagentStop when it ends; SubagentStop closes the row and notifies.
  if (input.hook_event_name === "PostToolUse") {
    const role = roleOf(input.tool_input?.subagent_type);
    if (role) {
      const res = parseResponse(input.tool_response);
      const async = res.isAsync === true || res.status === "async_launched";
      const base = {
        session_id: input.session_id,
        tool_use_id: input.tool_use_id,
        agent_id: res.agentId ?? null,
        role,
        resolved_model: res.resolvedModel ?? null,
      };
      if (async) {
        logEvent({ event: "launched", ...base });
      } else {
        const stop = readRecentEvents().reverse().find((e) => e.event === "stop" && e.agent_id === res.agentId);
        const duration = res.totalDurationMs ?? input.duration_ms ?? null;
        const tokens = stop?.tokens ?? res.totalTokens ?? null;
        logEvent({ event: "done", ...base, duration_ms: duration, tokens, ...breakdownOf(stop), outcome: outcomeOf(res) });
        const parts = [role, formatDuration(duration), formatTokens(tokens)].filter(Boolean);
        notify(`crew ✓ ${parts.join(" · ")}`);
      }
    }
  } else if (input.hook_event_name === "SubagentStop") {
    const role = roleOf(input.agent_type);
    if (role) {
      const events = readRecentEvents();
      const launch = [...events].reverse().find((e) => e.event === "launched" && e.agent_id === input.agent_id);
      const usage = usageOf(input.agent_transcript_path);
      const tokens = usage?.tokens ?? null;
      if (!launch) {
        // Foreground agent: PostToolUse follows and closes the row.
        logEvent({ event: "stop", session_id: input.session_id, agent_id: input.agent_id ?? null, role, tokens, ...breakdownOf(usage) });
        process.exit(0);
      }
      // Duration from this agent's dispatch (or launch) earlier in the log.
      const dispatch = [...events].reverse().find((e) => e.event === "dispatch" && e.tool_use_id === launch.tool_use_id);
      const start = Date.parse(dispatch?.ts ?? launch.ts ?? "");
      const duration = Number.isNaN(start) ? null : Date.now() - start;
      logEvent({
        event: "done",
        session_id: input.session_id,
        tool_use_id: launch.tool_use_id ?? null,
        agent_id: input.agent_id ?? null,
        role,
        resolved_model: launch.resolved_model ?? null,
        duration_ms: duration,
        tokens,
        ...breakdownOf(usage),
        outcome: null, // background run: the stop event carries no status
      });
      const parts = [role, formatDuration(duration), formatTokens(tokens)].filter(Boolean);
      notify(`crew ✓ ${parts.join(" · ")}`);
    }
  }
} catch {
  // Fail silent.
}
