// Todos: pending or half-finished work, kept in the crew DB (table `todo`, schema v6).
// Callers pass an open DB from openDb(); every write runs in BEGIN IMMEDIATE with bound parameters.
// Unfinished todos are never dropped and have no cap; only finished ones are pruned, after 30 days.

import {
  MAX_KEYWORDS, SCOPES, SOURCES, canonRepo, check, extractKeywords, kwList, normalizeCategory,
  normalizeKeywords, normalizeText, nowIso, parseExpires, resolveCategory, splitWords, stem, topicWords, tx,
  cleanText,
} from "./notes.mjs";

export const TODO_STATUSES = ["open", "doing", "blocked", "done"];
export const DEFAULT_PRIORITY = 3;
export const TODO_KEEP_DAYS = 30;
export const SESSION_TODOS = 10; // unfinished todos shown at session start

const DAY_MS = 86_400_000;
const COLS = "id, scope, repo, text, status, priority, due, keywords, category, source, created, updated, done_at";
const VISIBLE = "(scope='global' OR (scope='repo' AND repo IS ?))";
const STATUS_RANK = { doing: 0, open: 1, blocked: 2, done: 3 };

export function parsePriority(value) {
  const n = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new RangeError("priority must be an integer from 1 to 5");
  return n;
}

// ISO date or relative "7d" -> UTC ISO; empty or "none" -> null.
export function parseDue(value) {
  if (value == null || value === "" || value === "none") return null;
  try {
    return parseExpires(value);
  } catch {
    throw new RangeError(`invalid due "${String(value).trim()}" (use ISO date or 7d)`);
  }
}

const validId = (id) => {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) throw new RangeError("invalid todo id");
  return n;
};

const rowOut = (r) => ({
  ...r,
  id: Number(r.id),
  priority: Number(r.priority ?? DEFAULT_PRIORITY),
  text: cleanText(r.text),
  keywords: kwList(r.keywords),
});

const dueTime = (r) => {
  const t = Date.parse(r.due ?? "");
  return Number.isFinite(t) ? t : Infinity;
};

// Order: doing, open, blocked, done; then due (soonest first, none last), priority, newest.
function byTodo(a, b) {
  const x = dueTime(a);
  const y = dueTime(b);
  return (
    (STATUS_RANK[a.status] ?? 1) - (STATUS_RANK[b.status] ?? 1) ||
    (x === y ? 0 : x < y ? -1 : 1) ||
    b.priority - a.priority ||
    String(b.created ?? "").localeCompare(String(a.created ?? "")) ||
    b.id - a.id
  );
}

// A date without a time (midnight UTC) is due until the end of that day.
export function isOverdue(row, now = Date.now()) {
  const t = Date.parse(row.due ?? "");
  if (!Number.isFinite(t) || row.status === "done") return false;
  return now >= (t % DAY_MS === 0 ? t + DAY_MS : t);
}

// "- T3 [doing P4 due 2027-01-05] text"
export function todoLine(r, now = Date.now()) {
  const bits = [r.status, `P${r.priority}`];
  if (r.due) bits.push(`due ${String(r.due).slice(0, 10)}`);
  if (isOverdue(r, now)) bits.push("overdue");
  if (r.scope === "global") bits.push("global");
  return cleanText(`- T${r.id} [${bits.join(" ")}] ${r.text}`);
}

export function getTodo(db, id) {
  const r = db.prepare(`SELECT ${COLS} FROM todo WHERE id=?`).get(validId(id));
  return r ? rowOut(r) : null;
}

// Adds a todo. The same text on an unfinished todo in the same scope+repo refreshes it instead (status
// stays; priority and due change only when given). Returns { id, existed, category, categoryFrom }.
export function addTodo(db, o = {}) {
  const scope = check("scope", o.scope ?? "repo", SCOPES);
  const source = check("source", o.source ?? "user", SOURCES);
  const text = normalizeText(o.text, { label: "todo" });
  const priority = o.priority != null ? parsePriority(o.priority) : null;
  const due = parseDue(o.due);
  const given = normalizeKeywords(o.keywords);
  const wantCat = o.category != null ? normalizeCategory(o.category) : null;
  if (scope === "repo" && !o.repo) throw new RangeError("repo scope needs a repo");
  const repo = scope === "repo" ? canonRepo(o.repo) : null;
  const now = nowIso();
  return tx(db, () => {
    const cat = wantCat ? resolveCategory(db, o.repo ?? null, wantCat) : null;
    const same = db.prepare("SELECT id, keywords, category FROM todo WHERE scope=? AND repo IS ? AND text=? AND status<>'done'").get(scope, repo, text);
    if (same) {
      const merged = [...new Set([...kwList(same.keywords), ...(given ?? [])])].slice(0, MAX_KEYWORDS);
      const category = cat?.category ?? same.category;
      db.prepare("UPDATE todo SET updated=?, priority=COALESCE(?,priority), due=COALESCE(?,due), keywords=?, category=? WHERE id=?").run(
        now, priority, due, (merged.length ? merged : extractKeywords(text)).join(","), category, same.id,
      );
      return { id: Number(same.id), existed: true, category, categoryFrom: cat?.from ?? null };
    }
    const category = cat?.category ?? "general";
    const r = db
      .prepare("INSERT INTO todo(scope,repo,text,status,priority,due,keywords,category,source,created,updated) VALUES(?,?,?,'open',?,?,?,?,?,?,?)")
      .run(scope, repo, text, priority ?? DEFAULT_PRIORITY, due, (given ?? extractKeywords(text)).join(","), category, source, now, now);
    return { id: Number(r.lastInsertRowid), existed: false, category, categoryFrom: cat?.from ?? null };
  });
}

// Edits any subset of text, status, priority, due ("none" clears it), keywords, category.
// Setting status done sets done_at; leaving done clears it. Returns { ok, category, categoryFrom }.
export function updateTodo(db, id, o = {}) {
  const nid = validId(id);
  const text = o.text != null ? normalizeText(o.text, { label: "todo" }) : null;
  const status = o.status != null ? check("status", o.status, TODO_STATUSES) : null;
  const priority = o.priority != null ? parsePriority(o.priority) : null;
  const setDue = o.due != null && o.due !== "";
  const due = setDue ? parseDue(o.due) : null;
  const kws = normalizeKeywords(o.keywords);
  const wantCat = o.category != null ? normalizeCategory(o.category) : null;
  return tx(db, () => {
    const cur = db.prepare(`SELECT ${COLS} FROM todo WHERE id=?`).get(nid);
    if (!cur) return { ok: false };
    const reopening = cur.status === "done" && status != null && status !== "done";
    if (text != null || reopening) {
      const dup = db.prepare("SELECT id FROM todo WHERE scope=? AND repo IS ? AND text=? AND status<>'done' AND id<>?").get(cur.scope, cur.repo, text ?? cur.text, nid);
      if (dup) throw new RangeError(`same text already in todo T${dup.id}`);
    }
    const cat = wantCat ? resolveCategory(db, cur.repo, wantCat) : null;
    const now = nowIso();
    const next = status ?? cur.status;
    const doneAt = next === "done" ? (cur.status === "done" && cur.done_at ? cur.done_at : now) : null;
    db.prepare("UPDATE todo SET text=?, status=?, priority=?, due=?, keywords=?, category=?, done_at=?, updated=? WHERE id=?").run(
      text ?? cur.text,
      next,
      priority ?? cur.priority,
      setDue ? due : cur.due,
      kws ? kws.join(",") : cur.keywords,
      cat?.category ?? cur.category,
      doneAt,
      now,
      nid,
    );
    return { ok: true, category: cat?.category ?? null, categoryFrom: cat?.from ?? null };
  });
}

export const setTodoStatus = (db, id, status) => updateTodo(db, id, { status }).ok;

export function removeTodo(db, id) {
  const nid = validId(id);
  return tx(db, () => Number(db.prepare("DELETE FROM todo WHERE id=?").run(nid).changes) > 0);
}

// Repo + global (all: every repo). Unfinished only, unless done (finished only). Ordered by byTodo.
export function listTodos(db, { repo, scope, all, done } = {}) {
  const where = [done ? "status='done'" : "status<>'done'"];
  const params = [];
  if (!all) {
    where.push(VISIBLE);
    params.push(repo ? canonRepo(repo) : null);
  }
  if (scope) {
    where.push("scope=?");
    params.push(check("scope", scope, SCOPES));
  }
  return db.prepare(`SELECT ${COLS} FROM todo WHERE ${where.join(" AND ")}`).all(...params).map(rowOut).sort(byTodo);
}

export const pendingTodos = (db, repo) => listTodos(db, { repo });

// Todos (any status) visible here that match words of the query, most hits first.
export function searchTodos(db, { repo, query, limit = 10 } = {}) {
  const terms = [...new Set(topicWords(query))];
  if (!terms.length) return [];
  const out = [];
  for (const r of db.prepare(`SELECT ${COLS} FROM todo WHERE ${VISIBLE}`).all(repo ? canonRepo(repo) : null)) {
    const kw = new Set(splitWords(r.keywords).map(stem));
    const tw = new Set(splitWords(r.text).map(stem));
    let score = 0;
    let matched = 0;
    for (const w of terms) {
      const s = (kw.has(w) ? 3 : 0) + (tw.has(w) ? 1 : 0);
      score += s;
      if (s) matched++;
    }
    if (matched) out.push({ ...rowOut(r), matched, score });
  }
  out.sort((a, b) => b.score - a.score || byTodo(a, b));
  return out.slice(0, Math.max(1, limit));
}

// Deletes finished todos whose done_at is older than 30 days. Returns how many.
export function pruneTodos(db, { now = Date.now() } = {}) {
  const cut = new Date(now - TODO_KEEP_DAYS * DAY_MS).toISOString();
  return tx(db, () => Number(db.prepare("DELETE FROM todo WHERE status='done' AND done_at IS NOT NULL AND done_at < ?").run(cut).changes));
}
