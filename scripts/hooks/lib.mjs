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

export const VALID_TIERS = ["fast", "balanced", "deep", "frontier"];

// Nearest regular file `name` at `start` or any ancestor, or "".
function findUpFile(start, name) {
  let dir = start;
  for (let i = 0; i < 64; i++) {
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "";
}

// Optional route overrides: user file <logDir>/config.json, then repo file
// .agents-crew.json (nearest to cwd). Repo wins. Invalid entries are skipped with a warning.
// Returns { routes: Map role -> {tier?, effort?, source: {tier?, effort?}}, models: Map tier -> model,
//           modelSources: Map tier -> "user"|"repo", sources: [paths], warnings: [], count,
//           pricing: { "<model id or alias, lowercase>": { in?, out?, cw5m?, cw1h?, cr? } } (USD per MTok),
//           budget: { session_usd?, daily_usd?, warn_at? } (USD; warn_at is a fraction in (0,1], default 0.8
//           once a budget is set; repo file wins per field),
//           backup: { enabled?: boolean, keep_days?: integer >= 1, max_mb?: number > 0 } (session transcript backups;
//           repo file wins per field),
//           notes: { compact_threshold_tokens?: integer >= 10000, compact_step_tokens?: integer >= 10000 }
//           (context-pressure reminder; repo file wins per field) }.
export function loadConfig(cwd) {
  const cfg = { routes: new Map(), models: new Map(), modelSources: new Map(), sources: [], warnings: [], count: 0, pricing: {}, budget: {}, backup: {}, notes: {} };
  try {
    const files = [["user", join(logDir(), "config.json")]];
    const repo = findUpFile(String(cwd || process.cwd()), ".agents-crew.json");
    if (repo) files.push(["repo", repo]);
    for (const [kind, path] of files) {
      let text;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        continue; // absent or unreadable: not an override file
      }
      cfg.sources.push(path);
      const warn = (msg) => cfg.warnings.push(`${path}: ${msg}`);
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        warn("invalid JSON, ignored");
        continue;
      }
      const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
      if (!isObj(data)) {
        warn("top level must be an object, ignored");
        continue;
      }
      if (data.routes !== undefined && !isObj(data.routes)) warn("routes must be an object, ignored");
      else {
        for (const [role, entry] of Object.entries(data.routes ?? {})) {
          if (!knownRoles().has(role)) {
            warn(`unknown role ${JSON.stringify(role)}, skipped`);
            continue;
          }
          if (!isObj(entry)) {
            warn(`routes.${role} must be an object, skipped`);
            continue;
          }
          for (const [field, valid] of [["tier", VALID_TIERS], ["effort", VALID_EFFORTS]]) {
            if (entry[field] === undefined) continue;
            if (!valid.includes(entry[field])) {
              warn(`routes.${role}.${field} ${JSON.stringify(entry[field])} invalid (use ${valid.join("|")}), skipped`);
              continue;
            }
            const cur = cfg.routes.get(role) ?? { source: {} };
            cur[field] = entry[field];
            cur.source[field] = kind;
            cfg.routes.set(role, cur);
            cfg.count++;
          }
          for (const k of Object.keys(entry)) if (k !== "tier" && k !== "effort") warn(`routes.${role}.${k} unknown key, skipped`);
        }
      }
      if (data.models !== undefined && !isObj(data.models)) warn("models must be an object, ignored");
      else {
        for (const [tier, model] of Object.entries(data.models ?? {})) {
          if (!VALID_TIERS.includes(tier)) {
            warn(`models.${tier} unknown tier, skipped`);
            continue;
          }
          if (!VALID_MODELS.includes(model)) {
            warn(`models.${tier} ${JSON.stringify(model)} invalid (use ${VALID_MODELS.join("|")}), skipped`);
            continue;
          }
          cfg.models.set(tier, model);
          cfg.modelSources.set(tier, kind);
          cfg.count++;
        }
      }
      if (data.pricing !== undefined && !isObj(data.pricing)) warn("pricing must be an object, ignored");
      else {
        for (const [model, entry] of Object.entries(data.pricing ?? {})) {
          if (!isObj(entry)) {
            warn(`pricing.${model} must be an object, skipped`);
            continue;
          }
          const clean = {};
          let bad = false;
          for (const [k, v] of Object.entries(entry)) {
            if (!["in", "out", "cw5m", "cw1h", "cr"].includes(k)) warn(`pricing.${model}.${k} unknown key, skipped`);
            else if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
              warn(`pricing.${model}.${k} ${JSON.stringify(v)} must be a number >= 0, entry skipped`);
              bad = true;
            } else clean[k] = v;
          }
          if (bad) continue;
          if (!Object.keys(clean).length) {
            warn(`pricing.${model} has no prices, skipped`);
            continue;
          }
          const key = model.toLowerCase();
          cfg.pricing[key] = { ...cfg.pricing[key], ...clean };
        }
      }
      if (data.budget !== undefined && !isObj(data.budget)) warn("budget must be an object, ignored");
      else {
        for (const [k, v] of Object.entries(data.budget ?? {})) {
          if (k === "session_usd" || k === "daily_usd") {
            if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) warn(`budget.${k} ${JSON.stringify(v)} must be a number > 0, skipped`);
            else cfg.budget[k] = v;
          } else if (k === "warn_at") {
            if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 1) warn(`budget.warn_at ${JSON.stringify(v)} must be a number > 0 and <= 1, skipped`);
            else cfg.budget.warn_at = v;
          } else warn(`budget.${k} unknown key, skipped`);
        }
      }
      if (data.backup !== undefined && !isObj(data.backup)) warn("backup must be an object, ignored");
      else {
        for (const [k, v] of Object.entries(data.backup ?? {})) {
          if (k === "enabled") {
            if (typeof v !== "boolean") warn(`backup.enabled ${JSON.stringify(v)} must be true or false, skipped`);
            else cfg.backup.enabled = v;
          } else if (k === "keep_days") {
            if (!Number.isInteger(v) || v < 1) warn(`backup.keep_days ${JSON.stringify(v)} must be an integer >= 1, skipped`);
            else cfg.backup.keep_days = v;
          } else if (k === "max_mb") {
            if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) warn(`backup.max_mb ${JSON.stringify(v)} must be a number > 0, skipped`);
            else cfg.backup.max_mb = v;
          } else warn(`backup.${k} unknown key, skipped`);
        }
      }
      if (data.notes !== undefined && !isObj(data.notes)) warn("notes must be an object, ignored");
      else {
        for (const [k, v] of Object.entries(data.notes ?? {})) {
          if (k === "compact_threshold_tokens" || k === "compact_step_tokens") {
            if (!Number.isInteger(v) || v < 10000) warn(`notes.${k} ${JSON.stringify(v)} must be an integer >= 10000, skipped`);
            else cfg.notes[k] = v;
          } else warn(`notes.${k} unknown key, skipped`);
        }
      }
    }
    if ((cfg.budget.session_usd !== undefined || cfg.budget.daily_usd !== undefined) && cfg.budget.warn_at === undefined) cfg.budget.warn_at = 0.8;
  } catch {
    // Fail soft: defaults only.
  }
  return cfg;
}

// Default route per role from routing.md (first row per role wins; builder has a
// fast/low variant) and tier -> Claude Code model from platforms.md, then config overrides.
// `routeSource`: role -> "default" | "user" | "repo" (highest layer that set a field).
export function routeInfo(cwd) {
  const routes = new Map();
  const routeSource = new Map();
  const variants = new Map();
  for (const [role, tier, effort, , when] of tableRows(readText(join(SKILL, "routing.md")), "## Default route per role")) {
    if (!routes.has(role)) {
      routes.set(role, { tier, effort });
      routeSource.set(role, "default");
    }
    else variants.set(role, `${tier}/${effort} for ${String(when ?? "").toLowerCase()}`);
  }
  const tierModel = new Map();
  const modelSource = new Map();
  for (const r of tableRows(readText(join(SKILL, "platforms.md")), "## Claude Code")) {
    if (r.length >= 2) {
      tierModel.set(r[0], r[1]);
      modelSource.set(r[0], "default");
    }
  }
  const config = loadConfig(cwd);
  for (const [role, o] of config.routes) {
    const base = routes.get(role) ?? {};
    routes.set(role, { ...base, ...(o.tier && { tier: o.tier }), ...(o.effort && { effort: o.effort }) });
    routeSource.set(role, Object.values(o.source).includes("repo") ? "repo" : "user");
    variants.delete(role); // an override replaces the variant hint
  }
  for (const [tier, model] of config.models) {
    tierModel.set(tier, model);
    modelSource.set(tier, config.modelSources.get(tier));
  }
  return { routes, routeSource, variants, tierModel, modelSource, config };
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
// backups: { state: "on"|"off", count, bytes } or undefined (not reported).
export function statusSummary({ version, roles, mode, t, ui, config, notes, backups }) {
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
  let bk = "";
  if (backups?.state === "on") bk = `  [on] backups ${backups.count} (${(backups.bytes / 1048576).toFixed(1)} MB)`;
  else if (backups?.state === "off") bk = "  [off] backups";
  const lines = [
    `Agents Crew v${version} · ${roles} roles · mode ${mode}`,
    `Global:  ${tool(t.codegraph, "codegraph")}  ${tool(t.caveman, "caveman")}  ${tool(t.blocks, "caveman-blocks")}  ${mark(logOn)} crew log (${home})  ${mark(guardOn)} bg guard${bk}${dash}`,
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
  if (notes?.state === "on") repo.push(`[on] notes ${notes.count}`);
  else if (notes?.state === "unsupported") repo.push("[--] notes (Node 22.13+ needed)");
  if (!t.caveman) enable.push("install caveman (see its docs)");
  if (!logOn) enable.push("AGENTS_CREW_LOG=on (crew log)");
  if (!guardOn) enable.push("AGENTS_CREW_BG_GUARD=crew (bg guard)");
  if (ui?.state === "off") enable.push("unset AGENTS_CREW_UI (dashboard)");
  if (mode === "off") enable.push("unset AGENTS_CREW_MODE (crew protocol)");
  if (backups?.state === "off") enable.push("unset AGENTS_CREW_BACKUP / backup.enabled (session backups)");
  if (repo.length) lines.push(`Repo:    ${repo.join("  ")}`);
  // Shown whenever an override file is in use: a cloned repo's .agents-crew.json can raise cost.
  if (config?.sources?.length) {
    lines.push(`Config:  ${config.sources.join(", ")} (${config.count} overrides)`);
    if (config.warnings.length) {
      const more = config.warnings.length > 1 ? ` (+${config.warnings.length - 1} more)` : "";
      lines.push(`Config warning: ${config.warnings[0]}${more}`);
    }
  }
  if (enable.length) lines.push(`Enable:  ${enable.join(" · ")}`);
  lines.push("Toggle:  AGENTS_CREW_MODE / AGENTS_CREW_LOG / AGENTS_CREW_BG_GUARD / AGENTS_CREW_UI / AGENTS_CREW_BACKUP = off · AGENTS_CREW_STATUS=off hides this");
  return lines.join("\n");
}
