// SQLite index of the Agents Crew JSONL log. No dependencies (node:sqlite, Node 22.13+).
// Hooks only append JSONL; this module is the single writer of the DB.

import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { logDir, logPath } from "../hooks/lib.mjs";
import { baselineUsd, costUsd } from "./pricing.mjs";
import { MOVED_KINDS, derivedTopics, extractKeywords } from "./notes.mjs";
import { adoptPending } from "./memories.mjs";

const SCHEMA_VERSION = 10;
const MOVE_VERSION = 6; // the step that moves rows out of `note`; only DBs below it need the backup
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
  // v2: token breakdown (null on older rows, so their cost is unknown) and escalation flag;
  // then the retry links for the existing rows. Idempotent: a column that exists is skipped.
  (db) => {
    const have = new Set(db.prepare("PRAGMA table_info(dispatch)").all().map((c) => c.name));
    for (const col of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens"]) {
      if (!have.has(col)) db.exec(`ALTER TABLE dispatch ADD COLUMN ${col} INTEGER`);
    }
    if (!have.has("escalated")) db.exec("ALTER TABLE dispatch ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0");
    for (const { session_id } of db.prepare("SELECT DISTINCT session_id FROM dispatch WHERE session_id IS NOT NULL").all()) {
      linkRetries(db, session_id);
    }
  },
  // v3: when the subagent really started (SubagentStart). Null on older rows. Idempotent.
  (db) => {
    const have = new Set(db.prepare("PRAGMA table_info(dispatch)").all().map((c) => c.name));
    if (!have.has("started_at")) db.exec("ALTER TABLE dispatch ADD COLUMN started_at TEXT");
  },
  // v4: context notes (see lib/notes.mjs). Idempotent.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS note (
        id INTEGER PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('repo','global')),
        repo TEXT,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('lead','user')),
        created TEXT, updated TEXT, last_used TEXT,
        hits INTEGER DEFAULT 0,
        expires TEXT
      );
      CREATE INDEX IF NOT EXISTS note_scope_repo ON note(scope, repo);
    `);
  },
  // v5: note keywords (comma list), importance 1-5 and a free-form category. Existing rows get
  // keywords extracted from their text and category 'general'. Idempotent.
  (db) => {
    const have = new Set(db.prepare("PRAGMA table_info(note)").all().map((c) => c.name));
    if (!have.has("keywords")) db.exec("ALTER TABLE note ADD COLUMN keywords TEXT");
    if (!have.has("importance")) db.exec("ALTER TABLE note ADD COLUMN importance INTEGER NOT NULL DEFAULT 3");
    if (!have.has("category")) db.exec("ALTER TABLE note ADD COLUMN category TEXT NOT NULL DEFAULT 'general'");
    const upd = db.prepare("UPDATE note SET keywords=? WHERE id=?");
    for (const r of db.prepare("SELECT id, text FROM note WHERE keywords IS NULL OR keywords=''").all()) upd.run(extractKeywords(r.text).join(","), r.id);
  },
  // v6: todos and memories get their own tables (lib/todos.mjs, lib/memories.mjs); the moved note
  // kinds leave `note`. AUTOINCREMENT: a removed T or M id is never reused. Idempotent.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS todo (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK(scope IN ('repo','global')),
        repo TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','doing','blocked','done')),
        priority INTEGER NOT NULL DEFAULT 3,
        due TEXT,
        keywords TEXT,
        category TEXT NOT NULL DEFAULT 'general',
        source TEXT NOT NULL CHECK(source IN ('lead','user')),
        created TEXT, updated TEXT, done_at TEXT
      );
      CREATE INDEX IF NOT EXISTS todo_scope_repo ON todo(scope, repo);
      CREATE TABLE IF NOT EXISTS memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK(scope IN ('repo','global')),
        repo TEXT,
        kind TEXT NOT NULL,
        rule TEXT NOT NULL,
        why TEXT NOT NULL,
        triggers TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 3,
        keywords TEXT,
        category TEXT NOT NULL DEFAULT 'general',
        source TEXT NOT NULL CHECK(source IN ('lead','user')),
        created TEXT, updated TEXT, last_used TEXT,
        hits INTEGER DEFAULT 0,
        expires TEXT,
        superseded_by INTEGER
      );
      CREATE INDEX IF NOT EXISTS memory_scope_repo ON memory(scope, repo);
    `);
    moveNoteKinds(db);
  },
  // v7: memories saved by the lead wait for the user's approval (pending=1); existing rows stay
  // approved. Idempotent.
  (db) => {
    const have = new Set(db.prepare("PRAGMA table_info(memory)").all().map((c) => c.name));
    if (!have.has("pending")) db.exec("ALTER TABLE memory ADD COLUMN pending INTEGER NOT NULL DEFAULT 0");
  },
  // v8: the mandatory rules of the user (see lib/rules.mjs). Additive and idempotent.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rule (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL CHECK(scope IN ('repo','global')),
        repo TEXT,
        text TEXT NOT NULL,
        why TEXT,
        audience TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','active','off')),
        created TEXT, updated TEXT
      );
    `);
  },
  // v9: the dreamer's ideas and the opinions on them (see lib/ideas.mjs). Additive and idempotent.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS idea_round (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT,
        topic TEXT NOT NULL,
        wish TEXT,
        created TEXT
      );
      CREATE TABLE IF NOT EXISTS idea (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        round_id INTEGER NOT NULL REFERENCES idea_round(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        level TEXT NOT NULL CHECK(level IN ('awake','dream','delirium')),
        scene TEXT NOT NULL,
        breaks TEXT NOT NULL,
        seed TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','liked','building','done','discarded')),
        updated TEXT
      );
      CREATE INDEX IF NOT EXISTS idea_round_id ON idea(round_id);
      CREATE TABLE IF NOT EXISTS opinion (
        idea_id INTEGER NOT NULL REFERENCES idea(id) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK(verdict IN ('for','doubts','against')),
        reason TEXT NOT NULL,
        created TEXT,
        PRIMARY KEY(idea_id, agent)
      );
    `);
  },
  // v10: the findings of crew-hacker (see lib/findings.mjs). Additive and idempotent.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS finding (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        title TEXT NOT NULL,
        severity TEXT NOT NULL CHECK(severity IN ('critical','high','medium','low')),
        reproduced INTEGER NOT NULL DEFAULT 0 CHECK(reproduced IN (0,1)),
        category TEXT,
        path TEXT NOT NULL,
        line INTEGER,
        scenario TEXT NOT NULL,
        reproduction TEXT,
        fix TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','fixed','verified','accepted','false_positive')),
        reason TEXT,
        found_by TEXT NOT NULL,
        reopened INTEGER NOT NULL DEFAULT 0,
        created TEXT, updated TEXT, last_seen TEXT
      );
    `);
  },
];

const MOVED_SQL = `kind IN (${MOVED_KINDS.map(() => "?").join(",")})`;

// Moves todo/preference/complaint/convention/gotcha notes to their tables. A source row is deleted only
// after its insert; odd legacy values are coerced, never dropped. The caller holds the transaction.
// merge (the sweep): a row whose text equals an unfinished todo or an active memory of the same
// scope+repo only raises that row's priority/importance (and fills a missing due date), and a memory the
// lead wrote with an older plugin is stored pending. A note of the user's equal to a pending memory
// approves it (see adoptPending). The first move (merge off) stays approved.
function moveNoteKinds(db, { merge = false } = {}) {
  const rows = db.prepare(`SELECT * FROM note WHERE ${MOVED_SQL} ORDER BY id`).all(...MOVED_KINDS);
  if (!rows.length) return;
  const todo = db.prepare(
    "INSERT INTO todo(scope,repo,text,status,priority,due,keywords,category,source,created,updated) VALUES(?,?,?,'open',?,?,?,?,?,?,?)",
  );
  const memory = db.prepare(
    "INSERT INTO memory(scope,repo,kind,rule,why,triggers,importance,keywords,category,source,created,updated,last_used,hits,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  const wait = merge ? db.prepare("UPDATE memory SET pending=1 WHERE id=?") : null; // the column is v7
  const del = db.prepare("DELETE FROM note WHERE id=?");
  const sameTodo = db.prepare("SELECT id FROM todo WHERE scope=? AND repo IS ? AND text=? AND status<>'done' ORDER BY id LIMIT 1");
  const sameMemory = db.prepare(`SELECT id, expires${merge ? ", pending" : ""} FROM memory WHERE scope=? AND repo IS ? AND rule=? AND superseded_by IS NULL ORDER BY id`);
  const raiseTodo = db.prepare("UPDATE todo SET priority=MAX(priority,?), due=COALESCE(due,?) WHERE id=?");
  const raiseMemory = db.prepare("UPDATE memory SET importance=MAX(importance,?) WHERE id=?");
  const now = Date.now();
  for (const r of rows) {
    const text = String(r.text);
    const n = r.importance == null || r.importance === "" ? 3 : Math.round(Number(r.importance));
    const importance = Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 3;
    const listed = String(r.keywords ?? "").split(",").map((k) => k.trim()).filter(Boolean);
    const words = listed.length ? listed : extractKeywords(text);
    const category = r.category || "general";
    const twin = !merge
      ? undefined
      : r.kind === "todo"
        ? sameTodo.get(r.scope, r.repo, text)
        : sameMemory.all(r.scope, r.repo, text).find((m) => !(Date.parse(m.expires ?? "") < now));
    if (twin) {
      if (r.kind === "todo") raiseTodo.run(importance, r.expires || null, twin.id);
      else raiseMemory.run(importance, twin.id);
      if (r.kind !== "todo" && r.source !== "lead" && twin.pending) adoptPending(db, Number(twin.id));
    } else if (r.kind === "todo") {
      todo.run(r.scope, r.repo, text, importance, r.expires || null, words.join(","), category, r.source, r.created, r.updated);
    } else {
      const triggers = derivedTopics(words).map((value) => ({ type: "topic", value }));
      // With no usable keyword the memory would never be injected: `always` is the fallback.
      if (r.kind === "preference" || r.kind === "complaint" || !triggers.length) triggers.unshift({ type: "always" });
      const added = memory.run(
        r.scope, r.repo, r.kind, text, `Migrated from note #${r.id}`, JSON.stringify(triggers), importance, words.join(","), category,
        r.source, r.created, r.updated, r.last_used, r.hits ?? 0, r.expires,
      );
      if (r.source === "lead") wait?.run(added.lastInsertRowid);
    }
    del.run(r.id);
  }
}

// An installed v5 plugin keeps writing the moved kinds into `note` after v6: move them on open.
// Fail-soft: on a busy DB or any error nothing changes, the DB opens and the next open tries again.
function sweepMovedKinds(db, wait) {
  try {
    if (!db.prepare(`SELECT 1 FROM note WHERE ${MOVED_SQL} LIMIT 1`).get(...MOVED_KINDS)) return;
    db.exec("PRAGMA busy_timeout=300");
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        moveNoteKinds(db, { merge: true }); // reads the rows again, now under the write lock
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    } finally {
      db.exec(`PRAGMA busy_timeout=${wait}`);
    }
  } catch {
    // Retried on the next open.
  }
}

const BACKUP_FRESH_MS = 60_000;

// A pre-v6 backup of `file` made in the last minute: a concurrent opener's.
function freshBackup(file) {
  const prefix = `${basename(file)}.v5.`;
  try {
    return readdirSync(dirname(file)).some(
      (n) => n.startsWith(prefix) && n.endsWith("bak") && Date.now() - statSync(join(dirname(file), n)).mtimeMs < BACKUP_FRESH_MS,
    );
  } catch {
    return false;
  }
}

// Before v6 moves rows out of `note`: one consistent copy next to the DB (<db>.v5.bak). Runs outside any
// transaction. An older backup (the user restored it and kept working) is kept and the new copy goes to
// <db>.v5.<timestamp>.bak; one made in the last minute is a concurrent opener's, so nothing is added.
// Safe with concurrent openers: the copy goes to a per-process temp name and is published only while the
// DB is still v5 and no fresh backup exists; publishing never overwrites a file. Throws when the backup
// cannot be made: then nothing is migrated.
function backupBeforeV6(db, file) {
  if (freshBackup(file)) return;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='note'").get()) return;
  if (!db.prepare(`SELECT 1 FROM note WHERE ${MOVED_SQL} LIMIT 1`).get(...MOVED_KINDS)) return;
  const first = `${file}.v5.bak`;
  const stamp = new Date().toISOString().replace(/\D/g, "");
  const dest = existsSync(first) ? `${file}.v5.${stamp}-${process.pid}.bak` : first;
  const tmp = `${first}.${process.pid}.tmp`;
  try {
    rmSync(tmp, { force: true });
    backupDb(db, tmp);
    if (process.platform !== "win32") {
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // Best effort.
      }
    }
    // Migrated meanwhile: whoever did it made a backup first, and this copy may not be v5.
    if (Number(db.prepare("PRAGMA user_version").get().user_version) >= MOVE_VERSION || freshBackup(file)) return;
    try {
      linkSync(tmp, dest); // fails, instead of overwriting, when dest exists
    } catch (e) {
      if (e.code !== "EEXIST" && !existsSync(dest)) renameSync(tmp, dest); // no hard links here
    }
  } catch (e) {
    if (!freshBackup(file)) throw new Error(`crew db: backup before migration failed, not migrated: ${e.message}`);
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // A leftover temp file is harmless.
    }
  }
}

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
// A "running" row is "not_started" when the subagent never started: no started_at, no launch, no
// done, older than NOT_STARTED_MS, and tracking was active then (some "started" event is at or
// after the dispatch). Rows from before tracking keep running/stale. Order: done > not_started > stale > running.
const NOT_STARTED_MS = 2 * 60_000;
const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const lastStartedTs = (db) => {
  const v = db.prepare("SELECT value FROM meta WHERE key='last_started_ts'").get()?.value;
  return v && ISO_Z.test(v) ? v : null;
};
const notStartedRow = (r, lastStarted, cut) =>
  r.status === "running" && !r.started_at && !r.resolved_model && !r.mapped &&
  r.ts != null && r.ts < cut && lastStarted != null && r.ts <= lastStarted;
const effStatus = (db) => {
  const ls = lastStartedTs(db);
  const ns = ls
    ? `WHEN status='running' AND started_at IS NULL AND resolved_model IS NULL
            AND id NOT IN (SELECT dispatch_id FROM agent_map)
            AND ts < '${new Date(Date.now() - NOT_STARTED_MS).toISOString()}' AND ts <= '${ls}' THEN 'not_started'`
    : "";
  return `CASE WHEN status='done' THEN 'done' ${ns} WHEN status='running' AND ts < '${staleCut()}' THEN 'stale' ELSE status END`;
};

// Hooks have a few seconds in all: they wait this long for a lock, not 5 s.
export const HOOK_BUSY_MS = 1000;

// opts.busyTimeout: ms to wait for a lock (default 5000). opts.pricing: price overrides (loadConfig(cwd).pricing) used by the query functions that
// take this db. A query's own opts.pricing wins.
export async function openDb(file = join(logDir(), "crew.db"), opts = {}) {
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
    // Busy timeout first (the constructor `timeout` option needs 22.15+, so use the pragma), so
    // every later statement waits for a concurrent opener instead of failing at once.
    const wait = Number(opts.busyTimeout ?? 5000);
    db.exec(`PRAGMA busy_timeout=${wait}`);
    // WAL is persistent once any process set it; retry on SQLITE_BUSY, then carry on.
    for (let i = 0; i < 10; i++) {
      try {
        db.exec("PRAGMA journal_mode=WAL");
        break;
      } catch (e) {
        if (i === (wait < 5000 ? 1 : 9) || !/locked|busy/i.test(String(e?.message))) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 + Math.floor(Math.random() * 150));
      }
    }
    db.exec("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;");
    const userVersion = () => Number(db.prepare("PRAGMA user_version").get().user_version);
    if (userVersion() < SCHEMA_VERSION) {
      try {
        if (userVersion() < MOVE_VERSION) backupBeforeV6(db, file);
      } catch (e) {
        db.close();
        throw e;
      }
      // IMMEDIATE takes the write lock (waits via busy_timeout); re-check inside so only one process migrates.
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (e) {
        db.close();
        throw e;
      }
      try {
        for (let v = userVersion(); v < SCHEMA_VERSION; v++) {
          if (typeof MIGRATIONS[v] === "function") MIGRATIONS[v](db);
          else db.exec(MIGRATIONS[v]);
          db.exec(`PRAGMA user_version=${v + 1}`);
        }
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
    if (userVersion() >= SCHEMA_VERSION) sweepMovedKinds(db, wait);
    db.crewPricing = opts?.pricing;
    return db;
  } finally {
    process.emitWarning = original;
  }
}

// ---- retry links ----

const RETRY_WINDOW_MS = 30 * 60_000;
// Dispatch events carry the model alias and effort, not the tier; the tier follows the model
// (fast=haiku, balanced=sonnet, deep=opus, frontier=fable), so a higher model rank is a higher tier.
const MODEL_RANK = { haiku: 0, sonnet: 1, opus: 2, fable: 3 };
const EFFORT_RANK = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 };
const modelRank = (r) => {
  const m = String(r.model ?? r.resolved_model ?? "").toLowerCase();
  const fam = Object.keys(MODEL_RANK).find((k) => m.includes(k));
  return fam === undefined ? null : MODEL_RANK[fam];
};
const effortRank = (r) => EFFORT_RANK[String(r.effort ?? "").toLowerCase()] ?? null;
const modelKey = (r) => String(r.model ?? r.resolved_model ?? "").toLowerCase() || null;

// Retry rule, the one place it lives. Sets dispatch.retry_of and dispatch.escalated for every
// dispatch of the session (recomputed from scratch, so it is idempotent).
// A dispatch B is retry_of the previous dispatch A when A has the same role, is the nearest
// earlier one in the session, has ended, and B started 0..30 minutes after A's end
// (A.ts + A.duration_ms, or A.ts when the duration is unknown), and either
//   - A ended failed (outcome 'failed'), blocked, not_started (see effStatus), or stale (running for over 6 hours), or
//   - B has a higher tier (model rank), a higher effort, or a different model than A.
// escalated = 1 when B's tier or effort is higher than A's.
// A still running (not stale) never has a retry. Parallel dispatches (B starts before A ends)
// are not retries.
export function linkRetries(db, sessionId) {
  if (!sessionId) return;
  const rows = db
    .prepare(
      `SELECT *, EXISTS(SELECT 1 FROM agent_map m WHERE m.dispatch_id=dispatch.id) AS mapped
       FROM dispatch WHERE session_id=? ORDER BY ts, rowid`,
    )
    .all(sessionId);
  const cut = staleCut();
  const nsCut = new Date(Date.now() - NOT_STARTED_MS).toISOString();
  const lastStarted = lastStartedTs(db);
  const last = new Map(); // role -> previous row
  const set = db.prepare("UPDATE dispatch SET retry_of=?, escalated=? WHERE id=? AND (retry_of IS NOT ? OR escalated IS NOT ?)");
  for (const b of rows) {
    const a = b.role ? last.get(b.role) : null;
    if (b.role) last.set(b.role, b);
    let retry = null;
    let esc = 0;
    const bStart = Date.parse(b.ts ?? "");
    if (a && !Number.isNaN(bStart)) {
      const stale = a.status === "running" && a.ts < cut;
      const notStarted = notStartedRow(a, lastStarted, nsCut);
      const ended = a.status === "done" || a.status === "blocked" || stale || notStarted;
      const aStart = Date.parse(a.ts ?? "");
      const aEnd = aStart + (a.status === "done" ? a.duration_ms ?? 0 : 0);
      const gap = bStart - aEnd;
      if (ended && !Number.isNaN(aStart) && gap >= 0 && gap <= RETRY_WINDOW_MS) {
        const failed = a.outcome === "failed" || a.status === "blocked" || stale || notStarted;
        const ra = modelRank(a);
        const rb = modelRank(b);
        const ea = effortRank(a);
        const eb = effortRank(b);
        const tierUp = ra != null && rb != null && rb > ra;
        const effortUp = ea != null && eb != null && eb > ea;
        const modelDiff = modelKey(a) != null && modelKey(b) != null && modelKey(a) !== modelKey(b);
        if (failed || tierUp || effortUp || modelDiff) {
          retry = a.id;
          esc = tierUp || effortUp ? 1 : 0;
        }
      }
    }
    set.run(retry, esc, b.id, retry, esc);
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
      st.touched.add(sid);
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
    case "started": {
      // SubagentStart has no tool_use_id: pair by agent_id when a launch mapped it, else the oldest
      // unstarted dispatch of the same session and role.
      const t = Date.parse(ts ?? "");
      if (Number.isNaN(t)) break;
      const at = new Date(t).toISOString();
      const prev = getMeta(db, "last_started_ts");
      if (!prev || at > prev) setMeta(db, "last_started_ts", at);
      let id = e.agent_id ? st.lookup.get(String(e.agent_id))?.dispatch_id ?? null : null;
      if (!id && sid && e.role) id = st.pairStart.get(sid, String(e.role), at)?.id ?? null;
      if (id) {
        st.start.run(at, id);
        counts.updated++;
      }
      if (sid) st.touched.add(sid);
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
      const split = e.cache_write_5m_tokens != null || e.cache_write_1h_tokens != null;
      // Cache writes without a 5m/1h split count as 5m.
      const w5 = split ? num(e.cache_write_5m_tokens) ?? 0 : num(e.cache_write_tokens);
      const w1 = split ? num(e.cache_write_1h_tokens) ?? 0 : num(e.cache_write_tokens) == null ? null : 0;
      st.done.run(
        txt(e.resolved_model), num(e.duration_ms), num(e.tokens),
        num(e.input_tokens), num(e.output_tokens), num(e.cache_read_tokens), w5, w1, txt(e.outcome), id,
      );
      st.touched.add(sid ?? st.lookupSession.get(id)?.session_id);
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
         duration_ms=COALESCE(?,duration_ms), tokens=COALESCE(?,tokens),
         input_tokens=COALESCE(?,input_tokens), output_tokens=COALESCE(?,output_tokens),
         cache_read_tokens=COALESCE(?,cache_read_tokens), cache_write_5m_tokens=COALESCE(?,cache_write_5m_tokens),
         cache_write_1h_tokens=COALESCE(?,cache_write_1h_tokens), outcome=COALESCE(?,outcome) WHERE id=?`,
    ),
    start: db.prepare("UPDATE dispatch SET started_at=COALESCE(started_at,?) WHERE id=?"),
    pairStart: db.prepare(
      `SELECT id FROM dispatch WHERE session_id=? AND role=? AND status='running' AND started_at IS NULL
         AND resolved_model IS NULL AND id NOT IN (SELECT dispatch_id FROM agent_map) AND ts <= ?
       ORDER BY ts, rowid LIMIT 1`,
    ),
    lookupSession: db.prepare("SELECT session_id FROM dispatch WHERE id=?"),
    touched: new Set(),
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
    ingestLocked(db, st, file, counts);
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

// Body of ingest. The caller holds the write transaction and commits or rolls back.
function ingestLocked(db, st, file, counts) {
  {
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
    for (const sid of st.touched) if (sid) linkRetries(db, sid);
  }
}

// ---- queries ----

const marks = (list) => list.map(() => "?").join(",");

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
  // repos: any of these spellings. An empty list matches nothing (SQLite takes `IN ()`).
  if (opts.repos) {
    cond.push(`${repoCol} IN (${marks(opts.repos)})`);
    params.push(...opts.repos);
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

// ---- cost (computed in JS: SQLite has no price table) ----

const BREAKDOWN_COLS = "input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens";
const round6 = (n) => Math.round(n * 1e6) / 1e6;
const pricingOf = (db, opts) => opts?.pricing ?? db.crewPricing;

// Sum of the known costs of rows (null costs are skipped). null total when none is known.
function addCosts(rows, pricing) {
  let cost = 0;
  let opus = 0;
  let known = 0;
  for (const r of rows) {
    const c = costUsd(r, pricing);
    const o = baselineUsd(r, pricing);
    if (c == null || o == null) continue;
    cost += c;
    opus += o;
    known++;
  }
  return { cost, opus, known };
}

// Map group key -> summed known cost, for the dispatches matching the filter.
// keyOf(row) picks the group; rows without a breakdown are not read at all.
function costByGroup(db, opts, keyOf, extraSql = "", extraParams = []) {
  const w = where(opts, "ts", "repo");
  const sql = `${w.sql ? w.sql + " AND" : "WHERE"} input_tokens IS NOT NULL${extraSql}`;
  const rows = db
    .prepare(`SELECT role, model, resolved_model, session_id, ${BREAKDOWN_COLS} FROM dispatch ${sql}`)
    .all(...w.params, ...extraParams);
  const pricing = pricingOf(db, opts);
  const groups = new Map();
  for (const r of rows) {
    const c = costUsd(r, pricing);
    if (c == null) continue;
    const k = keyOf(r);
    groups.set(k, (groups.get(k) ?? 0) + c);
  }
  return groups;
}
const costOf = (groups, key) => (groups.has(key) ? round6(groups.get(key)) : null);
const limitOf = (opts, dflt) => (Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : dflt);

export function summary(db, opts = {}) {
  const w = where(opts, "ts", "repo");
  const row = db
    .prepare(
      `SELECT COUNT(*) AS dispatches,
         COALESCE(SUM(status='done'),0) AS done,
         COALESCE(SUM(status='blocked'),0) AS blocked,
         COALESCE(SUM(es='running'),0) AS running,
         COALESCE(SUM(es='stale'),0) AS stale,
         COALESCE(SUM(es='not_started'),0) AS not_started,
         COALESCE(SUM(tokens),0) AS tokens,
         COALESCE(SUM(duration_ms),0) AS duration_ms,
         COUNT(DISTINCT session_id) AS sessions,
         COALESCE(SUM(retry_of IS NOT NULL),0) AS retries,
         COALESCE(SUM(escalated=1),0) AS escalations
       FROM (SELECT *, ${effStatus(db)} AS es FROM dispatch) ${w.sql}`,
    )
    .get(...w.params);
  const { sessions, dispatches, done, blocked, running, stale, not_started, tokens, duration_ms, retries, escalations } = row;
  // Cost covers finished runs: those with a breakdown and a priced model are "known", the other
  // finished runs (older rows, unknown model) are "unknown". Running and blocked runs are neither.
  const priced = db
    .prepare(`SELECT model, resolved_model, ${BREAKDOWN_COLS} FROM dispatch ${w.sql ? w.sql + " AND" : "WHERE"} status='done' AND input_tokens IS NOT NULL`)
    .all(...w.params);
  const { cost, opus, known } = addCosts(priced, pricingOf(db, opts));
  return {
    sessions, dispatches, done, blocked, running, stale, not_started, tokens, duration_ms,
    cost_usd: round6(cost),
    cost_known_runs: known,
    cost_unknown_runs: done - known,
    opus_equiv_usd: round6(opus),
    savings_usd: round6(opus - cost),
    retries,
    escalations,
  };
}

export function byRole(db, opts = {}) {
  const w = where(opts, "ts", "repo");
  const costs = costByGroup(db, opts, (r) => r.role ?? null);
  return plain(
    db
      .prepare(
        `SELECT role, SUM(status<>'blocked') AS runs, COUNT(*) AS total,
           SUM(status='done') AS done, SUM(status='blocked') AS blocked,
           COALESCE(SUM(tokens),0) AS tokens, CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_ms
         FROM dispatch ${w.sql} GROUP BY role ORDER BY runs DESC, role LIMIT ?`,
      )
      .all(...w.params, limitOf(opts, 1000)),
  ).map((r) => ({ ...r, cost_usd: costOf(costs, r.role ?? null) }));
}

export function byModel(db, opts = {}) {
  const w = where(opts, "ts", "repo");
  const sql = w.sql ? `${w.sql} AND status<>'blocked'` : "WHERE status<>'blocked'";
  const costs = costByGroup(db, opts, (r) => r.model ?? r.resolved_model ?? "inherit", " AND status<>'blocked'");
  // Grouped by the requested model alias; "resolved" lists the real models behind it.
  const rows = db
    .prepare(
      `SELECT COALESCE(model, resolved_model, 'inherit') AS model, COUNT(*) AS runs,
         COALESCE(SUM(tokens),0) AS tokens, CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_ms,
         group_concat(DISTINCT resolved_model) AS resolved
       FROM dispatch ${sql} GROUP BY 1 ORDER BY runs DESC, model LIMIT ?`,
    )
    .all(...w.params, limitOf(opts, 1000));
  return rows.map((r) => ({ ...r, resolved: r.resolved ? String(r.resolved).split(",") : [], cost_usd: costOf(costs, r.model) }));
}

export function sessions(db, opts = {}) {
  // Same since/repo filter as every other query, applied to the session's dispatches, so the
  // list agrees with summary().sessions. Only sessions with a matching dispatch are listed.
  const w = where(opts, "d.ts", "d.repo");
  const costs = costByGroup(db, opts, (r) => r.session_id);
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
  ).map((r) => ({ ...r, cost_usd: costOf(costs, r.id) }));
}

// (id) -> the task of the session's earliest dispatch, or null.
export function firstTaskOf(db) {
  const q = db.prepare("SELECT task FROM dispatch WHERE session_id = ? ORDER BY ts ASC, rowid ASC LIMIT 1");
  return (id) => q.get(id)?.task ?? null;
}

// The crew work of every chat with a dispatch, whole chat. repo: where the chat started; last: its newest event.
export function crewChats(db) {
  return plain(
    db
      .prepare(
        `SELECT a.id, COALESCE(s.repo, a.repo) AS repo, COALESCE(s.started, a.first) AS started,
           MAX(COALESCE(s.ended,''), COALESCE(a.last,'')) AS last, a.runs, a.tokens, a.duration_ms
         FROM (SELECT session_id AS id, MIN(repo) AS repo, MIN(ts) AS first, MAX(ts) AS last, COUNT(*) AS runs,
                 COALESCE(SUM(tokens),0) AS tokens, COALESCE(SUM(duration_ms),0) AS duration_ms
               FROM dispatch WHERE session_id<>'' GROUP BY session_id) a
         LEFT JOIN session s ON s.id = a.id`,
      )
      .all(),
  );
}

// Map session id -> known cost, for these sessions. A session without a known cost is not in it.
export function costOfChats(db, ids, opts = {}) {
  const costs = costByGroup(db, { pricing: opts.pricing }, (r) => r.session_id, ` AND session_id IN (${marks(ids)})`, ids);
  return new Map([...costs].map(([id, usd]) => [id, round6(usd)]));
}

export function dispatches(db, opts = {}) {
  const w = where(opts, "ts", "repo", [
    ["session_id", opts.session],
    ["role", opts.role],
  ]);
  const pricing = pricingOf(db, opts);
  return plain(
    db
      .prepare(
        `SELECT id, session_id, repo, role, model, effort, resolved_model, ${effStatus(db)} AS status,
           reason, task, ts, duration_ms, tokens, outcome, retry_of, escalated, ${BREAKDOWN_COLS}
         FROM dispatch ${w.sql} ORDER BY ts DESC LIMIT ?`,
      )
      .all(...w.params, limitOf(opts, 200)),
  ).map((r) => {
    const c = costUsd(r, pricing);
    return { ...r, cost_usd: c == null ? null : round6(c) };
  });
}

// Retry chains: dispatches linked by retry_of (see linkRetries), oldest step first inside a
// chain, newest chain first. Filters: since, repo, session, role. Default limit 50.
// -> [{ session_id, role, steps: [{ id, model, effort, status, outcome, cost_usd }] }]
export function chains(db, opts = {}) {
  const w = where(opts, "ts", "repo", [
    ["session_id", opts.session],
    ["role", opts.role],
  ]);
  const pricing = pricingOf(db, opts);
  const rows = plain(
    db
      .prepare(
        `SELECT id, session_id, role, model, resolved_model, effort, ${effStatus(db)} AS status, outcome, ts, retry_of,
           ${BREAKDOWN_COLS}
         FROM dispatch ${w.sql ? w.sql + " AND" : "WHERE"}
           (retry_of IS NOT NULL OR id IN (SELECT retry_of FROM dispatch WHERE retry_of IS NOT NULL))
         ORDER BY ts, rowid`,
      )
      .all(...w.params),
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const rootOf = (r) => {
    let cur = r;
    for (let i = 0; i < rows.length && cur.retry_of && byId.has(cur.retry_of); i++) cur = byId.get(cur.retry_of);
    return cur.id;
  };
  const groups = new Map();
  for (const r of rows) {
    const root = rootOf(r);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  }
  const out = [...groups.values()]
    .filter((steps) => steps.length > 1)
    .map((steps) => ({
      session_id: steps[0].session_id,
      role: steps[0].role,
      last: steps[steps.length - 1].ts ?? "",
      steps: steps.map((r) => {
        const c = costUsd(r, pricing);
        return { id: r.id, model: r.model, effort: r.effort, status: r.status, outcome: r.outcome, cost_usd: c == null ? null : round6(c) };
      }),
    }))
    .sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0))
    .slice(0, limitOf(opts, 50));
  return out.map(({ last, ...c }) => c);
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

// Every folder a dispatch ran in, with the time of the last one.
export const repoTimes = (db) => plain(db.prepare("SELECT repo, MAX(ts) AS last FROM dispatch WHERE repo<>'' GROUP BY repo").all());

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

// ---- Raw table browser (read-only). Table names come only from this fixed allow-list. ----
export const DATA_TABLES = ["session", "dispatch", "meta", "agent_map", "note", "todo", "memory", "rule", "opinion", "idea", "idea_round"];
const qid = (name) => `"${String(name).replaceAll('"', '""')}"`;
// finding is not served by the table browser or its CSV (dashboard GETs need no token): only admin sees it.
const ADMIN_TABLES = [...DATA_TABLES, "finding"];

function existingTables(db, names = DATA_TABLES) {
  const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
  return names.filter((t) => have.has(t));
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${qid(table)})`).all().map((c) => ({ name: c.name, type: c.type }));
}

// [{ name, rows, columns: [{name, type}] }] for the allow-listed tables that exist.
export function listTables(db) {
  return existingTables(db).map((name) => ({
    name,
    rows: Number(db.prepare(`SELECT COUNT(*) AS n FROM ${qid(name)}`).get().n),
    columns: tableColumns(db, name),
  }));
}

// One page of a table. Throws RangeError on any invalid option (the server maps it to 400).
// Identifiers are inserted only after the allow-list / table_info check; values are bound.
export function tablePage(db, opts = {}) {
  const { name, sort, dir = "asc", q, offset = 0, limit = 100, maxLimit = 500 } = opts;
  if (typeof name !== "string" || !existingTables(db).includes(name)) throw new RangeError("unknown table");
  const cols = tableColumns(db, name);
  if (sort !== undefined && sort !== "" && !cols.some((c) => c.name === sort)) throw new RangeError("unknown sort column");
  if (dir !== "asc" && dir !== "desc") throw new RangeError("dir must be asc or desc");
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) throw new RangeError(`limit must be an integer from 1 to ${maxLimit}`);
  if (!Number.isInteger(offset) || offset < 0) throw new RangeError("offset must be an integer >= 0");
  if (q !== undefined && String(q).length > 200) throw new RangeError("q must be at most 200 characters");

  const params = [];
  let where = "";
  if (q !== undefined && q !== "") {
    const textCols = cols.filter((c) => /TEXT/i.test(c.type ?? ""));
    const like = `%${String(q).replace(/[\\%_]/g, "\\$&")}%`;
    if (textCols.length === 0) where = " WHERE 0";
    else {
      where = " WHERE " + textCols.map((c) => `${qid(c.name)} LIKE ? ESCAPE '\\'`).join(" OR ");
      for (let i = 0; i < textCols.length; i++) params.push(like);
    }
  }
  const order = sort ? ` ORDER BY ${qid(sort)} ${dir === "desc" ? "DESC" : "ASC"}, rowid ASC` : " ORDER BY rowid ASC";
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${qid(name)}${where}`).get(...params).n);
  const rows = db
    .prepare(`SELECT * FROM ${qid(name)}${where}${order} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset)
    .map((r) => cols.map((c) => r[c.name] ?? null));
  return { columns: cols, rows, total, limit, offset };
}

// RFC 4180 CSV. String cells that start with = + - @ tab or CR get a leading ' (formula injection).
export function tableCsv(page) {
  const cell = (v) => {
    if (v === null || v === undefined) return "";
    let s = String(v);
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [page.columns.map((c) => cell(c.name)).join(",")];
  for (const r of page.rows) lines.push(r.map(cell).join(","));
  return lines.join("\r\n") + "\r\n";
}

// ---- Admin: info, backup, vacuum, reindex, reset. Notes, rules, ideas and findings live only in the DB: only resetDb
// with includeNotes deletes them. Log files are never touched. ----

// Tables filled only by ingest (rebuilt from the log) and the meta keys that track the ingest position.
const LOG_TABLES = ["session", "dispatch", "agent_map"];
const USER_TABLES = ["note", "todo", "memory", "rule", "opinion", "idea", "idea_round", "finding"];
const INGEST_META = ["log_offset", "log_head_len", "log_head_hash", "last_started_ts"];

const fileSize = (p) => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};
const dbPathOf = (db) => db.prepare("PRAGMA database_list").all().find((r) => r.name === "main")?.file ?? "";
const countRows = (db, tables) => {
  const out = {};
  for (const t of tables) out[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${qid(t)}`).get().n);
  return out;
};

export function dbInfo(db, { file = logPath() } = {}) {
  const path = dbPathOf(db);
  const tables = Object.entries(countRows(db, existingTables(db, ADMIN_TABLES))).map(([name, rows]) => ({ name, rows }));
  const offset = Number(getMeta(db, "log_offset") ?? 0);
  return {
    path,
    sizeBytes: fileSize(path),
    walBytes: fileSize(`${path}-wal`),
    schemaVersion: Number(db.prepare("PRAGMA user_version").get().user_version),
    tables,
    notes: tables.find((t) => t.name === "note")?.rows ?? 0,
    unreadLogBytes: Math.max(0, fileSize(file) - offset),
  };
}

const pad = (n) => String(n).padStart(2, "0");

// Consistent copy via VACUUM INTO, readable by the owner only. Refuses to overwrite. Returns the destination path.
export function backupDb(db, dest) {
  if (!dest) {
    const d = new Date();
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const base = join(logDir(), "db-backups", `crew-${stamp}`);
    // Two backups in the same second (e.g. reindex then reset) get -2, -3, ...
    dest = `${base}.db`;
    for (let n = 2; existsSync(dest); n++) dest = `${base}-${n}.db`;
  }
  if (existsSync(dest)) throw new Error(`backup target exists: ${dest}`);
  mkdirSync(dirname(dest), { recursive: true, ...(process.platform === "win32" ? {} : { mode: 0o700 }) });
  db.exec(`VACUUM INTO '${String(dest).replaceAll("'", "''")}'`);
  try {
    chmodSync(dest, 0o600);
  } catch {
    // A filesystem without modes: the copy is still good.
  }
  return dest;
}

export function vacuumDb(db, { file } = {}) {
  const path = file ?? dbPathOf(db);
  const size = () => fileSize(path) + fileSize(`${path}-wal`);
  const before = size();
  const { busy } = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  db.exec("VACUUM");
  // VACUUM writes every page to the WAL: do not count them twice. A reader in the way: do not wait for it again.
  if (!busy) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { before, after: size() };
}

// Ingest a whole rotated log file without touching the main offset (used by reindex).
// The caller holds the write transaction.
function ingestWholeLocked(db, file) {
  if (!existsSync(file)) return;
  const st = statements(db);
  const counts = { added: 0, updated: 0 };
  const size = statSync(file).size;
  if (size > 0) ingestBytes(db, st, readFrom(file, 0, size), counts);
  for (const sid of st.touched) if (sid) linkRetries(db, sid);
}

// Rebuild session/dispatch/agent_map from log.1.jsonl + log.jsonl. Notes, todos, memories, rules, ideas and findings are untouched.
export function reindex(db, { file = logPath() } = {}) {
  const have = existingTables(db).filter((t) => LOG_TABLES.includes(t));
  const before = countRows(db, have);
  const backup = backupDb(db);
  // One transaction: a concurrent ingest cannot interleave and a failure keeps the old rows.
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const t of have) db.exec(`DELETE FROM ${qid(t)}`);
    db.prepare(`DELETE FROM meta WHERE key IN (${INGEST_META.map(() => "?").join(",")})`).run(...INGEST_META);
    ingestWholeLocked(db, join(dirname(file), "log.1.jsonl"));
    ingestLocked(db, statements(db), file, { added: 0, updated: 0 });
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // already rolled back
    }
    throw e;
  }
  return { backup, before, after: countRows(db, have) };
}

// Clear the log-derived tables and skip everything currently in the log. Notes, todos, memories, rules, ideas and findings stay unless includeNotes. Always backs up first.
export function resetDb(db, { includeNotes = false, file = logPath() } = {}) {
  const backup = backupDb(db);
  const cleared = existingTables(db, ADMIN_TABLES).filter((t) => LOG_TABLES.includes(t) || (includeNotes && USER_TABLES.includes(t)));
  // Offset = end of the last complete line, as ingest computes it; a partial tail is read once finished.
  let offset = 0;
  if (existsSync(file)) {
    const size = statSync(file).size;
    if (size > 0) offset = ingestEnd(readFrom(file, 0, size));
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const t of cleared) db.exec(`DELETE FROM ${qid(t)}`);
    db.prepare(`DELETE FROM meta WHERE key IN (${INGEST_META.map(() => "?").join(",")})`).run(...INGEST_META);
    if (offset > 0) {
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
      // already rolled back
    }
    throw e;
  }
  return { backup, cleared };
}

const ingestEnd = (buf) => buf.lastIndexOf(0x0a) + 1;
