// SQLite index of the Agents Crew JSONL log. No dependencies (node:sqlite, Node 22.13+).
// Hooks only append JSONL; this module is the single writer of the DB.

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { logDir, logPath } from "../hooks/lib.mjs";

const SCHEMA_VERSION = 1;
const HEAD_BYTES = 256;

const MIGRATIONS = [
  // v1
  `
  CREATE TABLE session (id TEXT PRIMARY KEY, repo TEXT, started TEXT, ended TEXT);
  CREATE TABLE dispatch (
    id TEXT PRIMARY KEY, session_id TEXT, repo TEXT, role TEXT, model TEXT, effort TEXT,
    resolved_model TEXT, status TEXT, reason TEXT, task TEXT, ts TEXT,
    duration_ms INTEGER, tokens INTEGER, outcome TEXT, retry_of TEXT
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE agent_map (agent_id TEXT PRIMARY KEY, dispatch_id TEXT);
  CREATE INDEX dispatch_session ON dispatch(session_id);
  CREATE INDEX dispatch_role ON dispatch(role);
  CREATE INDEX dispatch_ts ON dispatch(ts);
  `,
];

// Normalises a user-supplied time to UTC ISO (...Z). Empty -> undefined; bad -> RangeError("invalid since").
export function normalizeSince(value) {
  if (value == null || value === "") return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new RangeError("invalid since");
  return d.toISOString();
}

// A "running" row older than this is reported as "stale" (never rewritten in storage).
const STALE_MS = 6 * 3600_000;
const staleCut = () => new Date(Date.now() - STALE_MS).toISOString();
const effStatus = () => `CASE WHEN status='running' AND ts < '${staleCut()}' THEN 'stale' ELSE status END`;

export async function openDb(file = join(logDir(), "crew.db")) {
  let DatabaseSync;
  // Drop only the node:sqlite ExperimentalWarning; every other warning passes through.
  const original = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
    const text = typeof warning === "string" ? warning : (warning?.message ?? "");
    if (type === "ExperimentalWarning" && /sqlite/i.test(text)) return;
    return original.call(process, warning, ...rest);
  };
  try {
    try {
      ({ DatabaseSync } = await import("node:sqlite"));
    } catch {
      const err = new Error("crew db needs Node 22.13+ (node:sqlite)");
      err.code = "NO_SQLITE";
      throw err;
    }
    // Private dir/file on POSIX; win32 ACLs ignore modes.
    if (process.platform === "win32") mkdirSync(dirname(file), { recursive: true });
    else mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    if (process.platform !== "win32") {
      try {
        chmodSync(file, 0o600);
      } catch {
        // Best effort.
      }
    }
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;");
    const current = Number(db.prepare("PRAGMA user_version").get().user_version);
    for (let v = current; v < SCHEMA_VERSION; v++) {
      db.exec("BEGIN");
      try {
        db.exec(MIGRATIONS[v]);
        db.exec(`PRAGMA user_version=${v + 1}`);
        db.exec("COMMIT");
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Keep the original error.
        }
        throw e;
      }
    }
    return db;
  } finally {
    process.emitWarning = original;
  }
}

// ---- ingest ----

function headHash(file, len) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, 0);
    return createHash("sha1").update(buf.subarray(0, n)).digest("hex");
  } finally {
    closeSync(fd);
  }
}

function readFrom(file, offset, size) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - offset);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, offset + got);
      if (!n) break;
      got += n;
    }
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

const getMeta = (db, key) => db.prepare("SELECT value FROM meta WHERE key=?").get(key)?.value;
const setMeta = (db, key, value) =>
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, String(value));

const num = (v) => (Number.isFinite(Number(v)) && v != null && v !== "" ? Math.round(Number(v)) : null);
const txt = (v) => (v == null ? null : String(v));

function apply(db, st, e, counts) {
  const ts = txt(e.ts);
  const sid = txt(e.session_id);
  if (sid) {
    st.session.run(sid, txt(e.cwd), ts, ts);
  }
  switch (e.event) {
    case "dispatch":
    case "blocked": {
      const id = txt(e.tool_use_id) ?? `${e.event}:${sid}:${ts}`;
      const existed = st.exists.get(id);
      st.upsert.run(
        id, sid, txt(e.cwd), txt(e.role), txt(e.model), txt(e.effort), null,
        e.event === "blocked" ? "blocked" : "running", txt(e.reason), txt(e.task), ts,
      );
      existed ? counts.updated++ : counts.added++;
      break;
    }
    case "launched": {
      const id = txt(e.tool_use_id);
      if (e.agent_id && id) st.map.run(String(e.agent_id), id);
      if (id && st.exists.get(id) && e.resolved_model) {
        st.launch.run(txt(e.resolved_model), id);
        counts.updated++;
      }
      break;
    }
    case "done": {
      let id = txt(e.tool_use_id);
      if (!id && e.agent_id) id = st.lookup.get(String(e.agent_id))?.dispatch_id ?? null;
      if (!id) break;
      const existed = st.exists.get(id);
      if (!existed) {
        st.upsert.run(id, sid, txt(e.cwd), txt(e.role), null, null, null, "running", null, null, ts);
      }
      st.done.run(txt(e.resolved_model), num(e.duration_ms), num(e.tokens), id);
      existed ? counts.updated++ : counts.added++;
      break;
    }
    default:
      break; // unknown kinds (e.g. "leak") are ignored
  }
}

function ingestBytes(db, st, buf, counts) {
  const end = buf.lastIndexOf(0x0a);
  if (end === -1) return 0;
  const lines = buf.subarray(0, end).toString("utf8").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e && typeof e === "object") apply(db, st, e, counts);
  }
  return end + 1;
}

function statements(db) {
  return {
    session: db.prepare(
      `INSERT INTO session(id,repo,started,ended) VALUES(?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         repo=COALESCE(session.repo,excluded.repo),
         started=MIN(COALESCE(session.started,excluded.started),COALESCE(excluded.started,session.started)),
         ended=MAX(COALESCE(session.ended,excluded.ended),COALESCE(excluded.ended,session.ended))`,
    ),
    exists: db.prepare("SELECT 1 AS x FROM dispatch WHERE id=?"),
    upsert: db.prepare(
      `INSERT INTO dispatch(id,session_id,repo,role,model,effort,resolved_model,status,reason,task,ts)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET
         session_id=COALESCE(excluded.session_id,dispatch.session_id),
         repo=COALESCE(excluded.repo,dispatch.repo),
         role=COALESCE(excluded.role,dispatch.role),
         model=COALESCE(excluded.model,dispatch.model),
         effort=COALESCE(excluded.effort,dispatch.effort),
         status=CASE WHEN dispatch.status='done' THEN 'done' ELSE excluded.status END,
         reason=COALESCE(excluded.reason,dispatch.reason),
         task=COALESCE(excluded.task,dispatch.task),
         ts=COALESCE(excluded.ts,dispatch.ts)`,
    ),
    map: db.prepare("INSERT INTO agent_map(agent_id,dispatch_id) VALUES(?,?) ON CONFLICT(agent_id) DO UPDATE SET dispatch_id=excluded.dispatch_id"),
    lookup: db.prepare("SELECT dispatch_id FROM agent_map WHERE agent_id=?"),
    launch: db.prepare("UPDATE dispatch SET resolved_model=COALESCE(?,resolved_model) WHERE id=?"),
    done: db.prepare(
      `UPDATE dispatch SET status='done', resolved_model=COALESCE(?,resolved_model),
         duration_ms=COALESCE(?,duration_ms), tokens=COALESCE(?,tokens) WHERE id=?`,
    ),
  };
}

// Rotation caveat: the log keeps only one old file (log.1.jsonl). If it rotates twice between
// two ingests, the first rotated file is gone and its unread events are lost.
export function ingest(db, file = logPath()) {
  const counts = { added: 0, updated: 0 };
  // Cheap pre-check without the write lock: nothing new and same file -> no meta writes, no commit.
  {
    const off = Number(getMeta(db, "log_offset") ?? 0);
    const len = Number(getMeta(db, "log_head_len") ?? 0);
    const hash = getMeta(db, "log_head_hash") ?? "";
    const ex = existsSync(file);
    const sz = ex ? statSync(file).size : 0;
    if (!ex && off === 0) return counts;
    if (ex && off > 0 && sz === off && len > 0 && headHash(file, len) === hash) return counts;
  }
  const st = statements(db);
  // IMMEDIATE: take the write lock first so the offset is read and advanced atomically.
  db.exec("BEGIN IMMEDIATE");
  try {
    let offset = Number(getMeta(db, "log_offset") ?? 0);
    const storedLen = Number(getMeta(db, "log_head_len") ?? 0);
    const storedHash = getMeta(db, "log_head_hash") ?? "";
    const exists = existsSync(file);
    const size = exists ? statSync(file).size : 0;
    const same = () =>
      offset > 0 && exists && size >= offset && storedLen > 0 && headHash(file, storedLen) === storedHash;

    if (offset > 0 && !same()) {
      // Rotated (or replaced): finish the old file if it was renamed to log.1.jsonl.
      const rotated = join(dirname(file), "log.1.jsonl");
      if (existsSync(rotated)) {
        const rsize = statSync(rotated).size;
        if (rsize >= offset && storedLen > 0 && headHash(rotated, storedLen) === storedHash) {
          ingestBytes(db, st, readFrom(rotated, offset, rsize), counts);
        }
      }
      offset = 0;
    }

    if (exists && size > offset) {
      const used = ingestBytes(db, st, readFrom(file, offset, size), counts);
      offset += used;
    }
    if (exists && offset > 0) {
      const len = Math.min(HEAD_BYTES, offset);
      setMeta(db, "log_head_len", len);
      setMeta(db, "log_head_hash", headHash(file, len));
    }
    setMeta(db, "log_offset", offset);
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Keep the original error.
    }
    throw e;
  }
  return counts;
}

// ---- queries ----

function where(opts, tsCol, repoCol, extra = []) {
  const cond = [];
  const params = [];
  const since = normalizeSince(opts.since);
  if (since) {
    cond.push(`${tsCol} >= ?`);
    params.push(since);
  }
  if (opts.repo) {
    cond.push(`${repoCol} = ?`);
    params.push(String(opts.repo));
  }
  for (const [col, val] of extra) {
    if (val) {
      cond.push(`${col} = ?`);
      params.push(String(val));
    }
  }
  return { sql: cond.length ? `WHERE ${cond.join(" AND ")}` : "", params };
}

const plain = (rows) => rows.map((r) => ({ ...r }));
const limitOf = (opts, dflt) => (Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : dflt);

export function summary(db, opts = {}) {
  const w = where(opts, "ts", "repo");
  const row = db
    .prepare(
      `SELECT COUNT(*) AS dispatches,
         COALESCE(SUM(status='done'),0) AS done,
         COALESCE(SUM(status='blocked'),0) AS blocked,
         COALESCE(SUM(status='running' AND (ts IS NULL OR ts >= '${staleCut()}')),0) AS running,
         COALESCE(SUM(status='running' AND ts < '${staleCut()}'),0) AS stale,
         COALESCE(SUM(tokens),0) AS tokens,
         COALESCE(SUM(duration_ms),0) AS duration_ms,
         COUNT(DISTINCT session_id) AS sessions
       FROM dispatch ${w.sql}`,
    )
    .get(...w.params);
  const { sessions, dispatches, done, blocked, running, stale, tokens, duration_ms } = row;
  return { sessions, dispatches, done, blocked, running, stale, tokens, duration_ms };
}

export function byRole(db, opts = {}) {
  const w = where(opts, "ts", "repo");
  return plain(
    db
      .prepare(
        `SELECT role, SUM(status<>'blocked') AS runs, COUNT(*) AS total,
           SUM(status='done') AS done, SUM(status='blocked') AS blocked,
           COALESCE(SUM(tokens),0) AS tokens, CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_ms
         FROM dispatch ${w.sql} GROUP BY role ORDER BY runs DESC, role LIMIT ?`,
      )
      .all(...w.params, limitOf(opts, 1000)),
  );
}

export function byModel(db, opts = {}) {
  const w = where(opts, "ts", "repo");
  const sql = w.sql ? `${w.sql} AND status<>'blocked'` : "WHERE status<>'blocked'";
  // Grouped by the requested model alias; "resolved" lists the real models behind it.
  const rows = db
    .prepare(
      `SELECT COALESCE(model, resolved_model, 'inherit') AS model, COUNT(*) AS runs,
         COALESCE(SUM(tokens),0) AS tokens, CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_ms,
         group_concat(DISTINCT resolved_model) AS resolved
       FROM dispatch ${sql} GROUP BY 1 ORDER BY runs DESC, model LIMIT ?`,
    )
    .all(...w.params, limitOf(opts, 1000));
  return rows.map((r) => ({ ...r, resolved: r.resolved ? String(r.resolved).split(",") : [] }));
}

export function sessions(db, opts = {}) {
  // Same since/repo filter as every other query, applied to the session's dispatches, so the
  // list agrees with summary().sessions. Only sessions with a matching dispatch are listed.
  const w = where(opts, "d.ts", "d.repo");
  return plain(
    db
      .prepare(
        `SELECT s.id, s.repo, s.started, s.ended, a.dispatches, a.tokens, a.last_ts
         FROM session s
         JOIN (SELECT d.session_id AS sid, COUNT(*) AS dispatches, COALESCE(SUM(d.tokens),0) AS tokens, MAX(d.ts) AS last_ts
               FROM dispatch d ${w.sql} GROUP BY d.session_id) a ON a.sid = s.id
         WHERE EXISTS (SELECT 1 FROM dispatch d WHERE d.session_id = s.id${w.sql ? " AND " + w.sql.slice(6) : ""})
         ORDER BY a.last_ts DESC LIMIT ?`,
      )
      .all(...w.params, ...w.params, limitOf(opts, 50)),
  );
}

export function dispatches(db, opts = {}) {
  const w = where(opts, "ts", "repo", [
    ["session_id", opts.session],
    ["role", opts.role],
  ]);
  return plain(
    db
      .prepare(
        `SELECT id, session_id, repo, role, model, effort, resolved_model, ${effStatus()} AS status,
           reason, task, ts, duration_ms, tokens, outcome, retry_of
         FROM dispatch ${w.sql} ORDER BY ts DESC LIMIT ?`,
      )
      .all(...w.params, limitOf(opts, 200)),
  );
}

export function repos(db, opts = {}) {
  const w = where(opts, "ts", "repo");
  return plain(
    db
      .prepare(
        `SELECT repo, COUNT(DISTINCT session_id) AS sessions, COUNT(*) AS dispatches
         FROM dispatch ${w.sql} GROUP BY repo ORDER BY dispatches DESC LIMIT ?`,
      )
      .all(...w.params, limitOf(opts, 1000)),
  );
}

const localDay = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function daily(db, opts = {}) {
  // Days are LOCAL (date(ts,'localtime')). The window runs from opts.since (default: 30 days
  // back) to now, and never reaches back more than 366 days.
  const w = where(opts, "ts", "repo");
  const now = new Date();
  const since = normalizeSince(opts.since);
  const cap = new Date(now);
  cap.setDate(cap.getDate() - 366);
  let from = new Date(now);
  if (since) from = new Date(since);
  else from.setDate(from.getDate() - 30);
  if (from < cap) from = cap;
  w.sql = `${w.sql ? w.sql + " AND" : "WHERE"} date(ts,'localtime') >= ?`;
  w.params.push(localDay(from));
  return plain(
    db
      .prepare(
        `SELECT date(ts,'localtime') AS day, COUNT(*) AS dispatches, COALESCE(SUM(tokens),0) AS tokens
         FROM dispatch ${w.sql} GROUP BY day ORDER BY day`,
      )
      .all(...w.params),
  );
}
