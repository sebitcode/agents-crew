// Shared helpers for the Agents Crew hooks. No dependencies.
// A hook must never crash the session: every helper fails soft.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILL = join(ROOT, "skills", "crew-orchestrator", "references");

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

// Role ids shipped in agents/*.md, read once per process.
let roleSet;
function knownRoles() {
  if (!roleSet) {
    try {
      roleSet = new Set(readdirSync(join(ROOT, "agents")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)));
    } catch {
      roleSet = new Set();
    }
  }
  return roleSet;
}

// Role id without the plugin namespace: "agents-crew:crew-scout" -> "crew-scout".
// Only this plugin's own roles count; other plugins' agents (e.g. "cavecrew-x") give null.
export function roleOf(agentType) {
  const match = String(agentType ?? "").match(/^(?:agents-crew[:/])?(crew-[a-z0-9-]+)$/);
  return match && knownRoles().has(match[1]) ? match[1] : null;
}

export function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

// Markdown table rows as arrays of trimmed cells (header and divider skipped).
export function tableRows(text, heading) {
  const start = text.indexOf(heading);
  if (start === -1) return [];
  const rows = [];
  for (const line of text.slice(start).split(/\r?\n/).slice(1)) {
    if (line.startsWith("#")) break;
    if (!line.startsWith("|") || /^\|\s*-/.test(line)) continue;
    rows.push(line.split("|").slice(1, -1).map((c) => c.trim().replace(/`/g, "")));
  }
  return rows.slice(1); // drop header
}

export const VALID_MODELS = ["haiku", "sonnet", "opus", "fable"];
export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// Default route per role from routing.md (first row per role wins; builder has a
// fast/low variant) and tier -> Claude Code model from platforms.md.
export function routeInfo() {
  const routes = new Map();
  const variants = new Map();
  for (const [role, tier, effort, , when] of tableRows(readText(join(SKILL, "routing.md")), "## Default route per role")) {
    if (!routes.has(role)) routes.set(role, { tier, effort });
    else variants.set(role, `${tier}/${effort} for ${String(when ?? "").toLowerCase()}`);
  }
  const tierModel = new Map();
  for (const r of tableRows(readText(join(SKILL, "platforms.md")), "## Claude Code")) {
    if (r.length >= 2) tierModel.set(r[0], r[1]);
  }
  return { routes, variants, tierModel };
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
    const posix = process.platform !== "win32";
    if (!existsSync(dir)) mkdirSync(dir, posix ? { recursive: true, mode: 0o700 } : { recursive: true });
    const file = logPath();
    if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
      renameSync(file, join(dir, "log.1.jsonl"));
    }
    const fresh = posix && !existsSync(file);
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
    if (fresh) chmodSync(file, 0o600);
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

// Optional companion tools (CodeGraph, Caveman). Detection only: never installs or inits.
function onPath(name) {
  const dirs = String(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  const exts = process.platform === "win32"
    ? ["", ...String(process.env.PATHEXT || ".exe;.cmd;.bat").split(";").filter(Boolean)]
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      if (existsSync(join(dir, name + ext))) return true;
    }
  }
  return false;
}

// Nearest `name` directory at `start` or any ancestor, or false.
function findUp(start, name) {
  let dir = start;
  for (let i = 0; i < 64; i++) {
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Not here; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

export function toolkit(cwd) {
  try {
    const start = String(cwd || process.cwd());
    const home = join(homedir(), ".caveman", "bin");
    return {
      codegraph: onPath("codegraph"),
      codegraphIndex: findUp(start, ".codegraph"),
      caveman: onPath("caveman"),
      blocks:
        onPath("caveman-blocks") ||
        existsSync(join(home, "caveman-blocks")) ||
        existsSync(join(home, "caveman-blocks.exe")),
      blocksRepo: findUp(start, ".blocks"),
    };
  } catch {
    return { codegraph: false, codegraphIndex: false, caveman: false, blocks: false, blocksRepo: false };
  }
}

// Short instruction lines for the tools present. audience: "lead" | "crew".
export function toolkitLines(t, audience) {
  const lead = audience === "lead";
  const lines = [];
  if (t.codegraph && t.codegraphIndex) {
    lines.push(
      `CodeGraph index at ${t.codegraphIndex}. Locate code with \`codegraph explore "<symbols or question>"\` (or codegraph_explore MCP tool) before Grep/Glob. Grep/Glob for literal strings, non-code files (md, json, yaml) and misses.`,
    );
  } else if (t.codegraph && lead) {
    lines.push("CodeGraph installed, repo not indexed. Suggest user run `codegraph init`; never run it yourself.");
  }
  if (t.caveman) {
    lines.push(
      "Caveman on PATH. Noisy command (tests, builds, long logs): `caveman shrink -- <cmd>`. Output marked <<ccr:...>> is compacted: recover with caveman_retrieve tool when exact bytes needed.",
    );
  }
  if (t.blocks && t.blocksRepo) {
    lines.push(
      `Caveman Blocks in ${t.blocksRepo}: check .blocks/INDEX.md before writing a throwaway script; run with \`caveman-blocks run <block> ...\`.`,
    );
  } else if (t.blocks && lead) {
    lines.push("Caveman Blocks installed, repo not initialised. User may run `caveman-blocks init`; never run it yourself.");
  }
  return lines;
}

// Short status block shown to the user at session start. Plain ASCII marks.
export function statusSummary({ version, roles, mode, t, ui }) {
  const mark = (on) => (on ? "[on]" : "[off]");
  const logOn = loggingOn();
  const guardOn = String(process.env.AGENTS_CREW_BG_GUARD ?? "crew").toLowerCase() !== "off";
  const tool = (ok, name) => (ok ? `[on] ${name}` : `[--] ${name} (not installed)`);
  const home = logDir().replace(homedir(), "~").replace(/\\/g, "/");
  let dash = "";
  if (ui?.state === "running" || ui?.state === "starting") dash = `  [on] dashboard ${ui.url}`;
  else if (ui?.state === "off") dash = "  [off] dashboard (AGENTS_CREW_UI=off)";
  else if (ui?.state === "busy") dash = `  [--] dashboard (port ${ui.port} busy; set AGENTS_CREW_UI_PORT)`;
  else if (ui?.state === "unsupported") dash = "  [--] dashboard (Node 22.13+ needed)";
  const lines = [
    `Agents Crew v${version} · ${roles} roles · mode ${mode}`,
    `Global:  ${tool(t.codegraph, "codegraph")}  ${tool(t.caveman, "caveman")}  ${tool(t.blocks, "caveman-blocks")}  ${mark(logOn)} crew log (${home})  ${mark(guardOn)} bg guard${dash}`,
  ];
  const repo = [];
  const enable = [];
  if (t.codegraph) {
    repo.push(`${mark(t.codegraphIndex)} CodeGraph index`);
    if (!t.codegraphIndex) enable.push("`codegraph init` (index this repo)");
  } else enable.push("install codegraph (see its docs)");
  if (t.blocks) {
    repo.push(`${mark(t.blocksRepo)} Caveman Blocks`);
    if (!t.blocksRepo) enable.push("`caveman-blocks init` (repo blocks)");
  } else enable.push("install caveman-blocks (see caveman docs)");
  if (!t.caveman) enable.push("install caveman (see its docs)");
  if (!logOn) enable.push("AGENTS_CREW_LOG=on (crew log)");
  if (!guardOn) enable.push("AGENTS_CREW_BG_GUARD=crew (bg guard)");
  if (ui?.state === "off") enable.push("unset AGENTS_CREW_UI (dashboard)");
  if (mode === "off") enable.push("unset AGENTS_CREW_MODE (crew protocol)");
  if (repo.length) lines.push(`Repo:    ${repo.join("  ")}`);
  if (enable.length) lines.push(`Enable:  ${enable.join(" · ")}`);
  lines.push("Toggle:  AGENTS_CREW_MODE / AGENTS_CREW_LOG / AGENTS_CREW_BG_GUARD / AGENTS_CREW_UI = off · AGENTS_CREW_STATUS=off hides this");
  return lines.join("\n");
}
