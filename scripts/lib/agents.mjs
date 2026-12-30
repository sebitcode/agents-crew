// User crew agents: list, add, edit, remove, enable, disable, and sync to Claude Code.
// One library for the CLI and the dashboard server. No dependencies, Node 18+, sync I/O.
//
//   <logDir>/agents/<id>.md       user agents. Same id as a plugin agent (ROOT/agents) = override; else new.
//   <logDir>/agents.json          { disabled: [ids], base: { id: sha256 of the plugin file an override started from } }
//   <logDir>/agents-sync.json     { claude: { id: sha256 of the file we wrote to <claudeDir>/agents } }
//
// The plugin's own agents/ folder is never written. Removing a plugin agent means disabling it.
// Agent file format (portable subset, see AGENTS.md): frontmatter keys name, description, tools; then the prompt body.
// Every failure the caller can fix throws AgentError with a code the HTTP layer maps to a status:
//   BAD_ID, BAD_INPUT (400)  NOT_FOUND (404)  EXISTS, CONFLICT (409)  PROTECTED (409)

import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { agentCatalog, agentsStatePath, isAgentId, logDir, userAgentsDir } from "../hooks/lib.mjs";

export class AgentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AgentError";
    this.code = code;
  }
}

const MAX_DESCRIPTION = 1024;
const MAX_BODY_BYTES = 64 * 1024;
const TOOL_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const FRONTMATTER_KEYS = new Set(["name", "description", "tools"]);
// The only general edit role: disabling it leaves the crew unable to change files.
const PROTECTED_ROLE = "crew-builder";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const syncPath = () => join(logDir(), "agents-sync.json");

// ---------- small fs helpers ----------

function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Not available: skip the wait.
  }
}

// Windows can hold a file briefly (antivirus, indexer): retry before giving up.
function retryFs(fn) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      const busy = err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
      if (!busy || i >= 12) throw err;
      sleepMs(15 * (i + 1));
    }
  }
}

// Writes `data` to a temp file in the same folder, then renames over `path`.
function writeAtomic(path, data) {
  // Folders inside the log dir are private to the owner (mode ignored on Windows); others (e.g. ~/.claude/agents) keep the default.
  const dir = dirname(path);
  const rel = relative(resolve(logDir()), resolve(dir));
  const inLog = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  mkdirSync(dir, inLog ? { recursive: true, mode: 0o700 } : { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data);
    retryFs(() => renameSync(tmp, path));
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Already gone.
    }
    throw err;
  }
}

function unlinkIfExists(path) {
  try {
    retryFs(() => unlinkSync(path));
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

// lstat that treats a missing path as null.
function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

// ---------- state files ----------

// {} when the file is absent. One that exists and does not parse is never taken for empty: that would be
// written back. CONFLICT, so the dashboard answers 409 with the message.
function readStateFile(path) {
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); // an editor may add a BOM
  } catch (err) {
    if (err?.code === "ENOENT") return {};
  }
  if (!isObj(data)) {
    const effect = path === agentsStatePath() ? " Until then, agents you disabled can run." : "";
    throw new AgentError("CONFLICT", `${path} cannot be read as a JSON object. Fix or delete it.${effect} It was not changed.`);
  }
  return data;
}

function readState() {
  const data = readStateFile(agentsStatePath());
  const base = {};
  if (isObj(data.base)) {
    for (const [k, v] of Object.entries(data.base)) if (isAgentId(k) && typeof v === "string") base[k] = v;
  }
  const disabled = Array.isArray(data.disabled) ? data.disabled.filter(isAgentId) : [];
  return { disabled: [...new Set(disabled)].sort(), base };
}

// For listing and showing only: writers use readState(), which throws.
function shownState() {
  try {
    return readState();
  } catch {
    return { disabled: [], base: {} };
  }
}

// Why a state file cannot be used, or null.
export function stateProblem() {
  try {
    readState();
    readSyncState();
    return null;
  } catch (err) {
    return err.message;
  }
}

function writeState(state) {
  const base = {};
  for (const k of Object.keys(state.base).sort()) base[k] = state.base[k];
  const out = { disabled: [...new Set(state.disabled)].sort(), base };
  writeAtomic(agentsStatePath(), JSON.stringify(out, null, 2) + "\n");
}

function readSyncState() {
  const data = readStateFile(syncPath());
  const claude = {};
  if (isObj(data.claude)) {
    for (const [k, v] of Object.entries(data.claude)) if (isAgentId(k) && typeof v === "string") claude[k] = v;
  }
  return { claude };
}

// ---------- ids and paths ----------

function assertId(id) {
  if (!isAgentId(id)) {
    throw new AgentError(
      "BAD_ID",
      `Invalid agent id ${JSON.stringify(String(id).slice(0, 80))}: use lowercase letters, digits and single hyphens, start with "crew-", max 64 characters.`,
    );
  }
}

// Path of the user file for `id`. Refuses anything outside userAgentsDir() and symlinks.
function userFile(id) {
  assertId(id);
  const dir = resolve(userAgentsDir());
  const path = resolve(dir, `${id}.md`);
  if (dirname(path) !== dir || basename(path) !== `${id}.md`) {
    throw new AgentError("BAD_ID", `Agent id ${id} does not resolve to a file inside the agents folder.`);
  }
  const st = lstatOrNull(path);
  if (st && st.isSymbolicLink()) {
    throw new AgentError("PROTECTED", `Refusing to touch ${id}.md: it is a symbolic link.`);
  }
  return path;
}

// ---------- agent file format ----------

// Normalises tools (comma string or array) to an array of names. Throws BAD_INPUT on a bad name.
function normalizeTools(tools) {
  if (tools === undefined || tools === null || tools === "") return [];
  let list;
  if (Array.isArray(tools)) list = tools;
  else if (typeof tools === "string") list = tools.split(",");
  else throw new AgentError("BAD_INPUT", "tools must be a comma-separated string or an array of tool names.");
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string") throw new AgentError("BAD_INPUT", "tools must contain only tool names.");
    const name = raw.trim();
    if (!name) continue;
    if (!TOOL_RE.test(name)) {
      throw new AgentError("BAD_INPUT", `Invalid tool name ${JSON.stringify(name.slice(0, 40))}: use letters, digits and underscores, starting with a letter.`);
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function normalizeDescription(description) {
  if (typeof description !== "string") throw new AgentError("BAD_INPUT", "description is required (a string).");
  if (/[\r\n]/.test(description)) throw new AgentError("BAD_INPUT", "description must be a single line.");
  const text = description.trim();
  if (!text) throw new AgentError("BAD_INPUT", "description must not be empty.");
  if (text.length > MAX_DESCRIPTION) {
    throw new AgentError("BAD_INPUT", `description is too long (${text.length} characters, max ${MAX_DESCRIPTION}).`);
  }
  return text;
}

function normalizeBody(body) {
  if (typeof body !== "string") throw new AgentError("BAD_INPUT", "body is required (a string).");
  const text = body.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new AgentError("BAD_INPUT", "body must not be empty.");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_BODY_BYTES) {
    throw new AgentError("BAD_INPUT", `body is too large (${bytes} bytes, max ${MAX_BODY_BYTES}).`);
  }
  return text;
}

function rejectUnknown(input, allowed, what) {
  if (!isObj(input)) throw new AgentError("BAD_INPUT", `${what} must be an object.`);
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new AgentError("BAD_INPUT", `Unknown field "${key}" in ${what}. Allowed: ${allowed.join(", ")}.`);
    }
  }
}

function serialize({ id, description, tools, body }) {
  const lines = ["---", `name: ${id}`, `description: ${description}`];
  if (tools.length) lines.push(`tools: ${tools.join(", ")}`);
  lines.push("---", "", body, "");
  return lines.join("\n");
}

// Parses `key: value` frontmatter plus body. strict: only name/description/tools, values validated.
function parseFile(text, { strict, id }) {
  const lines = String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (lines[0].trimEnd() !== "---") throw new AgentError("BAD_INPUT", "Agent file must start with a --- frontmatter block.");
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trimEnd() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) throw new AgentError("BAD_INPUT", "Agent file frontmatter is not closed with ---.");
  const fm = new Map();
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/);
    if (!m) throw new AgentError("BAD_INPUT", `Unsupported frontmatter line: ${JSON.stringify(line.slice(0, 80))}.`);
    if (strict && !FRONTMATTER_KEYS.has(m[1])) {
      throw new AgentError("BAD_INPUT", `Unknown frontmatter key "${m[1]}". Allowed: name, description, tools.`);
    }
    if (fm.has(m[1])) throw new AgentError("BAD_INPUT", `Duplicate frontmatter key "${m[1]}".`);
    fm.set(m[1], m[2].trim());
  }
  const body = lines.slice(end + 1).join("\n").trim();
  if (strict) {
    if (fm.get("name") !== id) throw new AgentError("BAD_INPUT", `Frontmatter name must equal the id ${id}.`);
    return {
      description: normalizeDescription(fm.get("description")),
      tools: normalizeTools(fm.get("tools")),
      body: normalizeBody(body),
    };
  }
  // Plugin files are ours: read leniently, never validate.
  return {
    description: fm.get("description") ?? "",
    tools: (fm.get("tools") ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    body,
  };
}

// ---------- reading agents ----------

function readFileBuf(path) {
  return readFileSync(path);
}

function readUser(id, path) {
  try {
    return { ...parseFile(readFileBuf(path).toString("utf8"), { strict: true, id }), invalid: null };
  } catch (err) {
    if (err instanceof AgentError) return { description: "", tools: [], body: "", invalid: err.message };
    throw err;
  }
}

function readPlugin(path) {
  const buf = readFileBuf(path);
  return { ...parseFile(buf.toString("utf8"), { strict: false }), hash: sha256(buf) };
}

function describe(id, cat, state) {
  const inPlugin = cat.plugin.has(id);
  const inUser = cat.user.has(id);
  const source = inPlugin && inUser ? "override" : inPlugin ? "plugin" : "user";
  let file = null;
  if (inUser) {
    try {
      file = readUser(id, userFile(id));
    } catch (err) {
      if (!(err instanceof AgentError)) throw err;
      file = { description: "", tools: [], body: "", invalid: err.message };
    }
  }
  const plugin = inPlugin ? readPlugin(cat.plugin.get(id)) : null;
  const eff = file && !file.invalid ? file : file ?? plugin;
  const entry = {
    id,
    source,
    disabled: state.disabled.includes(id),
    description: eff.description,
    tools: eff.tools,
    baseChanged: source === "override" && typeof state.base[id] === "string" && state.base[id] !== plugin.hash,
  };
  if (file && file.invalid) entry.invalid = file.invalid;
  return { entry, file, plugin };
}

export function listAgents() {
  const cat = agentCatalog();
  const state = shownState();
  const ids = [...new Set([...cat.plugin.keys(), ...cat.user.keys()])].filter(isAgentId).sort();
  return ids.map((id) => describe(id, cat, state).entry);
}

export function getAgent(id) {
  assertId(id);
  const cat = agentCatalog();
  if (!cat.plugin.has(id) && !cat.user.has(id)) throw new AgentError("NOT_FOUND", `No agent ${id}.`);
  const { entry, file, plugin } = describe(id, cat, shownState());
  const eff = file && !file.invalid ? file : file ?? plugin;
  const out = { ...entry, body: eff.body };
  if (entry.source === "override") out.pluginBody = plugin.body;
  return out;
}

// ---------- mutations ----------

function finish(result) {
  return { ...result, sync: syncClaude() };
}

export function addAgent(input) {
  rejectUnknown(input, ["id", "description", "tools", "body"], "agent");
  assertId(input.id);
  const cat = agentCatalog();
  if (cat.plugin.has(input.id) || cat.user.has(input.id)) {
    throw new AgentError("EXISTS", `Agent ${input.id} already exists. Edit it instead.`);
  }
  const fields = {
    id: input.id,
    description: normalizeDescription(input.description),
    tools: normalizeTools(input.tools),
    body: normalizeBody(input.body),
  };
  const path = userFile(input.id);
  const state = readState(); // before anything is written
  writeAtomic(path, serialize(fields));
  // A stale disabled entry from an earlier agent with this id must not hide the new one.
  if (state.disabled.includes(input.id)) {
    state.disabled = state.disabled.filter((d) => d !== input.id);
    delete state.base[input.id];
    writeState(state);
  }
  return finish({ id: input.id, source: "user" });
}

export function editAgent(id, patch) {
  assertId(id);
  rejectUnknown(patch, ["description", "tools", "body"], "changes");
  if (!Object.keys(patch).some((k) => patch[k] !== undefined)) {
    throw new AgentError("BAD_INPUT", "Nothing to change: give description, tools or body.");
  }
  const cat = agentCatalog();
  const inUser = cat.user.has(id);
  const inPlugin = cat.plugin.has(id);
  if (!inUser && !inPlugin) throw new AgentError("NOT_FOUND", `No agent ${id}.`);
  const path = userFile(id);
  readState(); // fails before anything is written
  let current;
  let pluginHash = null;
  if (inUser) {
    current = readUser(id, path);
    if (current.invalid) throw new AgentError("BAD_INPUT", `Cannot edit ${id}: ${current.invalid} Reset or remove it first.`);
  } else {
    const p = readPlugin(cat.plugin.get(id));
    current = p;
    pluginHash = p.hash;
  }
  const fields = {
    id,
    description: patch.description !== undefined ? normalizeDescription(patch.description) : normalizeDescription(current.description),
    tools: patch.tools !== undefined ? normalizeTools(patch.tools) : current.tools,
    body: patch.body !== undefined ? normalizeBody(patch.body) : normalizeBody(current.body),
  };
  const text = serialize(fields);
  if (inPlugin) {
    // Same content as the plugin file: an override would only freeze the agent. Behave like reset.
    let same = false;
    try {
      const p = readPlugin(cat.plugin.get(id));
      same = serialize({ id, description: normalizeDescription(p.description), tools: normalizeTools(p.tools), body: normalizeBody(p.body) }) === text;
    } catch {
      // unparseable plugin file: keep the edit
    }
    if (same) {
      if (inUser) {
        unlinkIfExists(path);
        const st = readState();
        if (id in st.base) {
          delete st.base[id];
          writeState(st);
        }
      }
      return finish({ id, source: "plugin", unchanged: true });
    }
  }
  if (inUser && serialize({ id, description: current.description, tools: current.tools, body: current.body }) === text) {
    return finish({ id, source: inPlugin ? "override" : "user", unchanged: true });
  }
  writeAtomic(path, text);
  const state = readState();
  if (pluginHash && state.base[id] !== pluginHash) {
    state.base[id] = pluginHash;
    writeState(state);
  }
  return finish({ id, source: inPlugin ? "override" : "user" });
}

export function resetAgent(id) {
  assertId(id);
  const cat = agentCatalog();
  if (!cat.plugin.has(id) || !cat.user.has(id)) throw new AgentError("NOT_FOUND", `Agent ${id} has no override to reset.`);
  const state = readState(); // before anything is deleted
  unlinkIfExists(userFile(id));
  if (id in state.base) {
    delete state.base[id];
    writeState(state);
  }
  return finish({ id, source: "plugin" });
}

function setDisabledState(state, id, disabled) {
  const has = state.disabled.includes(id);
  if (disabled && !has) state.disabled.push(id);
  if (!disabled && has) state.disabled = state.disabled.filter((d) => d !== id);
}

function guardProtected(id, force) {
  if (id === PROTECTED_ROLE && !force) {
    throw new AgentError("PROTECTED", `${id} is the only general edit role: without it the crew cannot change files. Pass force to disable it.`);
  }
}

export function removeAgent(id, { force = false } = {}) {
  assertId(id);
  const cat = agentCatalog();
  const inPlugin = cat.plugin.has(id);
  const inUser = cat.user.has(id);
  if (!inPlugin && !inUser) throw new AgentError("NOT_FOUND", `No agent ${id}.`);
  const path = userFile(id);
  const state = readState();
  if (inPlugin) {
    guardProtected(id, force);
    if (inUser) unlinkIfExists(path);
    delete state.base[id];
    setDisabledState(state, id, true);
    writeState(state);
    return finish({ id, action: "disabled" });
  }
  unlinkIfExists(path);
  delete state.base[id];
  setDisabledState(state, id, false);
  writeState(state);
  return finish({ id, action: "deleted" });
}

export function setDisabled(id, disabled, { force = false } = {}) {
  assertId(id);
  const cat = agentCatalog();
  if (!cat.plugin.has(id) && !cat.user.has(id)) throw new AgentError("NOT_FOUND", `No agent ${id}.`);
  const off = Boolean(disabled);
  if (off) guardProtected(id, force);
  const state = readState();
  setDisabledState(state, id, off);
  writeState(state);
  return finish({ id, disabled: off });
}

// ---------- sync to Claude Code ----------

function defaultClaudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

// Copies active user agents to <claudeDir>/agents. Only touches files whose sha256 equals what we recorded.
// Returns { written, removed, conflicts, invalid }, or { error } on failure. Never throws.
// invalid: ids of active user agent files with a mistake; they are not copied.
export function syncClaude({ claudeDir } = {}) {
  try {
    const targetDir = join(resolve(claudeDir || defaultClaudeDir()), "agents");
    const cat = agentCatalog();
    const disabled = new Set(readState().disabled);
    const sync = readSyncState();
    const rec = sync.claude;
    const written = [];
    const removed = [];
    const conflicts = [];
    let dirty = false;

    const active = new Map();
    const invalid = [];
    for (const id of cat.user.keys()) {
      if (disabled.has(id) || !isAgentId(id)) continue;
      try {
        const buf = readFileBuf(userFile(id));
        parseFile(buf.toString("utf8"), { strict: true, id });
        active.set(id, buf);
      } catch {
        // Invalid or unreadable user file: do not push it to Claude Code.
        invalid.push(id);
      }
    }

    for (const [id, buf] of [...active].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const target = join(targetDir, `${id}.md`);
      const want = sha256(buf);
      const st = lstatOrNull(target);
      if (st && (st.isSymbolicLink() || !st.isFile())) {
        conflicts.push(id);
        continue;
      }
      if (st) {
        const cur = sha256(readFileBuf(target));
        if (cur === want) {
          // Identical content: nothing to write; claim it if we had lost track.
          if (rec[id] !== want) {
            rec[id] = want;
            dirty = true;
          }
          continue;
        }
        if (rec[id] !== cur) {
          conflicts.push(id);
          continue;
        }
      }
      writeAtomic(target, buf);
      rec[id] = want;
      dirty = true;
      written.push(id);
    }

    for (const id of Object.keys(rec).sort()) {
      if (active.has(id)) continue;
      const target = join(targetDir, `${id}.md`);
      const st = lstatOrNull(target);
      if (!st) {
        delete rec[id];
        dirty = true;
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile() || sha256(readFileBuf(target)) !== rec[id]) {
        // The user changed or replaced it: leave it alone and stop tracking it.
        conflicts.push(id);
        delete rec[id];
        dirty = true;
        continue;
      }
      unlinkIfExists(target);
      delete rec[id];
      dirty = true;
      removed.push(id);
    }

    if (dirty) writeAtomic(syncPath(), JSON.stringify({ claude: rec }, null, 2) + "\n");
    return { written, removed, conflicts: [...new Set(conflicts)].sort(), invalid: invalid.sort() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
