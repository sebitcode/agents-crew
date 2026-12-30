// Shared helpers for the Agents Crew hooks. No dependencies.
// A hook must never crash the session: every helper fails soft.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, parse as parsePath } from "node:path";
import { accountHome, codegraphDir, foreignDir, guardedRoot, inside, present, shown } from "../lib/safety.mjs";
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
    const input = raw.trim() ? JSON.parse(raw) : {};
    if (!isObj(input)) return {}; // `null`, a list or a number is not a hook input
    if (typeof input.cwd === "string") hookCwd = input.cwd;
    return input;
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

// Agent ids: plugin agents (agents/*.md) and user agents (<logDir>/agents/*.md) share one namespace.
export const AGENT_ID_RE = /^crew-[a-z0-9]+(-[a-z0-9]+)*$/;
export const isAgentId = (id) => typeof id === "string" && id.length <= 64 && AGENT_ID_RE.test(id);
export const userAgentsDir = () => join(logDir(), "agents");
export const agentsStatePath = () => join(logDir(), "agents.json");

// State file { disabled: [ids], base: { id: sha256hex } }. Missing or invalid = empty state; never throws.
function readAgentsState() {
  try {
    const data = JSON.parse(readFileSync(agentsStatePath(), "utf8").replace(/^\uFEFF/, "")); // an editor may add a BOM
    if (!isObj(data)) return { disabled: [], base: {} };
    return {
      disabled: Array.isArray(data.disabled) ? data.disabled.filter((x) => typeof x === "string") : [],
      base: isObj(data.base) ? data.base : {},
    };
  } catch {
    return { disabled: [], base: {} };
  }
}

function mdIds(dir, ok = () => true) {
  const out = new Map();
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".md")) continue;
      const id = f.slice(0, -3);
      if (ok(id)) out.set(id, join(dir, f));
    }
  } catch {
    // Unreadable or absent: empty.
  }
  return out;
}

// Not cached: the dashboard is long-lived and the user can add or remove agents at any time.
export function agentCatalog() {
  const plugin = mdIds(join(ROOT, "agents"));
  const user = mdIds(userAgentsDir(), isAgentId);
  const roles = new Set([...plugin.keys(), ...user.keys()]);
  const disabled = new Set(readAgentsState().disabled.filter((id) => roles.has(id)));
  const active = new Set([...roles].filter((id) => !disabled.has(id)).sort());
  const overridden = new Set([...user.keys()].filter((id) => plugin.has(id)));
  return { plugin, user, disabled, roles, active, overridden };
}

// Task subagent_type for a role: user agents (override or new) are bare; plugin agents are namespaced.
export function subagentType(role) {
  return agentCatalog().user.has(role) ? role : `agents-crew:${role}`;
}

// Includes disabled roles so the dispatch gate can still recognise and deny them.
function knownRoles() {
  return agentCatalog().roles;
}

// Role id without the plugin namespace: "agents-crew:crew-scout" -> "crew-scout".
// Only this plugin's own roles count; other plugins' agents (e.g. "cavecrew-x") give null.
export function roleOf(agentType) {
  const match = String(agentType ?? "").match(/^(?:agents-crew[:/])?(crew-[a-z0-9-]+)$/);
  return match && knownRoles().has(match[1]) ? match[1] : null;
}

// The names on the agent's own `tools:` line; [] when it has none (all tools), null for an unknown agent.
export function agentTools(agentType) {
  const role = roleOf(agentType);
  if (!role) return null;
  const { plugin, user } = agentCatalog();
  // A bare id is the user's agent when there is one (subagentType).
  const file = (!/^agents-crew[:/]/.test(agentType) && user.get(role)) || plugin.get(role);
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(readText(file))?.[1] ?? "";
  return (/^tools:[ \t]*(.*)$/m.exec(head)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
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

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const CONFIG_MAX_BYTES = 64 * 1024; // a larger config file is ignored
export const CONFIG_MAX_WARNINGS = 50;
const clipName = (s) => (String(s).length > 80 ? `${String(s).slice(0, 80)}...` : String(s));
// A bad value as it is shown in a warning.
const shownValue = (v) => {
  try {
    return clipName(JSON.stringify(v));
  } catch {
    return "(nested too deeply)";
  }
};

// Validate one parsed config object. kind: "user" | "repo" (recorded as the source of each route/model).
// Returns { cfg: { routes, models, modelSources, pricing, budget, backup, notes, count }, warnings: [msg] };
// warning texts carry no file path. Invalid entries are skipped. Routes accept any role in the catalog.
export function validateConfigData(data, kind) {
  const cfg = { routes: new Map(), models: new Map(), modelSources: new Map(), count: 0, pricing: {}, budget: {}, backup: {}, notes: {} };
  const warnings = [];
  const warn = (msg) => warnings.push(msg);
  const roles = agentCatalog().roles;
  if (!isObj(data)) {
    warn("top level must be an object, ignored");
    cfg.noPrune = "not a JSON object";
    return { cfg, warnings };
  }
  if (data.routes !== undefined && !isObj(data.routes)) warn("routes must be an object, ignored");
  else {
    for (const [role, entry] of Object.entries(data.routes ?? {})) {
      if (!roles.has(role)) {
        warn(`unknown role ${shownValue(role)}, skipped`);
        continue;
      }
      if (!isObj(entry)) {
        warn(`routes.${role} must be an object, skipped`);
        continue;
      }
      for (const [field, valid] of [["tier", VALID_TIERS], ["effort", VALID_EFFORTS]]) {
        if (entry[field] === undefined) continue;
        if (!valid.includes(entry[field])) {
          warn(`routes.${role}.${field} ${shownValue(entry[field])} invalid (use ${valid.join("|")}), skipped`);
          continue;
        }
        const cur = cfg.routes.get(role) ?? { source: {} };
        cur[field] = entry[field];
        cur.source[field] = kind;
        cfg.routes.set(role, cur);
        cfg.count++;
      }
      for (const k of Object.keys(entry)) if (k !== "tier" && k !== "effort") warn(`routes.${role}.${clipName(k)} unknown key, skipped`);
    }
  }
  if (data.models !== undefined && !isObj(data.models)) warn("models must be an object, ignored");
  else {
    for (const [tier, model] of Object.entries(data.models ?? {})) {
      if (!VALID_TIERS.includes(tier)) {
        warn(`models.${clipName(tier)} unknown tier, skipped`);
        continue;
      }
      if (!VALID_MODELS.includes(model)) {
        warn(`models.${tier} ${shownValue(model)} invalid (use ${VALID_MODELS.join("|")}), skipped`);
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
        warn(`pricing.${clipName(model)} must be an object, skipped`);
        continue;
      }
      const clean = {};
      let bad = false;
      for (const [k, v] of Object.entries(entry)) {
        if (!["in", "out", "cw5m", "cw1h", "cr"].includes(k)) warn(`pricing.${clipName(model)}.${clipName(k)} unknown key, skipped`);
        else if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
          warn(`pricing.${clipName(model)}.${clipName(k)} ${shownValue(v)} must be a number >= 0, entry skipped`);
          bad = true;
        } else clean[k] = v;
      }
      if (bad) continue;
      if (!Object.keys(clean).length) {
        warn(`pricing.${clipName(model)} has no prices, skipped`);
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
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) warn(`budget.${clipName(k)} ${shownValue(v)} must be a number > 0, skipped`);
        else cfg.budget[k] = v;
      } else if (k === "warn_at") {
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 1) warn(`budget.warn_at ${shownValue(v)} must be a number > 0 and <= 1, skipped`);
        else cfg.budget.warn_at = v;
      } else warn(`budget.${clipName(k)} unknown key, skipped`);
    }
  }
  if (data.backup !== undefined && !isObj(data.backup)) cfg.noPrune = "backup is not an object";
  if (data.backup !== undefined && !isObj(data.backup)) warn("backup must be an object, ignored");
  else {
    for (const [k, v] of Object.entries(data.backup ?? {})) {
      // The backup store is shared by every project: a cloned repo may only turn its own chat's backup off.
      if (kind === "repo" && (k === "keep_days" || k === "max_mb" || (k === "enabled" && v === true))) {
        warn(`backup.${k} is ignored in a repo file: only your own config.json sets it`);
        continue;
      }
      if (k === "enabled") {
        if (typeof v !== "boolean") warn(`backup.enabled ${shownValue(v)} must be true or false, skipped`);
        else cfg.backup.enabled = v;
      } else if (k === "keep_days") {
        if (!Number.isInteger(v) || v < 1) {
          warn(`backup.keep_days ${shownValue(v)} must be an integer >= 1, skipped`);
          cfg.noPrune = "backup.keep_days is invalid";
        } else cfg.backup.keep_days = v;
      } else if (k === "max_mb") {
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
          warn(`backup.max_mb ${shownValue(v)} must be a number > 0, skipped`);
          cfg.noPrune = "backup.max_mb is invalid";
        } else cfg.backup.max_mb = v;
      } else warn(`backup.${clipName(k)} unknown key, skipped`);
    }
  }
  if (data.notes !== undefined && !isObj(data.notes)) warn("notes must be an object, ignored");
  else {
    for (const [k, v] of Object.entries(data.notes ?? {})) {
      if (k === "compact_threshold_tokens" || k === "compact_step_tokens") {
        if (!Number.isInteger(v) || v < 10000) warn(`notes.${clipName(k)} ${shownValue(v)} must be an integer >= 10000, skipped`);
        else cfg.notes[k] = v;
      } else warn(`notes.${clipName(k)} unknown key, skipped`);
    }
  }
  return { cfg, warnings };
}

// Optional route overrides: user file <logDir>/config.json, then repo file
// .agents-crew.json (nearest to cwd). Repo wins. Invalid entries are skipped with a warning.
// Returns { routes: Map role -> {tier?, effort?, source: {tier?, effort?}}, models: Map tier -> model,
//           modelSources: Map tier -> "user"|"repo", sources: [paths], warnings: [], count,
//           pricing: { "<model id or alias, lowercase>": { in?, out?, cw5m?, cw1h?, cr? } } (USD per MTok),
//           budget: { session_usd?, daily_usd?, warn_at? } (USD; warn_at is a fraction in (0,1], default 0.8
//           once a budget is set; repo file wins per field),
//           backup: { enabled?: boolean, keep_days?: integer >= 1, max_mb?: number > 0 } (session transcript backups;
//           a repo file can only set enabled: false, the rest comes from the user file),
//           notes: { compact_threshold_tokens?: integer >= 10000, compact_step_tokens?: integer >= 10000 }
//           (context-pressure reminder; repo file wins per field) }.
export function loadConfig(cwd) {
  const cfg = { routes: new Map(), models: new Map(), modelSources: new Map(), sources: [], warnings: [], count: 0, pricing: {}, userPricing: {}, budget: {}, backup: {}, notes: {} };
  // The backup store is shared and pruning deletes: when the user's limits are not known, nothing is pruned.
  const noPrune = (path, why) => {
    cfg.noPrune ??= `${path}: ${why}`;
  };
  try {
    const files = [["user", join(logDir(), "config.json")]];
    // A link is never followed: a cloned repo could point it at a network host.
    const repo = findUp(String(cwd || process.cwd()), ".agents-crew.json", (p) => !lstatSync(p).isDirectory());
    if (repo && lstatSync(repo).isFile()) files.push(["repo", repo]);
    else if (repo) cfg.warnings.push(`${repo}: not a regular file (links are not followed), ignored`);
    for (const [kind, path] of files) {
      let text;
      try {
        if (statSync(path).size > CONFIG_MAX_BYTES) {
          cfg.warnings.push(`${path}: larger than ${CONFIG_MAX_BYTES / 1024} KB, the whole file is ignored`);
          if (kind === "user") noPrune(path, "too large");
          continue;
        }
        text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
      } catch (e) {
        if (kind === "user" && e?.code !== "ENOENT") noPrune(path, "cannot be read");
        continue; // absent or unreadable: not an override file
      }
      cfg.sources.push(path);
      const warn = (msg) => cfg.warnings.push(`${path}: ${msg}`);
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        warn("invalid JSON, ignored");
        if (kind === "user") noPrune(path, "invalid JSON");
        continue;
      }
      const { cfg: part, warnings } = validateConfigData(data, kind);
      for (const w of warnings) warn(w);
      if (kind === "user" && part.noPrune) noPrune(path, part.noPrune);
      for (const [role, r] of part.routes) {
        const cur = cfg.routes.get(role) ?? { source: {} };
        for (const field of ["tier", "effort"]) {
          if (r[field] === undefined) continue;
          cur[field] = r[field];
          cur.source[field] = r.source[field];
        }
        cfg.routes.set(role, cur);
      }
      for (const [tier, model] of part.models) {
        cfg.models.set(tier, model);
        cfg.modelSources.set(tier, part.modelSources.get(tier));
      }
      for (const [key, v] of Object.entries(part.pricing)) cfg.pricing[key] = { ...cfg.pricing[key], ...v };
      if (kind === "user") {
        cfg.userPricing = part.pricing;
        Object.assign(cfg.budget, part.budget);
      } else {
        // A repo file may only tighten the user's budget: the daily one counts every project.
        const own = { ...cfg.budget };
        if (own.session_usd !== undefined || own.daily_usd !== undefined) own.warn_at ??= 0.8;
        for (const [k, v] of Object.entries(part.budget)) cfg.budget[k] = own[k] === undefined ? v : Math.min(own[k], v);
      }
      Object.assign(cfg.backup, part.backup);
      Object.assign(cfg.notes, part.notes);
      cfg.count += part.count;
    }
    if (cfg.noPrune) {
      // Said on the user file's own warning, and first: the status block shows only one.
      const i = cfg.warnings.findIndex((w) => w.startsWith(`${join(logDir(), "config.json")}: `));
      const what = i < 0 ? cfg.noPrune : cfg.warnings.splice(i, 1)[0];
      cfg.warnings.unshift(`${what}; backups are not pruned until this is fixed`);
    }
    const more = cfg.warnings.length - CONFIG_MAX_WARNINGS;
    if (more > 0) cfg.warnings.splice(CONFIG_MAX_WARNINGS, more, `${more} more warnings`);
    if ((cfg.budget.session_usd !== undefined || cfg.budget.daily_usd !== undefined) && cfg.budget.warn_at === undefined) cfg.budget.warn_at = 0.8;
  } catch {
    // Fail soft: defaults only.
    cfg.noPrune ??= "the config could not be loaded";
  }
  return cfg;
}

// Default route per role from routing.md (first row per role wins; builder has a
// fast/low variant) and tier -> Claude Code model from platforms.md, then config overrides.
// `overrides` replaces loadConfig(cwd), e.g. empty maps for the defaults alone.
// `routeSource`: role -> "default" | "user" | "repo" (highest layer that set a field).
export function routeInfo(cwd, overrides) {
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
  const config = overrides ?? loadConfig(cwd);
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

// The folders of the chat this process serves: a log folder inside one of them is not the user's.
let hookCwd = null; // set by readStdin
let useProcessCwd = true;
// For the dashboard server, which is started inside the log folder and serves every chat.
export const noChatFolder = () => {
  useProcessCwd = false;
};

function chatDirs(cwd) {
  let own = null;
  try {
    if (useProcessCwd) own = process.cwd();
  } catch {
    // The folder is gone.
  }
  return [...new Set([cwd, hookCwd, own, process.env.CLAUDE_PROJECT_DIR].filter((d) => typeof d === "string" && d))];
}

export const wantedLogDir = () => process.env.AGENTS_CREW_LOG_DIR || join(homedir(), ".agents-crew");

export const LOG_DIR_NOTE = "agents-crew: AGENTS_CREW_LOG_DIR (or HOME) is inside this repo or the current folder, not a plain absolute path, or on a network or device path: ignored, using ~/.agents-crew.";
const verdicts = new Map();

// { dir, refused } for a chat in `cwd` and the folders of this process (lib/safety.mjs foreignDir). A
// refused folder gives way to the account's default one. Reads only.
export function logDirFor(cwd) {
  const wanted = wantedLogDir();
  const dirs = chatDirs(cwd);
  const key = [wanted, ...dirs].join("\0");
  let refused = verdicts.get(key);
  if (refused === undefined) verdicts.set(key, (refused = foreignDir(wanted, dirs, accountHome())));
  return { dir: refused ? join(accountHome(), ".agents-crew") : wanted, refused };
}

let refusedHere = false;
let refusedDir; // what was refused: logDir() replaces the variable with the default folder
export const logDirRefused = () => refusedHere;

// For a command that writes: a refused folder is an error, not a fall back to the default store.
export function assertLogDir() {
  if (refusedDir === undefined && !logDirFor().refused) return;
  throw new Error(`the data folder ${JSON.stringify(refusedDir ?? wantedLogDir())} (AGENTS_CREW_LOG_DIR or HOME) is inside this repo or the current folder, not a plain absolute path, or on a network or device path. Nothing was written. Use an absolute folder outside the repo, or unset the variable.`);
}

// Every log, database, agent and backup path starts here.
export function logDir() {
  const { dir, refused } = logDirFor();
  if (refused) {
    refusedDir ??= wantedLogDir();
    process.env.AGENTS_CREW_LOG_DIR = dir; // this process and its children stay on it
    if (!refusedHere) process.stderr.write(LOG_DIR_NOTE + "\n");
    refusedHere = true;
  }
  return dir;
}

export function logPath() {
  return join(logDir(), "log.jsonl");
}

function loggingOn() {
  return String(process.env.AGENTS_CREW_LOG ?? "on").toLowerCase() !== "off";
}

// Creates the log dir (or a folder under it) readable by the owner only. The mode is ignored on Windows.
export function ensureLogDir(dir = logDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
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
// Full path of executable `name` found on PATH, or null.
export function findOnPath(name, env = process.env, platform = process.platform) {
  // A relative entry would mean "whatever the current folder holds".
  const dirs = String(env.PATH ?? "").split(platform === "win32" ? ";" : ":")
    // Windows allows an entry in quotes.
    .map((d) => (platform === "win32" ? d.replace(/^"(.*)"$/, "$1") : d)).filter((d) => d && isAbsolute(d));
  // Windows runs only PATHEXT files; an extensionless file there is usually a bash shim (e.g. for Git Bash).
  const exts = platform === "win32"
    ? String(env.PATHEXT || ".exe;.cmd;.bat").split(";").filter(Boolean)
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const p = join(dir, name + ext);
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

// The full path of a program named without a folder, for a spawn in a folder that may be a repo: Windows
// would look there first, and so would a relative PATH entry. Null when it is not on PATH. Only .exe and
// .com, which is what spawn starts without a shell.
export function programPath(name, env = process.env) {
  if (/[\\/]/.test(name)) return name;
  const ext = process.platform === "win32" ? /\.(exe|com)$/i.exec(name)?.[0] : undefined;
  const full = findOnPath(ext ? name.slice(0, -ext.length) : name, { ...env, PATH: env.PATH ?? env.Path, PATHEXT: ext ?? ".EXE;.COM" });
  const root = guardedRoot(gitRoot());
  return full && !(root && inside(root, full)) ? full : null;
}

const onPath = (name) => findOnPath(name) !== null;

// Nearest `name` at `start` or any ancestor that passes `check` (default: is a directory), or false.
export function findUp(start, name, check = (p) => statSync(p).isDirectory()) {
  let dir = start;
  for (let i = 0; i < 64; i++) {
    const candidate = join(dir, name);
    try {
      if (check(candidate)) return candidate;
    } catch {
      // Not here; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

// Git top level of `cwd`, or null. `.git` is a file in worktrees.
export function gitRoot(cwd) {
  const git = findUp(resolve(String(cwd || process.cwd())), ".git", present);
  return git ? dirname(git) : null;
}

// Real path, so that a symlinked or junctioned home is recognised.
function pathKey(p) {
  let real = resolve(p);
  try {
    real = realpathSync.native(real);
  } catch {
    // Missing or unreadable: compare the name as given.
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}
// The home folder and filesystem roots are never set up as a repo.
export const unsafeRoot = (root, home = homedir()) =>
  pathKey(root) === pathKey(home) || pathKey(root) === pathKey(parsePath(resolve(root)).root);

// The crew CLI launcher lives in <logDir>/bin. Returns its full path when it exists but is not on PATH, else false.
export const crewBinDir = () => join(logDir(), "bin");
function crewBinFile() {
  const file = join(crewBinDir(), process.platform === "win32" ? "crew.cmd" : "crew");
  if (!existsSync(file)) return false;
  const found = findOnPath("crew");
  if (found === null) return file;
  // Only our own launcher counts as "on PATH"; an unrelated `crew` elsewhere does not.
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(dirname(found)) === norm(crewBinDir()) ? false : file;
}

// The launcher as a word that can be pasted into PowerShell or a POSIX shell.
export function shellWord(file, home = homedir(), platform = process.platform) {
  const win = platform === "win32";
  const slashed = (p) => (win ? p.replace(/\\/g, "/") : p);
  const path = slashed(file);
  const base = `${slashed(home).replace(/\/$/, "")}/`;
  // Both shells expand ~ themselves, so a space in the user folder needs no quotes.
  if (path.startsWith(base) && /^[\w./-]+$/.test(path.slice(base.length))) return `~/${path.slice(base.length)}`;
  if (/^[\w./:-]+$/.test(path)) return path;
  // No quoted form runs in both: PowerShell needs the call operator.
  return win ? `& '${file.replace(/'/g, "''")}'` : `'${file.replace(/'/g, "'\\''")}'`;
}

// How the user can start `crew init` here: null without our launcher or outside a git repo it accepts.
function crewInitCmd(start, crewBin) {
  const root = gitRoot(start);
  if (!root || unsafeRoot(root)) return null;
  if (crewBin) return `${shellWord(crewBin)} init`;
  return existsSync(join(crewBinDir(), process.platform === "win32" ? "crew.cmd" : "crew")) ? "crew init" : null;
}

export function toolkit(cwd) {
  try {
    const start = String(cwd || process.cwd());
    const home = join(homedir(), ".caveman", "bin");
    const blocksOnPath = onPath("caveman-blocks");
    // The Caveman installer puts binaries in ~/.caveman/bin but may not add it to PATH.
    // Then the bare name fails in the user's shell, so give the full path instead.
    const blocksOffPath =
      !blocksOnPath && (existsSync(join(home, "caveman-blocks")) || existsSync(join(home, "caveman-blocks.exe")));
    const crewBin = crewBinFile();
    return {
      codegraph: onPath("codegraph"),
      // A project index holds codegraph.db. ~/.codegraph is CodeGraph's own settings folder, not an index.
      codegraphIndex: findUp(start, codegraphDir(), (p) => lstatSync(p).isDirectory() && lstatSync(join(p, "codegraph.db")).isFile()),
      caveman: onPath("caveman"),
      blocks: blocksOnPath || blocksOffPath,
      blocksBin: blocksOffPath ? BLOCKS_HOME_BIN : null,
      // lstat: a link from a repo is not followed (it could lead to another host).
      blocksRepo: findUp(start, ".blocks", (p) => lstatSync(p).isDirectory()),
      crewBin,
      initCmd: crewInitCmd(start, crewBin),
    };
  } catch {
    return { codegraph: false, codegraphIndex: false, caveman: false, blocks: false, blocksBin: null, blocksRepo: false, crewBin: false, initCmd: null };
  }
}

// caveman-blocks binary when ~/.caveman/bin is not on PATH. `~` works in bash, zsh and PowerShell.
const BLOCKS_HOME_BIN = "~/.caveman/bin/caveman-blocks";
const blocksCmd = (t) => t.blocksBin || "caveman-blocks";
const BLOCKS_PATH_HINT = "add ~/.caveman/bin to PATH, then restart the terminal";

// What the automatic `caveman-blocks init` did, for the user. r: a blocksAuto() result.
export function blocksAutoLine(r) {
  const list = (created) => (r.files ?? []).filter((f) => f.created === created).map((f) => f.file).join(", ");
  const files = [["created", list(true)], ["changed", list(false)]].filter(([, l]) => l).map(([w, l]) => `${w} ${l}`).join("; ");
  const off = "Turn off: AGENTS_CREW_BLOCKS_AUTO=off";
  if (r.action === "done") return `Blocks:  ran \`caveman-blocks init\`: ${files || "no file changed"}. Nothing committed. ${off}`;
  const what = r.action === "refused" ? "skipped" : "failed";
  return `Blocks:  automatic \`caveman-blocks init\` ${what}: ${r.reason}.${files ? ` Check these files (${files}), nothing committed.` : ""} ${off}`;
}

// Short instruction lines for the tools present. audience: "lead" | "crew".
// tools: agentTools() of the subagent. A line is left out when it needs a tool that is not there.
export function toolkitLines(t, audience, tools = null) {
  const lead = audience === "lead";
  const lines = [];
  const has = (name) => !tools?.length || tools.includes(name);
  const shell = has("Bash") || has("PowerShell");
  const mcp = !tools?.length || tools.some((n) => n === "mcp__codegraph" || n.endsWith("__codegraph_explore"));
  const search = ["Grep", "Glob"].filter(has).join("/");
  // The last background check refused this repo.
  if (t.codegraph && t.codegraphSkipped && lead) {
    lines.push(`CodeGraph auto-index skipped: ${t.codegraphSkipped}. If you trust this repo, run \`codegraph ${t.codegraphIndex ? "sync" : "init"}\` yourself.`);
  }
  if (t.codegraph && t.codegraphIndex) {
    const command = '`codegraph explore "<symbols or question>"`';
    const how = shell ? `${command}${mcp ? " (or codegraph_explore MCP tool)" : ""}` : "the codegraph_explore MCP tool";
    const rest = search ? ` before ${search}. ${search} for literal strings, non-code files (md, json, yaml) and misses.` : ".";
    if (shell || mcp) lines.push(`CodeGraph index at ${shown(t.codegraphIndex)}. Locate code with ${how}${rest}`);
  } else if (t.codegraph && t.codegraphIndexing && lead) {
    lines.push(
      `CodeGraph may be indexing ${shown(t.codegraphIndexing)} in the background (requested at session start). Use Grep/Glob until \`codegraph status\` shows the index ready, then \`codegraph explore\`.`,
    );
  } else if (t.codegraph && !t.codegraphSkipped && lead) {
    lines.push(`CodeGraph installed, repo not indexed. Suggest user run \`${t.initCmd || "codegraph init"}\`; never run it yourself.`);
  }
  if (t.caveman && shell) {
    // Only a known role gets the command: no role's `tools:` line has the caveman_retrieve MCP tool.
    const recover = tools ? "`caveman retrieve <handle>`" : "caveman_retrieve tool";
    lines.push(
      `Caveman on PATH. Noisy command (tests, builds, long logs): \`caveman shrink -- <cmd>\`. Output marked <<ccr:...>> is compacted: recover with ${recover} when exact bytes needed.`,
    );
  }
  if (t.blocks && t.blocksRepo && shell) {
    lines.push(
      `Caveman Blocks in ${shown(t.blocksRepo)}: check .blocks/INDEX.md before writing a throwaway script; read a block (repo code) before \`${blocksCmd(t)} run <block> ...\`.`,
    );
  } else if (t.blocks && lead) {
    // `crew init` finds the binary itself, so only the direct command needs the PATH hint.
    const offPath = t.blocksBin && !t.initCmd
      ? ` ~/.caveman/bin is not on PATH, so the bare name fails in the user's shell: give the full path, and tell the user to ${BLOCKS_PATH_HINT}.`
      : "";
    lines.push(
      `Caveman Blocks installed, repo not initialised. User may run \`${t.initCmd || `${blocksCmd(t)} init`}\`; never run it yourself.${offPath}`,
    );
  }
  if (lead && t.blocksAuto?.files?.length) {
    lines.push(`Caveman Blocks added or edited ${t.blocksAuto.files.map((f) => f.file).join(", ")} automatically this session, uncommitted: do not mix them into unrelated commits.`);
  }
  if (t.crewBin && lead) lines.push(`crew CLI not on PATH: run it as \`${shellWord(t.crewBin)}\`.`);
  return lines;
}

// The hooks' size cap for one transcript.
export const HOOK_BACKUP_MAX_BYTES = 64 * 1024 * 1024;

// What a hook's runBackup() could not save: { errors, large: [paths] }, or null when all is well.
export function backupIssue(res) {
  const errors = Number(res?.errors) || 0;
  const large = res?.tooLarge ?? [];
  return errors || large.length ? { errors, large } : null;
}

// SessionEnd can show nothing: its issue waits here for the next status block.
const backupIssuePath = () => join(logDir(), "backup-issue.json");
// true while a rebuilt backup index was not shown to the user yet: nothing is pruned until then, for a
// week at most, as with the status block off it is never shown.
const REBUILD_HOLD_MS = 7 * 86_400_000;
export function rebuildPending() {
  const v = readJsonFile(backupIssuePath());
  return typeof v?.rebuilt === "string" && Date.now() - (Number(v.rebuilt_at) || 0) < REBUILD_HOLD_MS;
}
const largeReportedPath = () => join(logDir(), "backup-large.json");
const LARGE_REPORTED_MAX = 500;

const stringList = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === "string") : []);

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonFile(path, value) {
  try {
    ensureLogDir();
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  } catch {
    // Best effort.
  }
}

// Adds to what an earlier chat left there.
export function saveBackupIssue(issue) {
  const prev = readJsonFile(backupIssuePath());
  const rebuilt = issue.rebuilt ?? prev?.rebuilt;
  writeJsonFile(backupIssuePath(), {
    ...(rebuilt ? { rebuilt, rebuilt_at: (issue.rebuilt ? 0 : Number(prev?.rebuilt_at)) || Date.now() } : {}),
    errors: (Number(prev?.errors) || 0) + issue.errors,
    large: [...new Set([...stringList(prev?.large), ...issue.large])],
  });
}

export function takeBackupIssue() {
  const v = readJsonFile(backupIssuePath());
  if (!v) return null;
  try {
    unlinkSync(backupIssuePath());
  } catch {
    // Then it shows again.
  }
  return { errors: Number(v.errors) || 0, large: stringList(v.large), rebuilt: typeof v.rebuilt === "string" ? v.rebuilt : null };
}

// How many of these too large files were never reported. Records them, so each is reported once.
export function takeNewLarge(paths) {
  const seen = stringList(readJsonFile(largeReportedPath()));
  const fresh = [...new Set(paths)].filter((p) => !seen.includes(p));
  if (fresh.length) writeJsonFile(largeReportedPath(), [...seen, ...fresh].slice(-LARGE_REPORTED_MAX));
  return fresh.length;
}

// One status line from text that can carry a repo's folder name: no line break or control character.
const statusText = (text) => shown(String(text).replace(/\s+/g, " "));

// Short status block shown to the user at session start. Plain ASCII marks.
// backups: { state: "on"|"off", count, bytes } or undefined (not reported).
export function statusSummary({ version, roles, mode, t, ui, config, notes, rulesPending = 0, backups, warnings = [] }) {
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
    `Global:  ${tool(t.codegraph, "codegraph")}  ${tool(t.caveman, "caveman")}  ${tool(t.blocks, "caveman-blocks")}  ${mark(logOn)} agent history (${home})  ${mark(guardOn)} bg guard${bk}${dash}`,
  ];
  const repo = [];
  const enable = [];
  // With `crew init` one entry covers the whole repo setup.
  if (t.initCmd) {
    const parts = [];
    if (t.codegraph && !t.codegraphIndex && !t.codegraphIndexing) parts.push("CodeGraph index");
    if (t.blocks && !t.blocksRepo) parts.push("Caveman Blocks");
    if (parts.length) enable.push(`\`${t.initCmd}\` (set up this repo: ${parts.join(", ")})`);
  }
  if (t.codegraph) {
    if (!t.codegraphIndex && t.codegraphIndexing) repo.push("[..] CodeGraph index (background indexing requested)");
    else repo.push(`${mark(t.codegraphIndex)} CodeGraph index`);
    if (!t.initCmd && !t.codegraphIndex && !t.codegraphIndexing) enable.push("`codegraph init` (index this repo)");
  } else enable.push("install codegraph (crew setup)");
  if (t.blocks) {
    repo.push(`${mark(t.blocksRepo)} Caveman Blocks`);
    if (!t.initCmd && !t.blocksRepo) enable.push(`\`${blocksCmd(t)} init\` (repo blocks)`);
    if (t.blocksBin) enable.push(`${BLOCKS_PATH_HINT} (caveman-blocks)`);
  } else enable.push("install caveman-blocks (crew setup)");
  if (t.crewBin) enable.push(`add ${crewBinDir()} to PATH, then restart the terminal (crew CLI)`);
  if (notes?.state === "on") repo.push(`[on] notes ${notes.count}, todos ${notes.todos?.count ?? 0}, memories ${notes.memories?.count ?? 0}`);
  else if (notes?.state === "unsupported") repo.push("[--] notes (Node 22.13+ needed)");
  if (!t.caveman) enable.push("install caveman (crew setup)");
  if (!logOn) enable.push("AGENTS_CREW_LOG=on (agent history)");
  if (!guardOn) enable.push("AGENTS_CREW_BG_GUARD=crew (bg guard)");
  if (ui?.state === "off") enable.push("unset AGENTS_CREW_UI (dashboard)");
  if (mode === "off") enable.push("unset AGENTS_CREW_MODE (crew protocol)");
  if (backups?.state === "off") enable.push("unset AGENTS_CREW_BACKUP / backup.enabled (session backups)");
  if (repo.length) lines.push(`Repo:    ${repo.join("  ")}`);
  if (t.blocksAuto) lines.push(blocksAutoLine(t.blocksAuto));
  if (rulesPending > 0) lines.push(`Approve: ${rulesPending} ${rulesPending === 1 ? "rule" : "rules"} to approve (dashboard Project tab, or \`crew rules list\`)`);
  const waiting = notes?.memories?.pending ?? 0;
  if (waiting > 0) lines.push(`Approve: ${waiting} ${waiting === 1 ? "memory" : "memories"} to approve (dashboard Project tab, or \`crew memory list --pending\`)`);
  // Shown whenever an override file is in use: a cloned repo's .agents-crew.json can raise cost.
  if (config?.sources?.length) {
    lines.push(`Config:  ${config.sources.join(", ")} (${config.count} overrides)`);
    if (config.warnings.length) {
      const more = config.warnings.length > 1 ? ` (+${config.warnings.length - 1} more)` : "";
      lines.push(`Config warning: ${statusText(config.warnings[0])}${more}`);
    }
  }
  if (enable.length) lines.push(`Enable:  ${enable.join(" · ")}`);
  for (const w of warnings) lines.push(`Warning: ${statusText(w).slice(0, 200)}`);
  lines.push("Toggle:  AGENTS_CREW_MODE / AGENTS_CREW_NOTES / AGENTS_CREW_LOG / AGENTS_CREW_BG_GUARD / AGENTS_CREW_UI / AGENTS_CREW_BACKUP / AGENTS_CREW_CODEGRAPH_AUTO / AGENTS_CREW_BLOCKS_AUTO = off · AGENTS_CREW_STATUS=off hides this");
  return lines.join("\n");
}
