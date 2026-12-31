// Local dashboard over the Agents Crew SQLite index. No dependencies.
// Binds to 127.0.0.1 only. Usage: node scripts/dashboard/server.mjs [--port 4319] [--auto]
// --auto: started by the hooks; writes server.json and exits when no chat lease is live.
// Manual mode writes server-manual.json instead. Both files hold {pid, port, startedAt, auto, token, version}.
// An --auto server first replaces an older auto server on its port, once its own db opens.
// Reads are GET. Writes (agents, todos, memories, rules, ideas and findings APIs, shutdown) need the per-server token
// in X-Crew-Token, and so does reading findings and assets (assets-routes.mjs). The token is never put in the page or in a URL: `crew server open`
// asks for a one-time code, puts that in the fragment (#c=<code>), and the page redeems it for the token.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, get as httpGet } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as crewDb from "../lib/crew-db.mjs";
import { loadConfig, logDir, noChatFolder, roleOf, wantedLogDir } from "../hooks/lib.mjs";
import { mainRepo, reachesNetwork, realPath, repoTop } from "../lib/safety.mjs";
import { CATEGORIES, FIND_QUERY_MAX, ID_RE, IMAGE_REF_RE, MAX_RAW_VIEW_BYTES, backupSettings, entryCategory, extractImage, findEntries, findIndex, foldText, injectedContext, listBackups, normalizeEntries, outlineEntries, readBackup, readIndex } from "../lib/backup.mjs";
import { AgentError, addAgent, editAgent, getAgent, listAgents, removeAgent, resetAgent, setDisabled } from "../lib/agents.mjs";
import { TODO_KEEP_DAYS, TODO_STATUSES, getTodo, isOverdue, listTodos, updateTodo } from "../lib/todos.mjs";
import { approveMemory, getMemory, listMemories, memoryRev, restoreMemory, retireMemory } from "../lib/memories.mjs";
import { canonRepo, listNotes, SCOPES } from "../lib/notes.mjs";
import { addRule, listRules, removeRule, updateRule } from "../lib/rules.mjs";
import { STATUSES as IDEA_STATUSES, listIdeas, removeIdea, removeOpinion, setOpinion, setStatus } from "../lib/ideas.mjs";
import { STATUSES as FINDING_STATUSES, listFindings, removeFinding, setStatus as setFindingStatus } from "../lib/findings.mjs";
import { MOMENTS, NETWORK_PATH_ERROR, PREVIEW_PROMPT_MAX, isNetworkPath, previewContext } from "../lib/preview.mjs";
import { createAssetRoutes } from "./assets-routes.mjs";
import { createProjects, keyFor, realDir, rooted } from "./projects.mjs";
import { VERSION, dashboardDir, liveLeaseCount, manualServerInfoPath, portBusyPath, replaceOutdated, serverInfoPath } from "./lifecycle.mjs";

const { byModel, byRole, chains, costOfChats, crewChats, daily, dispatchRepos, dispatches, firstTaskOf, ingest, listTables, openDb, repos, sessions, summary, tableCsv, tablePage } = crewDb;

const HERE = dirname(fileURLToPath(import.meta.url));
// Fixed allow-list: only these two files are ever served.
const STATIC = {
  "/": { file: join(HERE, "index.html"), type: "text/html; charset=utf-8" },
  "/index.html": { file: join(HERE, "index.html"), type: "text/html; charset=utf-8" },
  "/app.js": { file: join(HERE, "app.js"), type: "text/javascript; charset=utf-8" },
};
const INGEST_MIN_MS = 2000;
// One-time codes that the page trades for the token: kept in memory only, never logged.
const CODE_TTL_MS = 60_000;
const MAX_CODES = 5;
const REDEEM_PATH = "/api/open-code/redeem";
let lastIngestAt = 0;
let ingestError = null; // message of the last read of the log, when it failed
const DEFAULT_PORT = 4319;
const WATCHDOG_MS = 15000;
const MAX_BODY_BYTES = 64 * 1024;
// Paths that only answer GET. Any other method on them is 405, before the write guard.
const GET_ONLY = new Set(["/api/health"]);
const AGENTS_PREFIX = "/api/agents";
// AgentError code -> HTTP status. The body carries the code, so the UI can offer "force" on PROTECTED.
const AGENT_STATUS = { BAD_ID: 400, BAD_INPUT: 400, NOT_FOUND: 404, EXISTS: 409, CONFLICT: 409, PROTECTED: 409 };

// `project` in a request is a key of GET /api/projects: every stored folder of that repo, worktrees included.
// `repo` stays one stored spelling.
const perDb = new WeakMap();
const NO_DB = {};
function projectsOf(db) {
  const at = db ?? NO_DB;
  if (!perDb.has(at)) perDb.set(at, createProjects({ listed: () => listedFolders(db) }));
  return perDb.get(at);
}

// For the queries that compare the stored folder as text: the key becomes the spellings of its dispatches.
const byProject = (query) => (db, opts) => {
  if (!opts.project) return query(db, opts);
  const { keyOf } = projectsOf(db);
  return query(db, { ...opts, repos: dispatchRepos(db).filter((r) => keyOf(r) === opts.project) });
};

// For the stores: lib/ looks at the disk of `repo`. One that a link takes to another machine is compared by
// name instead, as its project is.
const localRepo = (query) => (db, opts) =>
  query(db, opts.repo && reachesNetwork(opts.repo) ? { ...opts, repo: undefined, project: keyFor(opts.repo) } : opts);

// sessions() plus first_task: the task of each session's earliest dispatch (whole session, not the filter).
function sessionsWithTask(db, opts) {
  const rows = sessions(db, opts);
  const firstTask = firstTaskOf(db);
  return rows.map((r) => ({ ...r, first_task: firstTask(r.id) }));
}

// The time of a backup, as lib/backup.mjs sorts them. 0 for one that no Date can hold.
const savedAt = (e) => {
  const at = Number(Date.parse(e.last_ts) || e.source_mtime);
  return Math.abs(at) <= 8.64e15 ? at : 0;
};

// The saved chats and those with crew work, one row per id. at: the last activity in ms, 0 when unknown.
function chatRows(db) {
  const crew = new Map((db ? crewChats(db) : []).map((c) => [c.id, c]));
  const saved = readIndex();
  return [...new Set([...saved.keys(), ...crew.keys()])].map((id) => {
    const entry = saved.get(id);
    const work = crew.get(id);
    return { id, entry, work, cwd: entry?.cwd || work?.repo || null, at: Math.max(entry ? savedAt(entry) : 0, Date.parse(work?.last) || 0) };
  });
}

// GET /api/chats: the saved chats and those with crew work, one row per id, latest first. saved: false has no
// stored copy (it may still run). The crew numbers cover the whole chat. q: title and folder, and the first
// task where there is no copy. db null: not open yet, so only the saved ones and `starting`.
function chats(db, { q = "", limit = 200, offset = 0, project, pricing }) {
  const { keyOf } = projectsOf(db);
  const firstTask = db ? firstTaskOf(db) : () => null;
  const needle = q.trim().toLowerCase();
  const has = (text) => String(text ?? "").toLowerCase().includes(needle);
  let rows = chatRows(db);
  if (project) rows = rows.filter((r) => keyOf(r.cwd) === project);
  if (needle) rows = rows.filter((r) => has(r.cwd) || has(r.entry ? r.entry.title : firstTask(r.id)));
  rows.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
  const page = rows.slice(offset, offset + limit);
  const costs = db ? costOfChats(db, page.filter((r) => r.work).map((r) => r.id), { pricing }) : new Map();
  const items = page.map(({ id, entry, work, cwd, at }) => ({
    id,
    saved: !!entry,
    title: entry?.title || null,
    cwd,
    project: keyOf(cwd),
    first_ts: entry?.first_ts ?? work?.started ?? null,
    last_ts: entry?.last_ts ?? null, // of the saved copy; `last` also counts crew work
    last: at ? new Date(at).toISOString() : null,
    messages: entry?.messages ?? null,
    images: entry?.images ?? null,
    bytes_raw: entry?.bytes_raw ?? null,
    bytes_br: entry?.bytes_br ?? null,
    runs: work?.runs ?? 0,
    tokens: work?.tokens ?? 0,
    duration_ms: work?.duration_ms ?? 0,
    cost_usd: costs.get(id) ?? null,
    first_task: work ? firstTask(id) : null,
  }));
  const off = backupSettings(userConfig()).enabled ? {} : { disabled: true };
  return { total: rows.length, items, limit, offset, ...off, ...(db ? {} : { starting: true }) };
}

// The user's config file alone, as when no repo is chosen: the search for a repo file starts at the drive
// root, not at whatever folder the server runs in.
const userConfig = () => loadConfig(parse(logDir()).root);

// summary() plus the configured budget (numbers only, never file paths or warnings).
// A chosen repo's file wins, as in a chat. Only a listed repo is read (no network path, never a link).
// today_usd: cost since local midnight. session_spent_usd: cost of the newest session.
function summaryWithBudget(db, opts) {
  const out = summary(db, opts);
  const chosen = opts.repo ?? opts.project;
  const listed = chosen ? listedRepo(db, chosen) : null;
  const repo = listed && existsSync(listed) ? listed : null; // the file of a folder above is not its own
  const b = (repo ? loadConfig(repo) : userConfig()).budget;
  if (b && (b.session_usd !== undefined || b.daily_usd !== undefined)) {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const base = { pricing: opts.pricing };
    out.budget = {
      session_usd: b.session_usd ?? null,
      daily_usd: b.daily_usd ?? null,
      warn_at: b.warn_at,
      today_usd: summary(db, { ...base, since: midnight.toISOString() }).cost_usd,
      session_spent_usd: sessions(db, { ...base, limit: 1 })[0]?.cost_usd ?? null,
    };
  }
  return out;
}

// Project tab: todos, memories and rules. Only these fields leave the server.
const DONE_TODOS_MAX = 50;
const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k]]));
const todoOut = (r) => ({
  ...pick(r, ["id", "scope", "repo", "text", "status", "priority", "due"]),
  overdue: isOverdue(r),
  ...pick(r, ["keywords", "category", "created", "updated", "done_at"]),
});
// rev: what POST .../approve sends back, so that only the text that was read gets approved.
const memoryOut = (r) => ({
  ...pick(r, ["id", "scope", "repo", "kind", "rule", "why", "triggers", "importance", "keywords", "category", "created", "updated", "last_used", "hits"]),
  rev: memoryRev(r),
});
const ruleOut = (r) => pick(r, ["id", "scope", "repo", "text", "why", "audience", "audience_state", "status", "created", "updated", "rev"]);
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

// `memories` are the approved ones, `pending` those waiting for approval (newest first).
// `rules` are all of them: pending, active and off.
// Without repo: every repo plus global. With repo: that repo plus global. `repos` is never filtered.
// Repos that have todos, memories, rules or ideas. Read without a token: findings are not named here.
function storeRepos(db, tables = ["todo", "memory", "rule", "idea_round"]) {
  const repos = new Set();
  for (const table of tables) {
    if (!hasTable(db, table)) continue;
    for (const r of db.prepare(`SELECT DISTINCT repo FROM ${table} WHERE repo IS NOT NULL AND repo<>''`).all()) repos.add(r.repo);
  }
  return repos;
}

// The rows that a request asks for: of its repo or project plus global, else all. read(opts): a list function
// of lib/, which gives `repo` its meaning.
function scoped(db, read, { repo, project }) {
  if (!project) return read({ repo, all: !repo });
  const { keyOf } = projectsOf(db);
  return read({ all: true }).filter((r) => r.scope === "global" || keyOf(r.repo) === project);
}

// How many rows belong to the repos that the request leaves out. Global rows are never among them.
const elsewhere = (db, read, where) => (where.repo || where.project ? read({ all: true }).length - scoped(db, read, where).length : 0);

// counts=1 adds `counts` (ideas by status, notes, done todos of the last days) and `elsewhere` (what waits in
// the other repos). Read without a token: neither says anything about findings.
function project(db, { counts, ...where }) {
  const repos = storeRepos(db);
  let memories = [];
  let pending = [];
  const readTodos = (o) => (hasTable(db, "todo") ? listTodos(db, o) : []);
  const readPending = (o) => (hasTable(db, "memory") ? listMemories(db, { ...o, pending: true }) : []);
  const readRules = (o) => (hasTable(db, "rule") ? listRules(db, o) : []);
  const since = new Date(Date.now() - TODO_KEEP_DAYS * 86_400_000).toISOString();
  const done = scoped(db, (o) => readTodos({ ...o, done: true }), where)
    .filter((r) => r.done_at >= since)
    .sort((a, b) => b.done_at.localeCompare(a.done_at) || b.id - a.id);
  const todos = [...scoped(db, readTodos, where), ...done.slice(0, DONE_TODOS_MAX)].map(todoOut);
  if (hasTable(db, "memory")) {
    memories = scoped(db, (o) => listMemories(db, { ...o, pending: false }), where).map(memoryOut);
    pending = scoped(db, readPending, where)
      .sort((a, b) => String(b.created ?? "").localeCompare(String(a.created ?? "")) || b.id - a.id)
      .map(memoryOut);
  }
  const rules = scoped(db, readRules, where).map(ruleOut);
  const out = { repos: [...repos].sort(), todos, memories, pending, rules };
  if (!counts) return out;
  const found = ideasOf(db, where).ideas;
  return {
    ...out,
    counts: {
      ideas: Object.fromEntries(IDEA_STATUSES.map((s) => [s, found.filter((i) => i.status === s).length])),
      notes: notesOf(db, where).length,
      done_todos: done.length,
    },
    elsewhere: {
      rules: elsewhere(db, (o) => readRules(o).filter((r) => r.status === "pending"), where),
      memories: elsewhere(db, readPending, where),
      todos: elsewhere(db, readTodos, where),
    },
  };
}

// The rounds and ideas (with their opinions) of a repo or project plus global, else all.
function ideasOf(db, { repo, project }) {
  if (!hasTable(db, "idea")) return { rounds: [], ideas: [] };
  if (!project) return listIdeas(db, { repo, all: !repo });
  const all = listIdeas(db, { all: true });
  const { keyOf } = projectsOf(db);
  const rounds = all.rounds.filter((r) => r.repo === null || keyOf(r.repo) === project);
  const ids = new Set(rounds.map((r) => r.id));
  return { rounds, ideas: all.ideas.filter((i) => ids.has(i.round_id)) };
}

// GET /api/ideas
const ideas = (db, opts) => ({ repos: [...storeRepos(db)].sort(), ...ideasOf(db, opts) });

const notesOf = (db, opts) => (hasTable(db, "note") ? scoped(db, (o) => listNotes(db, o), opts) : []);

// GET /api/notes: the notes of a repo or project plus global, else all, newest first. Nothing writes them here.
const NOTE_KEYS = ["id", "scope", "repo", "kind", "text", "category", "importance", "keywords", "created", "updated", "last_used", "hits", "expires"];
const notes = (db, opts) => ({
  notes: notesOf(db, opts)
    .sort((a, b) => String(b.created ?? "").localeCompare(String(a.created ?? "")) || b.id - a.id)
    .map((r) => pick(r, NOTE_KEYS)),
});

// PUT, DELETE /api/ideas/<id> and /api/ideas/<id>/opinion -> { id, opinion, allow } or null.
function ideaPath(pathname) {
  const m = /^\/api\/ideas\/([^/]*)(\/opinion)?$/.exec(pathname);
  return m ? { id: m[1], opinion: !!m[2], allow: "PUT, DELETE" } : null;
}

// The opinion written here is always the user's own; an idea's text is never written.
function writeIdea(db, res, ip, method, body) {
  const bad = (message) => coded(res, 400, "BAD_INPUT", message);
  if (!/^[1-9]\d{0,14}$/.test(ip.id)) return coded(res, 400, "BAD_ID", "id must be a positive integer");
  const fields = method === "DELETE" ? [] : ip.opinion ? ["verdict", "reason"] : ["status"];
  if (Object.keys(body).some((k) => !fields.includes(k))) return bad(fields.length ? `only ${fields.join(", ")} can be written` : "body must be {}");
  const absent = fields.find((k) => typeof body[k] !== "string");
  if (absent) return bad(`${absent} is required and must be a string`);
  const id = Number(ip.id);
  try {
    db.exec("PRAGMA busy_timeout=400"); // see writeProject
    if (!hasTable(db, "idea")) return coded(res, 404, "NOT_FOUND", `idea I${id} not found`);
    if (ip.opinion) {
      const { verdict, reason } = body;
      return sendJson(res, 200, method === "PUT" ? setOpinion(db, id, { agent: "user", verdict, reason }) : removeOpinion(db, id, "user"));
    }
    if (method === "PUT") return sendJson(res, 200, setStatus(db, id, body.status));
    removeIdea(db, id);
    return sendJson(res, 200, { id, deleted: true });
  } catch (e) {
    if (e?.code === "NOT_FOUND") return coded(res, 404, "NOT_FOUND", e.message);
    if (e instanceof RangeError) return bad(e.message);
    return writeError(res, e, "idea");
  } finally {
    try {
      db.exec("PRAGMA busy_timeout=5000"); // the value openDb sets
    } catch {}
  }
}

// GET /api/findings: the findings of a repo or project with their whole text, else all. Needs the token.
// counts=1 adds `elsewhere`: the open critical and high ones of the other repos.
function findings(db, { counts, ...where }) {
  const stored = hasTable(db, "finding");
  const read = (o) => (stored ? listFindings(db, { ...o, full: true }).findings : []);
  const repos = stored ? db.prepare("SELECT DISTINCT repo FROM finding WHERE repo<>''").all().map((r) => r.repo).sort() : [];
  const found = scoped(db, read, where);
  const serious = (o) => read(o).filter((f) => f.status === "open" && ["critical", "high"].includes(f.severity));
  return {
    repos,
    counts: Object.fromEntries(FINDING_STATUSES.map((s) => [s, found.filter((f) => f.status === s).length])),
    findings: found,
    ...(counts ? { elsewhere: { findings: elsewhere(db, serious, where) } } : {}),
  };
}

// /api/findings and /api/findings/<id> -> { id, allow } or null.
function findingPath(pathname) {
  if (pathname === "/api/findings") return { id: null, allow: "GET" };
  const m = /^\/api\/findings\/([^/]*)$/.exec(pathname);
  return m ? { id: m[1], allow: "PUT, DELETE" } : null;
}

// The token is the user's, so every status is allowed. A finding's text is never written.
function writeFinding(db, res, fp, method, body) {
  const bad = (message) => coded(res, 400, "BAD_INPUT", message);
  if (!/^[1-9]\d{0,14}$/.test(fp.id)) return coded(res, 400, "BAD_ID", "id must be a positive integer");
  const fields = method === "DELETE" ? ["rev"] : ["rev", "status", "reason"];
  if (Object.keys(body).some((k) => !fields.includes(k))) return bad(`only ${fields.join(", ")} can be written`);
  const absent = fields.find((k) => (k !== "reason" || k in body) && typeof body[k] !== "string");
  if (absent) return bad(`${absent} must be a string`);
  const id = Number(fp.id);
  try {
    db.exec("PRAGMA busy_timeout=400"); // see writeProject
    if (!hasTable(db, "finding")) return coded(res, 404, "NOT_FOUND", `finding F${id} not found`);
    const { rev, status, reason } = body;
    if (method === "PUT") return sendJson(res, 200, setFindingStatus(db, id, status, { reason, rev, user: true }));
    removeFinding(db, id, rev);
    return sendJson(res, 200, { id, deleted: true });
  } catch (e) {
    if (e?.code === "NOT_FOUND") return coded(res, 404, "NOT_FOUND", e.message);
    if (e?.code === "CONFLICT") return coded(res, 409, "CONFLICT", e.message);
    if (e instanceof RangeError) return bad(e.message);
    return writeError(res, e, "finding");
  } finally {
    try {
      db.exec("PRAGMA busy_timeout=5000"); // the value openDb sets
    } catch {}
  }
}

// /api/todos/<id> and /api/memories/<id>/(retire|restore|approve) -> { kind, id, allow, fields } or null.
function projectPath(pathname) {
  const todo = /^\/api\/todos\/([^/]*)$/.exec(pathname);
  if (todo) return { kind: "todo", id: todo[1], allow: "PUT", fields: ["status"] };
  const memory = /^\/api\/memories\/([^/]*)\/(retire|restore|approve)$/.exec(pathname);
  if (memory) return { kind: memory[2], id: memory[1], allow: "POST", fields: memory[2] === "approve" ? ["rev"] : [] };
  return null;
}

const coded = (res, status, code, message, extra) => sendJson(res, status, { error: message, code }, extra);

// What is left of a failed write: a locked database, or an error of ours.
function writeError(res, e, what) {
  if (/database is locked|busy/i.test(String(e?.message))) return coded(res, 503, "BUSY", "crew db busy, retry", { "Retry-After": "1" });
  console.error(`${what} write failed: ` + (e?.message ?? String(e)));
  return fail(res, 500, "write failed");
}

function writeProject(db, res, pp, body) {
  if (!/^[1-9]\d{0,14}$/.test(pp.id)) return coded(res, 400, "BAD_ID", "id must be a positive integer");
  const unknown = Object.keys(body).filter((k) => !pp.fields.includes(k));
  if (unknown.length) return coded(res, 400, "BAD_INPUT", pp.fields.length ? `only ${pp.fields.join(", ")} can be written` : "body must be {}");
  if (pp.kind === "todo" && !TODO_STATUSES.includes(body.status)) return coded(res, 400, "BAD_INPUT", `status must be one of: ${TODO_STATUSES.join(", ")}`);
  if (pp.kind === "approve" && typeof body.rev !== "string") return coded(res, 400, "BAD_INPUT", "rev is required: the string from GET /api/project");
  const id = Number(pp.id);
  const missing = () => coded(res, 404, "NOT_FOUND", `${pp.kind === "todo" ? "todo T" : "memory M"}${id} not found`);
  try {
    // node:sqlite blocks the whole server while it waits for a lock: wait briefly, the client can retry.
    db.exec("PRAGMA busy_timeout=400");
    if (!hasTable(db, pp.kind === "todo" ? "todo" : "memory")) return missing();
    if (pp.kind === "todo") {
      if (!updateTodo(db, id, { status: body.status }).ok) return missing();
      const row = getTodo(db, id); // null when another process removed it just now
      return row ? sendJson(res, 200, todoOut(row)) : missing();
    }
    if (pp.kind === "restore") return sendJson(res, 200, memoryOut(restoreMemory(db, id)));
    if (pp.kind === "approve") return sendJson(res, 200, memoryOut(approveMemory(db, id, { rev: body.rev })));
    if (!getMemory(db, id)) return missing();
    retireMemory(db, id);
    return sendJson(res, 200, { id, retired: true });
  } catch (e) {
    if (e?.code === "NOT_FOUND") return missing();
    // Every other RangeError left here is a clash with what is stored (ids and status are checked above).
    if (e instanceof RangeError) return coded(res, 409, "CONFLICT", e.message);
    return writeError(res, e, "project");
  } finally {
    try {
      db.exec("PRAGMA busy_timeout=5000"); // the value openDb sets
    } catch {}
  }
}

// POST /api/rules and PUT, DELETE /api/rules/<id> -> { id, allow, fields } or null.
function rulePath(pathname) {
  if (pathname === "/api/rules") return { id: null, allow: "POST", fields: ["text", "why", "audience", "scope", "repo"] };
  const rule = /^\/api\/rules\/([^/]*)$/.exec(pathname);
  return rule ? { id: rule[1], allow: "PUT, DELETE", fields: ["rev", "text", "why", "audience", "status"] } : null;
}

// A rule written here is the user's own: POST stores it active. `why` may be null or "" (none).
function writeRule(db, res, rp, method, body) {
  const bad = (message) => coded(res, 400, "BAD_INPUT", message);
  if (rp.id !== null && !/^[1-9]\d{0,14}$/.test(rp.id)) return coded(res, 400, "BAD_ID", "id must be a positive integer");
  const fields = method === "DELETE" ? ["rev"] : rp.fields;
  if (Object.keys(body).some((k) => !fields.includes(k))) return bad(`only ${fields.join(", ")} can be written`);
  const text = Object.entries(body).find(([k, v]) => typeof v !== "string" && !((k === "why" || k === "repo") && v === null));
  if (text) return bad(`${text[0]} must be a string`);
  if (rp.id === null) {
    if (body.text === undefined || body.audience === undefined) return bad("text and audience are required");
    if (!SCOPES.includes(body.scope)) return bad(`scope must be one of: ${SCOPES.join(", ")}`);
  } else {
    if (body.rev === undefined) return bad("rev is required: the string from GET /api/project");
    if (method === "PUT" && Object.keys(body).length < 2) return bad("nothing to change");
  }
  const id = Number(rp.id);
  try {
    db.exec("PRAGMA busy_timeout=400"); // see writeProject
    if (rp.id === null) {
      let repo;
      if (body.scope === "repo") {
        const listed = listedRepo(db, body.repo ?? "");
        if (!listed) return bad("repo must be one of the repos the dashboard lists");
        if (!existsSync(listed)) return bad("the folder of this repo no longer exists");
        const top = repoTop(listed); // the root is what a chat loads rules for
        repo = realDir(mainRepo(top) ?? top); // its real name: every other name of the folder leads to it
        if (rooted(canonRepo(repo)) !== canonRepo(repo)) return bad("a drive cannot have rules of its own: a chat there may not load them");
      }
      const { text, why, audience, scope } = body;
      return sendJson(res, 201, ruleOut(addRule(db, { text, why, audience, scope, repo, status: "active" })));
    }
    if (!hasTable(db, "rule")) return coded(res, 404, "NOT_FOUND", `rule R${id} not found`);
    if (method === "DELETE") {
      removeRule(db, id, body.rev);
      return sendJson(res, 200, { id, deleted: true });
    }
    const { rev, ...change } = body;
    return sendJson(res, 200, ruleOut(updateRule(db, id, rev, change)));
  } catch (e) {
    if (e?.code === "NOT_FOUND") return coded(res, 404, "NOT_FOUND", e.message);
    if (["CONFLICT", "LIMIT", "DUPLICATE"].includes(e?.code)) return coded(res, 409, e.code, e.message);
    if (e instanceof RangeError) return bad(e.message);
    return writeError(res, e, "rule");
  } finally {
    try {
      db.exec("PRAGMA busy_timeout=5000"); // the value openDb sets
    } catch {}
  }
}

// The listed repos, as stored: those of the Project tab, of the dispatches and of the backed up chats. Without a
// db, only the last ones.
function listedFolders(db) {
  const stored = [...(db ? [...dispatchRepos(db), ...storeRepos(db)] : []), ...[...readIndex().values()].map((e) => e.cwd)];
  return new Set(stored.filter(isLocal));
}
const isLocal = (r) => typeof r === "string" && isAbsolute(rooted(r)) && !isNetworkPath(r);

// GET /api/projects. The time of a folder is that of its last chat in GET /api/chats.
function projectList(db) {
  // A repo with only notes is shown too, and is not in listedFolders: its context, rules and assets stay refused.
  // It is marked, so that the page does not ask for them.
  const listed = listedFolders(db);
  const noted = new Set([...storeRepos(db, ["note"])].filter((r) => isLocal(r) && !listed.has(r)));
  const times = new Map([...listed, ...noted].map((r) => [r, 0]));
  for (const { cwd, at } of chatRows(db)) if (cwd) times.set(cwd, Math.max(times.get(cwd) ?? 0, at));
  return projectsOf(db).list(times, noted);
}

// The listed repo that `given` names, by its folder or its project key, or null. The request only selects one
// of them; it is never used as a path of its own. A key gives the top of the listed folder's own repo: the
// repo of that name when it is listed, else a worktree of it. Never one that a link takes to another machine.
// A folder that is gone comes only when its own name was given: the caller checks.
function listedRepo(db, given) {
  const path = rooted(given);
  if (path.length > 1000 || !isAbsolute(path) || isNetworkPath(path)) return null;
  const name = canonRepo(path);
  const listed = [...listedFolders(db)].map((r) => resolve(rooted(r)));
  const { find } = projectsOf(db);
  const named = (folders) => folders.find((r) => canonRepo(r) === name);
  let repo = named(listed);
  if (!repo) {
    const roots = listed.map(find).filter((p) => p.key === keyFor(path) && !reachesNetwork(p.root) && existsSync(p.root)).map((p) => p.root);
    repo = named(roots) ?? roots[0];
  }
  return repo && !reachesNetwork(repo) ? repo : null;
}

// GET /api/context: what a new chat of a repo would be given (lib/preview.mjs). Reads only: no ingest.
async function handleContext(db, res, url) {
  const p = url.searchParams;
  const moment = p.get("moment") || "session";
  if (!MOMENTS.includes(moment)) return fail(res, 400, `moment must be one of: ${MOMENTS.join(", ")}`);
  const prompt = p.get("prompt") ?? "";
  if (prompt.length > PREVIEW_PROMPT_MAX) return fail(res, 400, `prompt must be at most ${PREVIEW_PROMPT_MAX} characters`);
  const role = moment === "subagent" ? roleOf(p.get("role")) : null;
  if (moment === "subagent" && !role) return fail(res, 400, "role must be a known crew role");
  if (isNetworkPath(p.get("repo") ?? "")) return fail(res, 400, NETWORK_PATH_ERROR);
  const repo = listedRepo(db, p.get("repo") ?? "");
  if (!repo) return fail(res, 400, "repo must be one of the repos the dashboard lists");
  return sendJson(res, 200, await previewContext({ repo, moment, prompt, role }));
}

// Saved chats are files: this one also answers while there is no db. It is the only one with pages.
const CHATS_ROUTE = "/api/chats";
const ROUTES = {
  "/api/project": localRepo(project),
  "/api/ideas": localRepo(ideas),
  "/api/notes": localRepo(notes),
  "/api/projects": projectList,
  [CHATS_ROUTE]: chats,
  "/api/summary": byProject(summaryWithBudget),
  "/api/chains": byProject(chains),
  "/api/roles": byProject(byRole),
  "/api/models": byProject(byModel),
  "/api/sessions": byProject(sessionsWithTask),
  "/api/dispatches": byProject(dispatches),
  "/api/repos": byProject(repos),
  "/api/daily": byProject(daily),
};

const DATA_ROUTES = new Set(["/api/tables", "/api/table", "/api/table.csv"]);
// Session backups (brotli transcripts). They live in files, not in the database, so no db is needed.
const BACKUP_ROUTES = new Set(["/api/backups", "/api/backup", "/api/backup.jsonl", "/api/backup/image", "/api/backup/outline", "/api/backup/find", "/api/backup/context"]);

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(body);
}

function sendJson(res, status, obj, extra) {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(obj), extra);
}

const fail = (res, status, message, extra) => sendJson(res, status, { error: message }, extra);

// Returns { opts } or { error }. paged: also reads q and offset.
function parseQuery(params, { paged = false } = {}) {
  const opts = {};
  const since = params.get("since");
  if (since !== null && since !== "") {
    try {
      const norm = crewDb.normalizeSince(since);
      if (norm !== undefined) opts.since = norm;
    } catch {
      return { error: "since must be an ISO date" };
    }
  }
  const limit = params.get("limit");
  if (limit !== null && limit !== "") {
    const n = Number(limit);
    if (!/^\d+$/.test(limit) || !Number.isInteger(n) || n < 1 || n > 1000) {
      return { error: "limit must be an integer from 1 to 1000" };
    }
    opts.limit = n;
  }
  for (const key of ["repo", "session", "role"]) {
    const v = params.get(key);
    if (v === null || v === "") continue;
    if (v.length > 500) return { error: `${key} must be at most 500 characters` };
    // Before any file access: a share that does not answer blocks the whole server.
    if (key === "repo" && isNetworkPath(v)) return { error: "repo must not be a network or device path", code: "BAD_INPUT" };
    opts[key] = v;
  }
  const project = params.get("project");
  if (project !== null && project !== "") {
    const bad = (error) => ({ error, code: "BAD_INPUT" });
    if (project.length > 1000) return bad("project must be at most 1000 characters");
    if (!isAbsolute(rooted(project)) || isNetworkPath(project)) return bad("project must be a key from GET /api/projects");
    if (opts.repo) return bad("give repo or project, not both");
    opts.project = keyFor(project); // compared with keys only, never used as a path
  }
  if (params.get("counts") === "1") opts.counts = true;
  if (paged) {
    opts.q = params.get("q") ?? "";
    if (opts.q.length > 200) return { error: "q must be at most 200 characters" };
    const offset = params.get("offset") || "0";
    if (!/^\d{1,9}$/.test(offset)) return { error: "offset must be an integer from 0 to 999999999" };
    opts.offset = Number(offset);
  }
  return { opts };
}

// maxRawBytes: largest backup the reader will inflate (default 50 MB); tests lower it.
// token: secret for write requests (X-Crew-Token); generated when absent, exposed as server.token.
// onShutdown: called after POST /api/shutdown has answered; default closes the server.
// codeTtlMs: how long a code of POST /api/open-code works; tests lower it.
// assetOptions: clock, spawn, platform, env and idle time of assets-routes.mjs; for tests.
export function createDashboardServer({ db, maxRawBytes = MAX_RAW_VIEW_BYTES, token, onShutdown, codeTtlMs = CODE_TTL_MS, assetOptions = {} } = {}) {
  let currentDb = db ?? null;
  const secret = typeof token === "string" && token.length >= 16 ? token : randomBytes(32).toString("base64url");
  const secretBuf = Buffer.from(secret, "utf8");
  let viewCache = null; // last parsed backup: { key, entries, counts, entry }
  let rawCache = null; // last inflated backup, for images: { key, raw }
  let codes = []; // live one-time codes, oldest first: { buf, expires, open }
  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch {
      if (!res.headersSent) fail(res, 500, "internal error");
      else res.end();
    }
  });

  server.setDb = (d) => {
    currentDb = d;
  };
  server.token = secret;

  const assetRoutes = createAssetRoutes({
    knownRepos() {
      if (!currentDb) throw Object.assign(new Error("starting"), { code: "STARTING" });
      const { find } = projectsOf(currentDb);
      return [...listedFolders(currentDb)].map(rooted).filter((r) => !find(r).away && !reachesNetwork(r)); // the routes read them; find() may be a minute old
    },
    guard: writeRefusal,
    origin: originRefusal,
    readBody: readJsonBody,
    coded,
    sendJson,
    headers: SECURITY_HEADERS,
    ...assetOptions,
  });

  function hostAllowed(req) {
    const port = server.address()?.port;
    if (!port) return false;
    const host = String(req.headers.host ?? "").toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  // Raw table browser: /api/tables, /api/table, /api/table.csv. Read-only; validation lives in crew-db.
  function handleData(res, url, extra) {
    try {
      if (url.pathname === "/api/tables") return sendJson(res, 200, listTables(currentDb), extra);
      const csv = url.pathname === "/api/table.csv";
      const p = url.searchParams;
      const num = (key, def) => {
        const v = p.get(key);
        if (v === null || v === "") return def;
        if (!/^\d{1,9}$/.test(v)) throw new RangeError(`${key} must be a non-negative integer`);
        return Number(v);
      };
      const page = tablePage(currentDb, {
        name: p.get("name") ?? undefined,
        sort: p.get("sort") ?? undefined,
        dir: p.get("dir") || "asc",
        q: p.get("q") ?? undefined,
        limit: num("limit", 100),
        offset: csv ? 0 : num("offset", 0), // a download starts at the first row; /api/table has the total
        maxLimit: csv ? 5000 : 500,
      });
      if (!csv) return sendJson(res, 200, page, extra);
      return send(res, 200, "text/csv; charset=utf-8", tableCsv(page), {
        ...extra,
        "Content-Disposition": `attachment; filename="${p.get("name")}.csv"`,
      });
    } catch (e) {
      if (e instanceof RangeError) return fail(res, 400, e.message, extra);
      console.error("query failed: " + (e?.message ?? String(e)));
      return fail(res, 500, "query failed", extra);
    }
  }

  // Session backups: /api/backups (list), /api/backup (paged entries), /api/backup.jsonl (download),
  // /api/backup/outline (one short line per entry), /api/backup/find (text search in one chat),
  // /api/backup/context (the text the host recorded as injected, placed by the outline's n).
  // The file is always found through the index by a validated id; no path is built from the request.
  function handleBackups(res, url) {
    try {
      const p = url.searchParams;
      const num = (key, def, min, max) => {
        const v = p.get(key);
        if (v === null || v === "") return def;
        const n = /^\d{1,9}$/.test(v) ? Number(v) : NaN;
        if (!Number.isInteger(n) || n < min || n > max) throw new RangeError(`${key} must be an integer from ${min} to ${max}`);
        return n;
      };
      if (url.pathname === "/api/backups") {
        const q = p.get("q") ?? "";
        if (q.length > 200) throw new RangeError("q must be at most 200 characters");
        const limit = num("limit", 200, 1, 1000);
        const offset = num("offset", 0, 0, 999_999_999);
        const off = backupSettings(userConfig()).enabled ? {} : { disabled: true };
        return sendJson(res, 200, { ...listBackups({ q, limit, offset }), limit, offset, ...off });
      }
      const id = p.get("id") ?? "";
      if (!ID_RE.test(id)) throw new RangeError("id must be 1-100 characters of A-Z a-z 0-9 _ -");
      if (url.pathname === "/api/backup/image") {
        const ref = p.get("ref") ?? "";
        if (!IMAGE_REF_RE.test(ref)) throw new RangeError("ref must look like 12.0 or 12.0.1");
        const ie = readIndex().get(id);
        if (!ie) return fail(res, 404, "backup not found");
        const ikey = `${id}:${ie.bytes_br}:${ie.source_mtime}`;
        if (rawCache?.key !== ikey) rawCache = { key: ikey, raw: readBackup(id, { maxBytes: maxRawBytes }).raw };
        const img = extractImage(rawCache.raw, ref);
        return send(res, 200, img.media_type, img.data, {
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": `inline; filename="${id}-${ref}.${img.ext}"`,
          "Cache-Control": "private, max-age=3600",
        });
      }
      const jsonl = url.pathname === "/api/backup.jsonl";
      const outline = url.pathname === "/api/backup/outline";
      const find = url.pathname === "/api/backup/find";
      const context = url.pathname === "/api/backup/context";
      const q = find ? p.get("q") ?? "" : "";
      if (find && (q.length > FIND_QUERY_MAX || !foldText(q).trim())) throw new RangeError(`q must be 1 to ${FIND_QUERY_MAX} characters, not only spaces`);
      const limit = jsonl ? 1 : find ? num("limit", 200, 1, 1000) : outline || context ? num("limit", 10000, 1, 20000) : num("limit", 200, 1, 1000);
      const offset = jsonl ? 0 : num("offset", 0, 0, 999_999_999);
      const { entry, raw } = readBackup(id, { maxBytes: maxRawBytes });
      if (jsonl) {
        return send(res, 200, "application/x-ndjson; charset=utf-8", raw, { "Content-Disposition": `attachment; filename="${id}.jsonl"` });
      }
      const key = `${id}:${entry.bytes_br}:${entry.source_mtime}`;
      if (viewCache?.key !== key) {
        const all = normalizeEntries(raw.toString("utf8"));
        const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
        for (const e of all) counts[entryCategory(e)]++;
        viewCache = { key, entries: all, counts, entry };
      }
      // kinds=user,tool_use: only these categories; offset, limit and total then refer to the filtered list.
      // counts always covers every entry, so the reader can label its chips.
      let entries = viewCache.entries;
      const kinds = p.get("kinds");
      if (kinds !== null && kinds !== "") {
        const want = kinds.split(",");
        if (want.length > CATEGORIES.length || want.some((k) => !CATEGORIES.includes(k))) throw new RangeError("kinds must be a comma list of: " + CATEGORIES.join(", "));
        entries = entries.filter((e) => want.includes(entryCategory(e)));
      }
      if (find) {
        // The whole text of every entry, prepared once per backup.
        viewCache.find ??= findIndex(normalizeEntries(raw.toString("utf8"), { max: Infinity }));
        const found = findEntries(viewCache.find, q, { offset, limit, kinds: kinds ? kinds.split(",") : null });
        return sendJson(res, 200, { id, q, total: found.total, offset, limit, more: offset + found.hits.length < found.total, hits: found.hits });
      }
      if (context) {
        // Built once per backup, from the same entry list that the outline numbers.
        viewCache.context ??= injectedContext(raw.toString("utf8"), viewCache.entries);
        const { items, note } = viewCache.context;
        return sendJson(res, 200, { id, total: items.length, offset, limit, items: items.slice(offset, offset + limit), ...(note ? { note } : {}) });
      }
      if (outline) {
        // Built once per backup. n stays the position in the whole chat, also under kinds.
        viewCache.outline ??= outlineEntries(viewCache.entries);
        const items = entries === viewCache.entries ? viewCache.outline : viewCache.outline.filter((o) => kinds.split(",").includes(o.cat));
        return sendJson(res, 200, { id, total: items.length, all: viewCache.entries.length, offset, limit, items: items.slice(offset, offset + limit) });
      }
      const { file, source, ...meta } = entry;
      return sendJson(res, 200, { ...meta, total: entries.length, all: viewCache.entries.length, counts: viewCache.counts, offset, limit, entries: entries.slice(offset, offset + limit) });
    } catch (e) {
      if (e instanceof RangeError) return fail(res, 400, e.message);
      if (e?.code === "ENOENT") return fail(res, 404, "backup not found");
      if (e?.code === "EINVAL") return fail(res, 400, e.message);
      if (e?.code === "EMEDIA") return fail(res, 415, e.message);
      if (e?.code === "E2BIG") return fail(res, 413, "backup too large to open here; use crew-backup show --raw");
      console.error("backup failed: " + (e?.message ?? String(e)));
      return fail(res, 500, "backup failed");
    }
  }

  // Every write must pass all of these. Returns an error message, or null when the request may write.
  // originRefusal is all of them but the token: redeeming a one-time code has only those.
  function originRefusal(req) {
    if (!hostAllowed(req)) return "forbidden host";
    const port = server.address()?.port;
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return "forbidden origin";
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return "cross-site request refused";
    return null;
  }

  function writeRefusal(req) {
    const elsewhere = originRefusal(req);
    if (elsewhere) return elsewhere;
    const given = req.headers["x-crew-token"];
    if (typeof given !== "string") return "missing token";
    const buf = Buffer.from(given, "utf8");
    if (buf.length !== secretBuf.length || !timingSafeEqual(buf, secretBuf)) return "bad token";
    return null;
  }

  // Resolves the parsed JSON body ({} when there is none), or null after it has answered with an error.
  function readJsonBody(req, res) {
    return new Promise((resolve) => {
      const len = req.headers["content-length"];
      const hasBody = (len !== undefined && len !== "0") || req.headers["transfer-encoding"] !== undefined;
      if (!hasBody) {
        req.resume();
        return resolve({});
      }
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (type !== "application/json") {
        fail(res, 415, "Content-Type must be application/json", { Connection: "close" });
        return resolve(null);
      }
      const tooBig = () => {
        fail(res, 413, `body larger than ${MAX_BODY_BYTES} bytes`, { Connection: "close" });
        resolve(null);
      };
      if (len !== undefined && !(Number(len) <= MAX_BODY_BYTES)) return tooBig();
      const chunks = [];
      let size = 0;
      let done = false;
      req.on("data", (c) => {
        if (done) return;
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          done = true;
          chunks.length = 0;
          // Stop reading: answer, then drop the connection once the answer is out.
          req.pause();
          res.on("finish", () => req.destroy());
          return tooBig();
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (done) return;
        done = true;
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          fail(res, 400, "body is not valid JSON");
          return resolve(null);
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          fail(res, 400, "body must be a JSON object");
          return resolve(null);
        }
        resolve(body);
      });
      req.on("error", () => {
        if (done) return;
        done = true;
        resolve(null);
      });
    });
  }

  function agentFail(res, e) {
    if (e instanceof AgentError && Object.hasOwn(AGENT_STATUS, e.code)) {
      return sendJson(res, AGENT_STATUS[e.code], { error: e.message, code: e.code });
    }
    console.error("agents failed: " + (e?.message ?? String(e)));
    return fail(res, 500, "agents operation failed");
  }

  // /api/agents[/<id>[/<action>]] -> { id, action } or { error }.
  function agentPath(pathname) {
    if (pathname === AGENTS_PREFIX) return { id: null, action: null };
    if (!pathname.startsWith(AGENTS_PREFIX + "/")) return null;
    const parts = pathname.slice(AGENTS_PREFIX.length + 1).split("/");
    if (parts.length > 2 || parts[0] === "") return null;
    if (parts.length === 2 && !["enable", "disable", "reset"].includes(parts[1])) return null;
    try {
      return { id: decodeURIComponent(parts[0]), action: parts[1] ?? null };
    } catch {
      return { error: "bad agent id encoding" };
    }
  }

  function handleAgentsGet(res, ap) {
    try {
      if (ap.id === null) return sendJson(res, 200, listAgents());
      return sendJson(res, 200, getAgent(ap.id));
    } catch (e) {
      return agentFail(res, e);
    }
  }

  // open: what the page shows first (assetRoutes.checkOpen), or null.
  function newCode(open) {
    const code = randomBytes(32).toString("base64url");
    codes.push({ buf: Buffer.from(code, "utf8"), expires: Date.now() + codeTtlMs, open });
    codes = codes.slice(-MAX_CODES);
    return code;
  }

  // The token for a live code, which is then spent. The only request that gives the token out.
  async function redeem(req, res) {
    const body = await readJsonBody(req, res);
    if (body === null) return;
    const given = Buffer.from(typeof body.code === "string" ? body.code : "", "utf8");
    const now = Date.now();
    codes = codes.filter((c) => c.expires > now);
    const at = codes.findIndex((c) => c.buf.length === given.length && timingSafeEqual(c.buf, given));
    if (at < 0) return fail(res, 403, "unknown, used or expired code");
    const [{ open }] = codes.splice(at, 1);
    return sendJson(res, 200, { token: secret, ...(open ? { open: assetRoutes.openOut(open) } : {}) });
  }

  // Non-GET requests. The guard has passed. Async: reads the body.
  async function handleWrite(req, res, url) {
    const method = req.method;
    if (url.pathname === "/api/shutdown") {
      if (method !== "POST") return fail(res, 405, "method not allowed", { Allow: "POST" });
      if ((await readJsonBody(req, res)) === null) return;
      res.on("finish", () => {
        setImmediate(() => {
          if (onShutdown) onShutdown();
          else {
            server.close();
            server.closeAllConnections?.();
          }
        });
      });
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === "/api/open-code") {
      if (method !== "POST") return fail(res, 405, "method not allowed", { Allow: "POST" });
      const input = await readJsonBody(req, res);
      if (input === null) return;
      let open = null;
      if (input.open !== undefined) {
        if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });
        try {
          open = await assetRoutes.checkOpen(input.open);
        } catch (e) {
          return assetRoutes.refuse(res, e, 400);
        }
      }
      // target: tells the CLI that what it asked to show was taken: an older server ignores it.
      return sendJson(res, 200, { code: newCode(open), ...(open ? { target: true } : {}) });
    }
    const pp = projectPath(url.pathname);
    if (pp) {
      if (method !== pp.allow) return fail(res, 405, "method not allowed", { Allow: pp.allow });
      const input = await readJsonBody(req, res);
      if (input === null) return;
      if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });
      return writeProject(currentDb, res, pp, input);
    }
    const rp = rulePath(url.pathname);
    if (rp) {
      if (!rp.allow.split(", ").includes(method)) return fail(res, 405, "method not allowed", { Allow: rp.allow });
      const input = await readJsonBody(req, res);
      if (input === null) return;
      if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });
      return writeRule(currentDb, res, rp, method, input);
    }
    const ip = ideaPath(url.pathname);
    if (ip) {
      if (!ip.allow.split(", ").includes(method)) return fail(res, 405, "method not allowed", { Allow: ip.allow });
      const input = await readJsonBody(req, res);
      if (input === null) return;
      if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });
      return writeIdea(currentDb, res, ip, method, input);
    }
    const fp = findingPath(url.pathname);
    if (fp) {
      if (!fp.allow.split(", ").includes(method)) return fail(res, 405, "method not allowed", { Allow: fp.allow });
      const input = await readJsonBody(req, res);
      if (input === null) return;
      if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });
      return writeFinding(currentDb, res, fp, method, input);
    }
    const ap = agentPath(url.pathname);
    if (!ap) return fail(res, 404, "not found");
    if (ap.error) return fail(res, 400, ap.error);
    let allow;
    if (ap.id === null) allow = "GET, POST";
    else if (ap.action === null) allow = "GET, PUT, DELETE";
    else allow = "POST";
    if (!allow.split(", ").includes(method)) return fail(res, 405, "method not allowed", { Allow: allow });
    const body = await readJsonBody(req, res);
    if (body === null) return;
    const force = url.searchParams.get("force") === "1" || body.force === true;
    try {
      let out;
      let status = 200;
      if (ap.id === null) {
        out = addAgent(body);
        status = 201;
      } else if (method === "PUT") out = editAgent(ap.id, body);
      else if (method === "DELETE") out = removeAgent(ap.id, { force });
      else if (ap.action === "enable") out = setDisabled(ap.id, false);
      else if (ap.action === "disable") out = setDisabled(ap.id, true, { force });
      else out = resetAgent(ap.id);
      return sendJson(res, status, { ...out, restartNeeded: true });
    } catch (e) {
      return agentFail(res, e);
    }
  }

  function handle(req, res) {
    if (!hostAllowed(req)) return fail(res, 403, "forbidden host");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return fail(res, 403, "cross-site request refused");

    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return fail(res, 400, "bad request");
    }

    if (assetRoutes.handle(req, res, url)) return;

    if (req.method !== "GET") {
      // Read-only paths: 405 without touching the body or the token.
      const p = url.pathname;
      if (GET_ONLY.has(p) || Object.hasOwn(STATIC, p) || Object.hasOwn(ROUTES, p) || DATA_ROUTES.has(p) || BACKUP_ROUTES.has(p) || p === "/api/context") {
        return fail(res, 405, "method not allowed", { Allow: "GET" });
      }
      // Redeeming a code is how the page gets the token, so it cannot ask for it.
      const redeeming = p === REDEEM_PATH;
      if (redeeming && req.method !== "POST") return fail(res, 405, "method not allowed", { Allow: "POST" });
      const refusal = redeeming ? originRefusal(req) : writeRefusal(req);
      if (refusal) return fail(res, 403, refusal, { Connection: "close" });
      (redeeming ? redeem(req, res) : handleWrite(req, res, url)).catch(() => {
        if (!res.headersSent) fail(res, 500, "internal error");
        else res.end();
      });
      return;
    }

    if (url.pathname === "/api/health") return sendJson(res, 200, { ok: true, app: "agents-crew-dashboard", pid: process.pid, version: VERSION });

    if (url.pathname === "/api/open-code" || url.pathname === REDEEM_PATH) return fail(res, 405, "method not allowed", { Allow: "POST" });

    const ap = agentPath(url.pathname);
    if (ap) {
      if (ap.error) return fail(res, 400, ap.error);
      if (ap.action !== null) return fail(res, 405, "method not allowed", { Allow: "POST" });
      return handleAgentsGet(res, ap);
    }

    const pp = projectPath(url.pathname);
    if (pp) return fail(res, 405, "method not allowed", { Allow: pp.allow });
    const rp = rulePath(url.pathname);
    if (rp) return fail(res, 405, "method not allowed", { Allow: rp.allow });
    const ip = ideaPath(url.pathname);
    if (ip) return fail(res, 405, "method not allowed", { Allow: ip.allow });

    // The one read that needs the token: another account on this computer can reach the port.
    const fp = findingPath(url.pathname);
    if (fp) {
      const refusal = writeRefusal(req);
      if (refusal) return fail(res, 403, refusal);
      if (fp.id !== null) return fail(res, 405, "method not allowed", { Allow: fp.allow });
      if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });
      const parsed = parseQuery(url.searchParams);
      if (parsed.error) return parsed.code ? coded(res, 400, parsed.code, parsed.error) : fail(res, 400, parsed.error);
      try {
        return sendJson(res, 200, localRepo(findings)(currentDb, parsed.opts));
      } catch (e) {
        console.error("query failed: " + (e?.message ?? String(e)));
        return fail(res, 500, "query failed");
      }
    }

    const asset = Object.hasOwn(STATIC, url.pathname) ? STATIC[url.pathname] : null;
    if (asset) {
      let body;
      try {
        body = readFileSync(asset.file);
      } catch {
        return fail(res, 500, "asset missing");
      }
      return send(res, 200, asset.type, body, { "Cache-Control": "no-store" });
    }

    if (BACKUP_ROUTES.has(url.pathname)) return handleBackups(res, url);

    if (url.pathname === "/api/context") {
      if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });
      handleContext(currentDb, res, url).catch((e) => {
        console.error("context preview failed: " + (e?.message ?? String(e)));
        if (!res.headersSent) fail(res, 500, "context preview failed");
        else res.end();
      });
      return;
    }

    const fn = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : null;
    if (!fn && !DATA_ROUTES.has(url.pathname)) return fail(res, 404, "not found");

    if (!currentDb && url.pathname !== CHATS_ROUTE) return fail(res, 503, "starting", { "Retry-After": "1" });

    const isData = DATA_ROUTES.has(url.pathname);
    const parsed = isData ? { opts: {} } : parseQuery(url.searchParams, { paged: url.pathname === CHATS_ROUTE });
    if (parsed.error) return parsed.code ? coded(res, 400, parsed.code, parsed.error) : fail(res, 400, parsed.error);

    // Throttled: at most one ingest per INGEST_MIN_MS. On failure keep serving indexed data.
    const now = Date.now();
    if (currentDb && now - lastIngestAt >= INGEST_MIN_MS) {
      lastIngestAt = now;
      try {
        ingest(currentDb);
        ingestError = null;
      } catch (e) {
        const message = e?.message ?? String(e);
        // Polling needs no token and this goes to a file: once per message, or it grows without limit.
        if (message !== ingestError) console.error("ingest failed: " + message);
        ingestError = message;
      }
    }
    const extra = ingestError !== null ? { "X-Ingest-Error": "1" } : undefined;
    if (isData) return handleData(res, url, extra);
    try {
      const { pricing } = userConfig();
      return sendJson(res, 200, fn(currentDb, { ...parsed.opts, pricing }), extra);
    } catch (e) {
      console.error("query failed: " + (e?.message ?? String(e)));
      return fail(res, 500, "query failed", extra);
    }
  }

  return server;
}

function parsePort(argv) {
  const i = argv.indexOf("--port");
  if (i === -1) return DEFAULT_PORT;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    console.error("--port needs an integer from 0 to 65535");
    process.exit(1);
  }
  return n;
}

// Owns server.json (auto) or server-manual.json (manual): only deletes it when it still holds our pid.
// Holds the write token: owner-only mode, written to a temp file and renamed into place.
function writeServerInfo(path, port, { auto, token }) {
  try {
    mkdirSync(dashboardDir(), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString(), auto, token, version: VERSION }), { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600); // the umask may have widened mode on create
    } catch {}
    renameSync(tmp, path);
  } catch {}
}

// True when our own dashboard answers /api/health on the port.
async function isOurDashboard(port) {
  if (await probeDashboard(port)) return true;
  await new Promise((r) => setTimeout(r, 300));
  return probeDashboard(port);
}

function probeDashboard(port) {
  return new Promise((resolve) => {
    try {
      const req = httpGet({ host: "127.0.0.1", port, path: "/api/health", timeout: 1000 }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body)?.app === "agents-crew-dashboard");
          } catch {
            resolve(false);
          }
        });
        res.on("error", () => resolve(false));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

function removeServerInfo(path = serverInfoPath()) {
  try {
    const info = JSON.parse(readFileSync(path, "utf8"));
    if (info?.pid === process.pid) unlinkSync(path);
  } catch {}
}

async function main() {
  // lifecycle.mjs starts the server inside the log folder: that is not a chat's folder.
  if (relative(realPath(join(wantedLogDir(), "dashboard")), realPath(process.cwd())) === "") noChatFolder();
  const argv = process.argv.slice(2);
  const auto = argv.includes("--auto");
  const port = parsePort(argv);
  let db = null;
  const openOrExit = async () => {
    try {
      db = await openDb();
    } catch (e) {
      console.error(e?.message ?? String(e));
      process.exit(1);
    }
  };
  // Manual mode opens the db first. Auto mode opens it after a successful listen, or before it
  // replaces an older server.
  if (!auto) await openOrExit();
  let shutdown = () => {};
  const server = createDashboardServer({ db, onShutdown: () => shutdown() });
  server.on("error", (e) => {
    // Auto mode: another chat's server (or another program) holds the port. Stay quiet.
    if (auto && e.code === "EADDRINUSE") {
      isOurDashboard(port).then((ours) => {
        let holderIsAuto = false;
        try {
          holderIsAuto = Number.isInteger(JSON.parse(readFileSync(serverInfoPath(), "utf8"))?.pid);
        } catch {}
        // Foreign holder: busy. Our dashboard without server.json (manual): ours.
        if (!ours || !holderIsAuto) {
          try {
            mkdirSync(dashboardDir(), { recursive: true });
            const marker = { port, at: new Date().toISOString() };
            if (ours) marker.ours = true;
            writeFileSync(portBusyPath(), JSON.stringify(marker));
          } catch {}
        }
        process.exit(0);
      });
      return;
    }
    if (e.code === "EADDRINUSE") console.error(`Port ${port} is already in use. Try: --port <other>`);
    else console.error(`Server error: ${e.message}`);
    process.exit(1);
  });
  let closing = false;
  shutdown = () => {
    if (closing) return;
    closing = true;
    server.close(() => {
      try {
        db.close();
      } catch {}
      process.exit(0);
    });
    server.closeAllConnections?.();
  };
  if (auto) {
    try {
      await replaceOutdated(port, async () => {
        db = await openDb();
        server.setDb(db);
      });
    } catch (e) {
      console.error(e?.message ?? String(e));
      process.exit(1);
    }
  }
  server.listen(port, "127.0.0.1", () => {
    // Manual mode keeps its own file: hooks read server.json as "an auto server is running".
    const infoPath = auto ? serverInfoPath() : manualServerInfoPath();
    writeServerInfo(infoPath, server.address().port, { auto, token: server.token });
    process.on("exit", () => removeServerInfo(infoPath));
    setInterval(() => {
      // Heartbeat: hooks treat a server.json older than 45s as dead.
      try {
        const now = new Date();
        utimesSync(infoPath, now, now);
      } catch {}
      // Auto mode: stop when no chat holds a live lease.
      if (auto && liveLeaseCount({ prune: true }) === 0) shutdown();
    }, WATCHDOG_MS);
    if (auto) {
      if (!db) openOrExit().then(() => server.setDb(db));
      try {
        unlinkSync(portBusyPath());
      } catch {}
    } else {
      console.log(`Agents Crew dashboard: http://127.0.0.1:${server.address().port}/  (Ctrl+C to stop)`);
    }
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
