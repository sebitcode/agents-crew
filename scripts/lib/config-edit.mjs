// Read and change the Agents Crew config files safely (user config.json, repo .agents-crew.json).
// No dependencies. Validation rules live in hooks/lib.mjs (validateConfigData); nothing is duplicated here.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_MAX_BYTES, findUp, logDir, validateConfigData, programPath } from "../hooks/lib.mjs";

export class ConfigEditError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConfigEditError";
    this.code = code;
  }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const FILE_NAME = ".agents-crew.json";

// User file: <logDir>/config.json. Repo file: nearest existing .agents-crew.json from cwd,
// else <git root>/.agents-crew.json, else <cwd>/.agents-crew.json.
export function targetFile({ repo = false, cwd = process.cwd() } = {}) {
  if (!repo) {
    const path = join(logDir(), "config.json");
    return { path, exists: existsSync(path) };
  }
  const start = String(cwd || process.cwd());
  const found = findUp(start, FILE_NAME, (p) => !lstatSync(p).isDirectory());
  if (found && !lstatSync(found).isFile()) throw new ConfigEditError("LINK", `${found} is not a regular file (links are not followed).`);
  if (found) return { path: found, exists: true };
  const git = findUp(start, ".git", (p) => lstatSync(p) !== null);
  const path = git ? join(dirname(git), FILE_NAME) : join(start, FILE_NAME);
  return { path, exists: false };
}

export function readFileData(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    throw err;
  }
  if (!text.trim()) return {};
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ConfigEditError("BAD_JSON", `${path} is not valid JSON. Fix it with \`crew config edit\`.`);
  }
  if (!isObj(data)) throw new ConfigEditError("BAD_JSON", `${path} must contain a JSON object. Fix it with \`crew config edit\`.`);
  return data;
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Key path -> segments. Dots separate segments; a segment that contains dots is written in brackets with
// quotes: pricing["claude-3.5-sonnet"].in (single quotes work too). Throws ConfigEditError INVALID.
function segments(path) {
  const text = String(path);
  const bad = (why) => new ConfigEditError("INVALID", `invalid key ${JSON.stringify(text)}: ${why}`);
  const out = [];
  let i = 0;
  while (i <= text.length) {
    let seg;
    if (text[i] === "[") {
      const q = text[i + 1];
      if (q !== '"' && q !== "'") throw bad("bracket segments need quotes");
      const end = text.indexOf(q + "]", i + 2);
      if (end === -1) throw bad("unclosed bracket");
      seg = text.slice(i + 2, end);
      i = end + 2;
    } else {
      let end = i;
      while (end < text.length && text[end] !== "." && text[end] !== "[") end++;
      seg = text.slice(i, end);
      i = end;
    }
    if (!seg) throw bad("empty segment");
    if (FORBIDDEN.has(seg)) throw bad(`segment "${seg}" is not allowed`);
    out.push(seg);
    if (i === text.length) break;
    if (text[i] === ".") {
      i++;
      if (i === text.length) throw bad("empty segment");
    } else if (text[i] !== "[") throw bad("unexpected character after bracket");
  }
  return out;
}

export function getKey(data, dotPath) {
  let cur = data;
  for (const seg of segments(dotPath)) {
    if (!isObj(cur) || !hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function parseValue(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// loadConfig ignores a file over CONFIG_MAX_BYTES: such a file is never rewritten, and none is made.
const tooBig = (path, why) => new ConfigEditError("TOO_BIG", `${path} ${why} ${CONFIG_MAX_BYTES / 1024} KB, so it is ignored. Nothing was written. Shrink it with \`crew config edit\`.`);

function writeAtomic(path, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  if (Buffer.byteLength(text) > CONFIG_MAX_BYTES) throw tooBig(path, "would be larger than");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text);
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      lastErr = err;
      if (!err || (err.code !== "EPERM" && err.code !== "EBUSY")) break;
      const end = Date.now() + 25 * (i + 1);
      while (Date.now() < end); // short sync wait; Windows may hold the target briefly
    }
  }
  try {
    unlinkSync(tmp);
  } catch {
    // already gone
  }
  throw lastErr;
}

const kindOf = (path) => (path.endsWith(FILE_NAME) ? "repo" : "user");

// Warnings that block a change: any about the changed key (or a parent), or any not present before.
function blocking(before, after, key) {
  const pool = [...before];
  const out = [];
  for (const w of after) {
    const i = pool.indexOf(w);
    if (i >= 0) {
      pool.splice(i, 1);
      continue;
    }
    out.push(w);
  }
  return out;
}

function apply({ path, key, mutate }) {
  const kind = kindOf(path);
  if (existsSync(path) && statSync(path).size > CONFIG_MAX_BYTES) throw tooBig(path, "is larger than");
  const data = readFileData(path);
  const before = structuredClone(data);
  const warningsBefore = validateConfigData(before, kind).warnings;
  const after = structuredClone(data);
  mutate(after);
  const warnings = validateConfigData(after, kind).warnings;
  const keyWarn = warnings.filter((w) => w.startsWith(`${key} `) || w.startsWith(`${key}.`));
  const bad = [...new Set([...keyWarn, ...blocking(warningsBefore, warnings, key)])];
  if (bad.length) throw new ConfigEditError("INVALID", bad.join("; "));
  writeAtomic(path, after);
  return { path, before, after, warnings };
}

export function setKey({ path, key, value }) {
  const segs = segments(key);
  return apply({
    path,
    key: segs.join("."),
    mutate(root) {
      let cur = root;
      for (const seg of segs.slice(0, -1)) {
        if (!hasOwn(cur, seg) || !isObj(cur[seg])) cur[seg] = {};
        cur = cur[seg];
      }
      cur[segs[segs.length - 1]] = value;
    },
  });
}

export function unsetKey({ path, key }) {
  const segs = segments(key);
  return apply({
    path,
    key: segs.join("."),
    mutate(root) {
      const chain = [root];
      let cur = root;
      for (const seg of segs.slice(0, -1)) {
        if (!hasOwn(cur, seg) || !isObj(cur[seg])) return; // nothing to remove
        cur = cur[seg];
        chain.push(cur);
      }
      delete cur[segs[segs.length - 1]];
      for (let i = chain.length - 1; i > 0; i--) {
        if (Object.keys(chain[i]).length) break;
        delete chain[i - 1][segs[i - 1]];
      }
    },
  });
}

// Split on whitespace; a double-quoted part keeps its spaces (paths like "C:\\Program Files\\...").
function splitCommand(cmd) {
  return [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

function defaultEditor() {
  if (process.platform === "win32") return ["notepad"];
  if (process.platform === "darwin") return ["open", "-W", "-t"];
  return ["xdg-open"];
}

export function editFile({ path, editor } = {}) {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{}\n");
  }
  const cmd = String(editor || process.env.VISUAL || process.env.EDITOR || "").trim();
  const parts = cmd ? splitCommand(cmd) : defaultEditor();
  const bin = programPath(parts[0]);
  if (!bin) throw new ConfigEditError("EDITOR", `could not run editor ${parts[0]}: not found on PATH`);
  const res = spawnSync(bin, [...parts.slice(1), path], { stdio: "inherit", shell: false });
  if (res.error) throw new ConfigEditError("EDITOR", `could not run editor ${parts[0]}: ${res.error.message}`);
  const data = readFileData(path);
  const ignored = existsSync(path) && statSync(path).size > CONFIG_MAX_BYTES ? [`larger than ${CONFIG_MAX_BYTES / 1024} KB, the whole file is ignored`] : [];
  return { path, warnings: [...ignored, ...validateConfigData(data, kindOf(path)).warnings] };
}
