// Context notes: a small persistent notebook in the crew DB (table `note`, schema v4).
// The lead and the user add durable facts; obsolete ones are removed; the relevant ones are
// injected at session start. No dependencies (node:sqlite, Node 22.13+, through crew-db.mjs).
// Callers pass an open DB from openDb(); every write runs in BEGIN IMMEDIATE with bound parameters.

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { logDir } from "../hooks/lib.mjs";

export const KINDS = ["decision", "convention", "gotcha", "command", "fact", "todo"];
export const SCOPES = ["repo", "global"];
export const SOURCES = ["lead", "user"];
export const MAX_TEXT = 300;
export const CAP = 40; // per repo and for global
export const DEFAULT_CONTEXT_CHARS = 1600; // about 400 tokens

// Kind weight for the keep score, and the order notes are injected in (index = priority).
const KIND_WEIGHT = { gotcha: 6, convention: 5, decision: 4, command: 3, fact: 2, todo: 1 };
const KIND_ORDER = ["gotcha", "convention", "decision", "command", "fact", "todo"];
const DAY_MS = 86_400_000;

const nowIso = () => new Date().toISOString();

// Canonical repo key: nearest dir with .git found upward from cwd, else cwd. On win32 lower-case
// with forward slashes, so C:\Repo and c:/repo are the same repo.
export function repoRoot(cwd = process.cwd()) {
  const start = resolve(String(cwd || process.cwd()));
  let dir = start;
  let found = start;
  for (let i = 0; i < 64; i++) {
    if (existsSync(join(dir, ".git"))) {
      found = dir;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return canonRepo(found);
}

export function canonRepo(p) {
  let s = resolve(String(p));
  if (process.platform === "win32") s = s.replace(/\\/g, "/").toLowerCase();
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{10,}/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{12,}/,
  /-----BEGIN/,
  /[A-Fa-f0-9]{40,}/,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*=\s*\S/i,
];

export function looksSecret(text) {
  if (SECRET_PATTERNS.some((re) => re.test(text))) return true;
  // Long base64-like run with mixed case and digits (a path or word alone does not match).
  for (const run of text.match(/[A-Za-z0-9+/_=-]{40,}/g) ?? []) {
    if (/[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run)) return true;
  }
  return false;
}

// Trim and collapse whitespace; validate length and secrets. Throws RangeError.
export function normalizeText(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) throw new RangeError("note text is empty");
  if (text.length > MAX_TEXT) throw new RangeError(`note text is ${text.length} chars; max ${MAX_TEXT}`);
  if (looksSecret(text)) throw new RangeError("note looks like a secret; not stored");
  return text;
}

// ISO date/time or relative "7d", "12h", "2w" -> UTC ISO. Empty -> null.
export function parseExpires(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const s = String(value).trim();
  const rel = s.match(/^(\d+)\s*([hdw])$/i);
  if (rel) {
    const unit = { h: 3_600_000, d: DAY_MS, w: 7 * DAY_MS }[rel[2].toLowerCase()];
    return new Date(now + Number(rel[1]) * unit).toISOString();
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new RangeError(`invalid expires "${s}" (use ISO date or 7d)`);
  return new Date(t).toISOString();
}

function check(name, value, allowed) {
  if (!allowed.includes(value)) throw new RangeError(`${name} must be one of: ${allowed.join(", ")}`);
  return value;
}

function tx(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Keep the original error.
    }
    throw e;
  }
}

// Adds a note. Same normalised text in the same scope+repo: touches `updated` instead.
// Returns { id, existed }.
export function addNoteResult(db, o = {}) {
  const scope = check("scope", o.scope ?? "repo", SCOPES);
  const kind = check("kind", o.kind ?? "fact", KINDS);
  const source = check("source", o.source ?? "user", SOURCES);
  const text = normalizeText(o.text);
  const expires = parseExpires(o.expires);
  let repo = null;
  if (scope === "repo") {
    if (!o.repo) throw new RangeError("repo scope needs a repo");
    repo = canonRepo(o.repo);
  }
  const now = nowIso();
  return tx(db, () => {
    const same = db
      .prepare("SELECT id FROM note WHERE scope=? AND repo IS ? AND text=?")
      .get(scope, repo, text);
    if (same) {
      db.prepare("UPDATE note SET updated=?, expires=COALESCE(?,expires) WHERE id=?").run(now, expires, same.id);
      return { id: Number(same.id), existed: true };
    }
    const r = db
      .prepare("INSERT INTO note(scope,repo,kind,text,source,created,updated,hits,expires) VALUES(?,?,?,?,?,?,?,0,?)")
      .run(scope, repo, kind, text, source, now, now, expires);
    return { id: Number(r.lastInsertRowid), existed: false };
  });
}

export const addNote = (db, o) => addNoteResult(db, o).id;

// Edits text, kind or expires. Returns false when the id does not exist.
export function updateNote(db, id, o = {}) {
  const nid = Number(id);
  if (!Number.isInteger(nid) || nid < 1) throw new RangeError("invalid note id");
  const text = o.text != null ? normalizeText(o.text) : null;
  const kind = o.kind != null ? check("kind", o.kind, KINDS) : null;
  const expires = o.expires != null ? parseExpires(o.expires) : null;
  return tx(db, () => {
    const cur = db.prepare("SELECT id, scope, repo FROM note WHERE id=?").get(nid);
    if (!cur) return false;
    if (text != null) {
      const dup = db.prepare("SELECT id FROM note WHERE scope=? AND repo IS ? AND text=? AND id<>?").get(cur.scope, cur.repo, text, nid);
      if (dup) throw new RangeError(`same text already in note #${dup.id}`);
    }
    db.prepare("UPDATE note SET text=COALESCE(?,text), kind=COALESCE(?,kind), expires=COALESCE(?,expires), updated=? WHERE id=?").run(
      text,
      kind,
      expires,
      nowIso(),
      nid,
    );
    return true;
  });
}

export function removeNote(db, id) {
  const nid = Number(id);
  if (!Number.isInteger(nid) || nid < 1) throw new RangeError("invalid note id");
  return tx(db, () => Number(db.prepare("DELETE FROM note WHERE id=?").run(nid).changes) > 0);
}

const KIND_SQL = `CASE kind ${KIND_ORDER.map((k, i) => `WHEN '${k}' THEN ${i}`).join(" ")} ELSE ${KIND_ORDER.length} END`;

// Notes for this repo plus global ones (all: every repo too). Ordered by kind priority, newest first.
// Does not bump hits.
export function listNotes(db, { repo, scope, kind, all } = {}) {
  const where = [];
  const params = [];
  if (!all) {
    where.push("(scope='global' OR (scope='repo' AND repo IS ?))");
    params.push(repo ? canonRepo(repo) : null);
  }
  if (scope) {
    where.push("scope=?");
    params.push(check("scope", scope, SCOPES));
  }
  if (kind) {
    where.push("kind=?");
    params.push(check("kind", kind, KINDS));
  }
  const sql = `SELECT id, scope, repo, kind, text, source, created, updated, last_used, hits, expires FROM note
    ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${KIND_SQL}, updated DESC, id DESC`;
  return db.prepare(sql).all(...params).map((r) => ({ ...r, id: Number(r.id), hits: Number(r.hits ?? 0) }));
}

// Keep score: kind weight + recency (0-3) + hits (0-5).
export function noteScore(row, now = Date.now()) {
  const seen = [row.updated, row.last_used].filter(Boolean).sort().pop();
  const age = seen ? (now - Date.parse(seen)) / DAY_MS : Infinity;
  const recency = age < 7 ? 3 : age < 30 ? 2 : age < 90 ? 1 : 0;
  return (KIND_WEIGHT[row.kind] ?? 0) + recency + Math.min(Number(row.hits ?? 0), 5);
}

// Deletes expired notes, then enforces CAP per group (global, and each repo; only `repo` when given).
// Lowest score goes first, and lead notes always go before user notes. Returns { expired, dropped }.
export function pruneNotes(db, { repo, now = Date.now() } = {}) {
  return tx(db, () => {
    const expired = Number(db.prepare("DELETE FROM note WHERE expires IS NOT NULL AND expires < ?").run(new Date(now).toISOString()).changes);
    const groups = [{ scope: "global", repo: null }];
    if (repo) groups.push({ scope: "repo", repo: canonRepo(repo) });
    else {
      for (const r of db.prepare("SELECT DISTINCT repo FROM note WHERE scope='repo'").all()) groups.push({ scope: "repo", repo: r.repo });
    }
    const del = db.prepare("DELETE FROM note WHERE id=?");
    let dropped = 0;
    for (const g of groups) {
      const rows = db
        .prepare("SELECT id, kind, source, updated, last_used, hits FROM note WHERE scope=? AND repo IS ?")
        .all(g.scope, g.repo);
      if (rows.length <= CAP) continue;
      const rank = (r) => [r.source === "user" ? 1 : 0, noteScore(r, now), String(r.updated ?? ""), Number(r.id)];
      rows.sort((a, b) => {
        const x = rank(a);
        const y = rank(b);
        for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
        return 0;
      });
      for (const r of rows.slice(0, rows.length - CAP)) {
        del.run(r.id);
        dropped++;
      }
    }
    return { expired, dropped };
  });
}

// Notes to inject for this repo: repo + global, not expired, kind priority then newest first,
// filled until maxChars (a note that does not fit ends the list). Bumps last_used and hits of the
// shown notes in one statement. Returns { lines, count, shown, ids }.
export function contextNotes(db, repo, maxChars = DEFAULT_CONTEXT_CHARS, { touch = true } = {}) {
  const now = nowIso();
  const rows = db
    .prepare(
      `SELECT id, scope, kind, text FROM note
        WHERE (scope='global' OR (scope='repo' AND repo IS ?)) AND (expires IS NULL OR expires >= ?)
        ORDER BY ${KIND_SQL}, updated DESC, id DESC`,
    )
    .all(repo ? canonRepo(repo) : null, now);
  const lines = [];
  const ids = [];
  let used = 0;
  for (const r of rows) {
    const line = `- #${r.id} [${r.kind}/${r.scope}] ${r.text}`;
    const cost = line.length + (lines.length ? 1 : 0);
    if (used + cost > maxChars) break;
    lines.push(line);
    ids.push(Number(r.id));
    used += cost;
  }
  if (touch && ids.length) {
    tx(db, () => db.prepare(`UPDATE note SET last_used=?, hits=COALESCE(hits,0)+1 WHERE id IN (${ids.map(() => "?").join(",")})`).run(now, ...ids));
  }
  return { lines, count: rows.length, shown: lines.length, ids };
}

function sqliteVersionOk() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

// For session start. Fail-soft: never throws. Does not create the DB: with no DB file there are
// no notes. Returns { state: "on", count, shown, lines } or { state: "unsupported" } or null.
export async function sessionNotes(cwd, maxChars = DEFAULT_CONTEXT_CHARS) {
  try {
    if (!sqliteVersionOk()) return { state: "unsupported" };
    const file = join(logDir(), "crew.db");
    try {
      if (!statSync(file).isFile()) return null;
    } catch {
      return { state: "on", count: 0, shown: 0, lines: [] };
    }
    const { openDb } = await import("./crew-db.mjs");
    const db = await openDb(file);
    try {
      db.exec("PRAGMA busy_timeout=300");
      const repo = repoRoot(cwd);
      pruneNotes(db, { repo });
      const c = contextNotes(db, repo, maxChars);
      return { state: "on", count: c.count, shown: c.shown, lines: c.lines };
    } finally {
      try {
        db.close();
      } catch {
        // Ignore.
      }
    }
  } catch (e) {
    return e?.code === "NO_SQLITE" ? { state: "unsupported" } : null;
  }
}
