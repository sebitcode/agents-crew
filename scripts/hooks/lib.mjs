// Shared helpers for the Agents Crew hooks. No dependencies.
// A hook must never crash the session: every helper fails soft.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export function crewMode() {
  const mode = String(process.env.AGENTS_CREW_MODE ?? "strict").toLowerCase();
  return mode === "off" ? "off" : "strict";
}

export async function readStdin() {
  try {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function emit(hookEventName, additionalContext) {
  try {
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }),
    );
  } catch {
    // Ignore: printing nothing is a valid success.
  }
}

// Role id without the plugin namespace: "agents-crew:crew-scout" -> "crew-scout".
export function roleOf(agentType) {
  const match = String(agentType ?? "").match(/crew-[a-z0-9-]+/);
  return match ? match[0] : null;
}

export function logDir() {
  return process.env.AGENTS_CREW_LOG_DIR || join(homedir(), ".agents-crew");
}

export function logPath() {
  return join(logDir(), "log.jsonl");
}

function loggingOn() {
  return String(process.env.AGENTS_CREW_LOG ?? "on").toLowerCase() !== "off";
}

// Appends one event to the local JSONL log. Rotates at 5 MB (keeps one old file).
export function logEvent(event) {
  if (!loggingOn()) return;
  try {
    const dir = logDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const file = logPath();
    if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
      renameSync(file, join(dir, "log.1.jsonl"));
    }
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {
    // Logging is best effort.
  }
}

// Last `limit` parsed events of the log, oldest first.
export function readRecentEvents(limit = 500) {
  try {
    const lines = readFileSync(logPath(), "utf8").trim().split("\n").slice(-limit);
    return lines.flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

// Shows a one-line message to the user (Claude Code renders `systemMessage`).
export function notify(systemMessage, extra = {}) {
  try {
    process.stdout.write(JSON.stringify({ ...extra, systemMessage }));
  } catch {
    // Ignore.
  }
}

export function shorten(text, max = 60) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
