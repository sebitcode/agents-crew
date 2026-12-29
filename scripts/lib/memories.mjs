// Memories: rules that prevent mistakes and keep user preferences (table `memory`, schema v6).
// Each memory has triggers; it is injected only when one matches. Importance alone never qualifies,
// and it does not decay with time. Only an expired `expires` removes a memory on its own.
// Callers pass an open DB from openDb(); every write runs in BEGIN IMMEDIATE with bound parameters.
//
// superseded_by: NULL = active, >0 = replaced by that memory, 0 = retired and its replacement was
// removed (it stays retired instead of coming back to life). retireMemory also sets 0; restoreMemory
// clears it.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { isAgentId, logDir } from "../hooks/lib.mjs";
import {
  DEFAULT_IMPORTANCE, MEMORY_KINDS, SCOPES, SOURCES, canonRepo, check, extractKeywords, kwList,
  looksSecret, normalizeCategory, normalizeKeywords, normalizeText, nowIso, parseExpires, parseImportance,
  repoRoot, resolveCategory, splitWords, sqliteVersionOk, stem, tokenize, topicWords, tx,
} from "./notes.mjs";

export { MEMORY_KINDS };
export const TRIGGER_TYPES = ["always", "topic", "path", "role"];
export const MAX_WHY = 200;
export const MAX_TRIGGERS = 12;
export const MAX_TRIGGER_VALUE = 80;
export const MEMORY_CAP = 40; // active memories per scope group (global, and each repo)
export const SIMILARITY = 0.5;
export const BUSY_TRIGGER = 8; // more active memories than this on one trigger: warn
export const HARD_LIMIT = 8; // importance 5 memories may exceed an event's limit, up to this
export const EVENTS = {
  session: { types: ["always"], limit: 5 },
  prompt: { types: ["topic", "path"], limit: 3 },
  subagent: { types: ["role"], limit: 5 },
};
const WEIGHT = { always: 1, path: 1, role: 0.8, topic: 0.6 };
const COLS = "id, scope, repo, kind, rule, why, triggers, importance, keywords, category, source, created, updated, last_used, hits, expires, superseded_by";
const VISIBLE = "(scope='global' OR (scope='repo' AND repo IS ?))";

const validId = (id) => {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) throw new RangeError("invalid memory id");
  return n;
};

// ---- triggers ----

const triggerKey = (t) => (t.type === "always" ? "always" : t.type === "topic" ? `topic:${[...new Set(topicWords(t.value))].sort().join(" ")}` : `${t.type}:${String(t.value).toLowerCase()}`);
export const triggerLabel = (t) => (t.type === "always" ? "always" : `${t.type}:${t.value}`);

function normalizeTrigger(t) {
  const type = check("trigger type", String(t?.type ?? ""), TRIGGER_TYPES);
  if (type === "always") return { type };
  let value = String(t.value ?? "").replace(/\s+/g, " ").trim();
  if (looksSecret(value)) throw new RangeError("trigger looks like a secret; not stored"); // before any case change
  if (type === "role") {
    value = value.toLowerCase().replace(/^agents-crew[:/]/, "");
    if (!isAgentId(value)) throw new RangeError(`invalid role "${value}" (use a crew role id such as crew-ui)`);
  } else if (type === "path") {
    value = value.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
    if (/^([A-Za-z]:|\/)/.test(value)) throw new RangeError(`path trigger "${value}" must be relative to the repo`);
    if (value.endsWith("/")) value += "**";
  } else {
    value = value.toLowerCase();
    if (value && !topicWords(value).length) throw new RangeError(`topic "${value}" matches nothing (only stop words or single letters)`);
  }
  if (!value) throw new RangeError(`empty ${type} trigger`);
  if (value.length > MAX_TRIGGER_VALUE) throw new RangeError(`${type} trigger is ${value.length} chars; max ${MAX_TRIGGER_VALUE}`);
  return { type, value };
}

// Validates and dedupes [{type, value}]. 1 to 12 triggers.
export function normalizeTriggers(list) {
  const out = new Map();
  for (const t of Array.isArray(list) ? list : []) {
    const n = normalizeTrigger(t);
    out.set(triggerKey(n), n);
  }
  if (!out.size) throw new RangeError("a memory needs at least one trigger (always, topic, path or role)");
  if (out.size > MAX_TRIGGERS) throw new RangeError(`too many triggers (${out.size}); max ${MAX_TRIGGERS}`);
  return [...out.values()];
}

function parseTriggers(json) {
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) ? list.filter((t) => t && TRIGGER_TYPES.includes(t.type)) : [];
  } catch {
    return [];
  }
}

// ---- rows ----

const rowOut = (r) => ({
  ...r,
  id: Number(r.id),
  importance: Number(r.importance ?? DEFAULT_IMPORTANCE),
  hits: Number(r.hits ?? 0),
  superseded_by: r.superseded_by == null ? null : Number(r.superseded_by),
  keywords: kwList(r.keywords),
  triggers: parseTriggers(r.triggers),
});

const isExpired = (r, now = Date.now()) => {
  const t = Date.parse(r.expires ?? "");
  return Number.isFinite(t) && t < now;
};
const isActive = (r, now) => r.superseded_by == null && !isExpired(r, now);

// Active memories for this repo plus global.
const activeVisible = (db, repo) =>
  db.prepare(`SELECT ${COLS} FROM memory WHERE ${VISIBLE} AND superseded_by IS NULL`).all(repo ? canonRepo(repo) : null).map(rowOut).filter((r) => !isExpired(r));

export const countMemories = (db, repo) => activeVisible(db, repo).length;

export function getMemory(db, id) {
  const r = db.prepare(`SELECT ${COLS} FROM memory WHERE id=?`).get(validId(id));
  return r ? rowOut(r) : null;
}

// "- M7 [complaint ★5 repo] <rule>"
export const memoryLine = (r) => `- M${r.id} [${r.kind} ★${r.importance} ${r.scope}] ${r.rule}`;

// ---- similarity ----

const simTokens = (text) => {
  const { specials, words } = tokenize(text);
  return new Set([...specials, ...words].map(stem));
};

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

// After add/edit: triggers of this memory shared by more than BUSY_TRIGGER active memories visible here.
// Returns [{ trigger, count, similar: [{ id, rule }] }].
export function triggerWarnings(db, repo, id) {
  const m = getMemory(db, id);
  if (!m || !isActive(m)) return [];
  const others = activeVisible(db, m.repo ?? repo);
  const mine = simTokens(m.rule);
  const out = [];
  for (const t of m.triggers) {
    const key = triggerKey(t);
    const sharing = others.filter((o) => o.triggers.some((x) => triggerKey(x) === key));
    if (sharing.length <= BUSY_TRIGGER) continue;
    const similar = sharing
      .filter((o) => o.id !== m.id)
      .map((o) => ({ id: o.id, rule: o.rule, sim: jaccard(mine, simTokens(o.rule)) }))
      .sort((a, b) => b.sim - a.sim || b.id - a.id)
      .slice(0, 5)
      .map(({ id: oid, rule }) => ({ id: oid, rule }));
    out.push({ trigger: triggerLabel(t), count: sharing.length, similar });
  }
  return out;
}

// ---- writes ----

// The unexpired active memory with this exact rule in the scope group, if any.
const sameActive = (db, scope, repo, rule) =>
  db.prepare("SELECT id, expires FROM memory WHERE scope=? AND repo IS ? AND rule=? AND superseded_by IS NULL").all(scope, repo, rule).find((x) => !isExpired(x));

const capReached = (db, scope, repo) =>
  db.prepare("SELECT expires FROM memory WHERE scope=? AND repo IS ? AND superseded_by IS NULL").all(scope, repo).filter((x) => !isExpired(x)).length >= MEMORY_CAP;

const refuse = (code, message) => {
  const err = new RangeError(message);
  err.code = code;
  return err;
};

// Adds a memory. Scope defaults to repo for every kind. Refuses: an exact duplicate in the same scope,
// a similar active memory visible here (unless o.force), and a scope group already at MEMORY_CAP.
// Returns { id, category, categoryFrom, warnings }.
export function addMemory(db, o = {}) {
  const scope = check("scope", o.scope ?? "repo", SCOPES);
  const kind = check("kind", o.kind, MEMORY_KINDS);
  const source = check("source", o.source ?? "user", SOURCES);
  const rule = normalizeText(o.rule, { label: "rule" });
  const why = normalizeText(o.why, { label: "why", max: MAX_WHY });
  const triggers = normalizeTriggers(o.triggers);
  const importance = o.importance != null ? parseImportance(o.importance) : DEFAULT_IMPORTANCE;
  const given = normalizeKeywords(o.keywords);
  const wantCat = o.category != null ? normalizeCategory(o.category) : null;
  const expires = parseExpires(o.expires);
  if (scope === "repo" && !o.repo) throw new RangeError("repo scope needs a repo");
  const repo = scope === "repo" ? canonRepo(o.repo) : null;
  const now = nowIso();
  const r = tx(db, () => {
    // Retired (or expired) memories do not count: the rule is stored again as a new, active one.
    const same = sameActive(db, scope, repo, rule);
    if (same) {
      const err = new RangeError(`same rule already in memory M${same.id}`);
      err.code = "DUPLICATE";
      err.id = Number(same.id);
      throw err;
    }
    if (!o.force) {
      const mine = simTokens(rule);
      const similar = activeVisible(db, o.repo).filter((x) => jaccard(mine, simTokens(x.rule)) >= SIMILARITY);
      if (similar.length) {
        const err = new RangeError(`similar memory exists; edit one of these or pass --force:\n${similar.map(memoryLine).join("\n")}`);
        err.code = "SIMILAR";
        err.similar = similar;
        throw err;
      }
    }
    if (capReached(db, scope, repo)) {
      throw new RangeError(`${MEMORY_CAP} active memories already for this ${scope}; merge (edit, supersede) or remove some first; nothing was dropped`);
    }
    const cat = wantCat ? resolveCategory(db, o.repo ?? null, wantCat) : null;
    const category = cat?.category ?? "general";
    const res = db
      .prepare("INSERT INTO memory(scope,repo,kind,rule,why,triggers,importance,keywords,category,source,created,updated,hits,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)")
      .run(scope, repo, kind, rule, why, JSON.stringify(triggers), importance, (given ?? extractKeywords(rule)).join(","), category, source, now, now, expires);
    return { id: Number(res.lastInsertRowid), category, categoryFrom: cat?.from ?? null };
  });
  return { ...r, warnings: triggerWarnings(db, o.repo, r.id) };
}

// Edits any subset of rule, why, kind, triggers (replaces all), importance, keywords, category.
// Returns { ok, category, categoryFrom, warnings }. o.repo: the caller's repo, for the warnings.
export function updateMemory(db, id, o = {}) {
  const nid = validId(id);
  const rule = o.rule != null ? normalizeText(o.rule, { label: "rule" }) : null;
  const why = o.why != null ? normalizeText(o.why, { label: "why", max: MAX_WHY }) : null;
  const kind = o.kind != null ? check("kind", o.kind, MEMORY_KINDS) : null;
  const triggers = o.triggers != null ? normalizeTriggers(o.triggers) : null;
  const importance = o.importance != null ? parseImportance(o.importance) : null;
  const kws = normalizeKeywords(o.keywords);
  const wantCat = o.category != null ? normalizeCategory(o.category) : null;
  const r = tx(db, () => {
    const cur = db.prepare("SELECT id, scope, repo FROM memory WHERE id=?").get(nid);
    if (!cur) return { ok: false };
    if (rule != null) {
      const dup = db
        .prepare("SELECT id, expires FROM memory WHERE scope=? AND repo IS ? AND rule=? AND superseded_by IS NULL AND id<>?")
        .all(cur.scope, cur.repo, rule, nid)
        .find((m) => !isExpired(m));
      if (dup) throw new RangeError(`same rule already in memory M${dup.id}`);
    }
    const cat = wantCat ? resolveCategory(db, cur.repo, wantCat) : null;
    db.prepare(
      "UPDATE memory SET rule=COALESCE(?,rule), why=COALESCE(?,why), kind=COALESCE(?,kind), triggers=COALESCE(?,triggers), importance=COALESCE(?,importance), keywords=COALESCE(?,keywords), category=COALESCE(?,category), updated=? WHERE id=?",
    ).run(rule, why, kind, triggers ? JSON.stringify(triggers) : null, importance, kws ? kws.join(",") : null, cat?.category ?? null, nowIso(), nid);
    return { ok: true, category: cat?.category ?? null, categoryFrom: cat?.from ?? null };
  });
  return r.ok ? { ...r, warnings: triggerWarnings(db, o.repo, nid) } : r;
}

// Marks `oldId` as replaced by `newId`. Both must exist, differ, share scope and repo, without a cycle.
export function supersede(db, oldId, newId) {
  const a = validId(oldId);
  const b = validId(newId);
  if (a === b) throw new RangeError("a memory cannot supersede itself");
  tx(db, () => {
    const get = db.prepare("SELECT id, scope, repo, superseded_by FROM memory WHERE id=?");
    const old = get.get(a);
    const next = get.get(b);
    if (!old) throw new RangeError(`memory M${a} not found`);
    if (!next) throw new RangeError(`memory M${b} not found`);
    if (old.scope !== next.scope || old.repo !== next.repo) throw new RangeError("supersede needs both memories in the same scope and repo");
    const seen = new Set();
    for (let cur = next; cur && !seen.has(Number(cur.id)); cur = cur.superseded_by > 0 ? get.get(cur.superseded_by) : null) {
      if (Number(cur.id) === a) throw new RangeError(`M${b} is already replaced (directly or not) by M${a}: that would be a cycle`);
      seen.add(Number(cur.id));
    }
    db.prepare("UPDATE memory SET superseded_by=?, updated=? WHERE id=?").run(b, nowIso(), a);
  });
}

// Retires a memory without a replacement; the row stays. Throws with code NOT_FOUND or CONFLICT.
export function retireMemory(db, id) {
  const nid = validId(id);
  tx(db, () => {
    const cur = db.prepare("SELECT superseded_by FROM memory WHERE id=?").get(nid);
    if (!cur) throw refuse("NOT_FOUND", `memory M${nid} not found`);
    if (cur.superseded_by != null) throw refuse("CONFLICT", `memory M${nid} is already retired`);
    db.prepare("UPDATE memory SET superseded_by=0, updated=? WHERE id=?").run(nowIso(), nid);
  });
}

// Undoes retireMemory (superseded_by = 0 only). Returns the memory. Throws with code NOT_FOUND or CONFLICT.
export function restoreMemory(db, id) {
  const nid = validId(id);
  return tx(db, () => {
    const cur = db.prepare("SELECT scope, repo, rule, expires, superseded_by FROM memory WHERE id=?").get(nid);
    if (!cur) throw refuse("NOT_FOUND", `memory M${nid} not found`);
    if (cur.superseded_by == null) throw refuse("CONFLICT", `memory M${nid} is not retired`);
    if (Number(cur.superseded_by) !== 0) throw refuse("CONFLICT", `memory M${nid} was replaced by M${cur.superseded_by}`);
    if (isExpired(cur)) throw refuse("CONFLICT", `memory M${nid} has expired`);
    const same = sameActive(db, cur.scope, cur.repo, cur.rule);
    if (same) throw refuse("CONFLICT", `same rule already in memory M${same.id}`);
    if (capReached(db, cur.scope, cur.repo)) throw refuse("CONFLICT", `${MEMORY_CAP} active memories already for this ${cur.scope}; retire or remove one first`);
    db.prepare("UPDATE memory SET superseded_by=NULL, updated=? WHERE id=?").run(nowIso(), nid);
    return getMemory(db, nid);
  });
}

// Inside a transaction. Memories that pointed at the removed one follow its own replacement, else 0
// (stay retired). Returns { found, orphaned: [ids now at 0] }.
function removeLocked(db, id) {
  const row = db.prepare("SELECT superseded_by FROM memory WHERE id=?").get(id);
  if (!row) return { found: false, orphaned: [] };
  const heir = row.superseded_by > 0 ? Number(row.superseded_by) : 0;
  const orphaned = heir ? [] : db.prepare("SELECT id FROM memory WHERE superseded_by=?").all(id).map((r) => Number(r.id));
  db.prepare("UPDATE memory SET superseded_by=? WHERE superseded_by=?").run(heir, id);
  db.prepare("DELETE FROM memory WHERE id=?").run(id);
  return { found: true, orphaned };
}

export function removeMemory(db, id) {
  const nid = validId(id);
  return tx(db, () => removeLocked(db, nid).found);
}

// Same, and also says which retired memories lost their replacement.
export function removeMemoryResult(db, id) {
  const nid = validId(id);
  return tx(db, () => removeLocked(db, nid));
}

export function pruneMemories(db, { now = Date.now() } = {}) {
  return tx(db, () => {
    let n = 0;
    for (const r of db.prepare("SELECT id, expires FROM memory WHERE expires IS NOT NULL").all()) {
      if (isExpired(r, now) && removeLocked(db, Number(r.id)).found) n++;
    }
    return n;
  });
}

export function touchMemories(db, ids, now = nowIso()) {
  if (!ids.length) return;
  tx(db, () => db.prepare(`UPDATE memory SET last_used=?, hits=COALESCE(hits,0)+1 WHERE id IN (${ids.map(() => "?").join(",")})`).run(now, ...ids));
}

// ---- lists and search ----

// Active memories for this repo plus global (all: every repo); retired: only the superseded ones.
export function listMemories(db, { repo, scope, kind, all, retired } = {}) {
  const where = [retired ? "superseded_by IS NOT NULL" : "superseded_by IS NULL"];
  const params = [];
  if (!all) {
    where.push(VISIBLE);
    params.push(repo ? canonRepo(repo) : null);
  }
  if (scope) {
    where.push("scope=?");
    params.push(check("scope", scope, SCOPES));
  }
  if (kind) {
    where.push("kind=?");
    params.push(check("kind", kind, MEMORY_KINDS));
  }
  return db
    .prepare(`SELECT ${COLS} FROM memory WHERE ${where.join(" AND ")}`)
    .all(...params)
    .map(rowOut)
    .filter((r) => retired || !isExpired(r))
    .sort((a, b) => b.importance - a.importance || String(b.updated ?? "").localeCompare(String(a.updated ?? "")) || b.id - a.id);
}

export function searchMemories(db, { repo, query, limit = 10 } = {}) {
  const terms = [...new Set(topicWords(query))];
  if (!terms.length) return [];
  const out = [];
  for (const r of activeVisible(db, repo)) {
    const kw = new Set(splitWords(r.keywords.join(" ")).map(stem));
    const tw = new Set(splitWords([r.rule, r.why, ...r.triggers.map((t) => t.value ?? "")].join(" ")).map(stem));
    let score = 0;
    let matched = 0;
    for (const w of terms) {
      const s = (kw.has(w) ? 3 : 0) + (tw.has(w) ? 1 : 0);
      score += s;
      if (s) matched++;
    }
    if (matched) out.push({ ...r, matched, score: score + r.importance });
  }
  out.sort((a, b) => b.score - a.score || b.matched - a.matched || b.id - a.id);
  return out.slice(0, Math.max(1, limit));
}

// ---- matching ----

// Two-pointer wildcard match: linear backtracking to the last star only, so no blow-up.
function wild(pat, str, isStar, eq) {
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < str.length) {
    if (i < pat.length && isStar(pat[i])) {
      star = i++;
      mark = j;
    } else if (i < pat.length && eq(pat[i], str[j])) {
      i++;
      j++;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (i < pat.length && isStar(pat[i])) i++;
  return i === pat.length;
}

const segmentMatch = (p, s) => wild(p, s, (c) => c === "*", (a, b) => a === "?" || a === b);

// Glob with *, ? (within a segment) and ** (any number of segments). Without a slash it matches the
// basename. Case-insensitive. `path` uses forward slashes.
export function globMatch(glob, path) {
  const g = String(glob).toLowerCase();
  const p = String(path).toLowerCase();
  if (!g.includes("/")) return segmentMatch(g, p.slice(p.lastIndexOf("/") + 1));
  return wild(g.split("/"), p.split("/"), (s) => s === "**", segmentMatch);
}

// Path-like tokens of a prompt (with / or \, or a file extension), with forward slashes; absolute
// paths inside `repo` become relative.
export function promptPaths(prompt, repo) {
  const root = repo ? canonRepo(repo) : null;
  let text = String(prompt ?? "");
  // The repo root goes first, while it is still whole: it may contain spaces.
  if (root && root.length > 1) {
    const pattern = root.split("/").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]");
    text = text.replace(new RegExp(`(?<![\\w.\\\\/-])${pattern}[\\\\/]`, process.platform === "win32" ? "gi" : "g"), "./");
  }
  const out = new Set();
  for (const raw of text.split(/[\s"'`<>|,;=]+/)) {
    let t = raw.replace(/^[([{*@]+/, "").replace(/[)\]}*.:!?]+$/, "").replace(/#L\d+(C\d+)?(-L?\d+(C\d+)?)?$/i, "").replace(/(:\d+)+$/, "");
    if (!t || t.length > 300 || t.includes("://")) continue;
    t = t.replace(/\\/g, "/");
    const ext = /\.([A-Za-z0-9]{1,8})$/.exec(t);
    if (!t.includes("/") && !(ext && /[A-Za-z]/.test(ext[1]))) continue;
    t = t.replace(/^(\.\/)+/, "");
    out.add(t);
    if (out.size >= 50) break;
  }
  return [...out];
}

// Memories to inject for an event: "session" (always), "prompt" (topic, path) or "subagent" (role).
// Only memories with a matching trigger. Score = best match weight * importance; ties: more triggers
// matched, repo over global, path over topic, newest. Importance 5 may exceed the limit, up to 8.
// Returns { shown, total, cut, term } (term: a search word for the ones left out).
export function matchMemories(db, { repo, event, prompt, role, exclude = [] } = {}) {
  const ev = EVENTS[event];
  if (!ev) throw new RangeError(`unknown event ${event}`);
  const words = event === "prompt" ? new Set(splitWords(prompt).map(stem)) : null;
  const paths = event === "prompt" ? promptPaths(prompt, repo) : [];
  const hit = (t) => {
    if (!ev.types.includes(t.type)) return false;
    if (t.type === "always") return true;
    if (t.type === "role") return t.value === role;
    if (t.type === "path") return paths.some((p) => globMatch(t.value, p));
    const need = topicWords(t.value);
    return need.length > 0 && need.every((w) => words.has(w));
  };
  const skip = new Set(exclude);
  const found = [];
  for (const m of activeVisible(db, repo)) {
    if (skip.has(m.id)) continue;
    const hits = m.triggers.filter(hit);
    if (!hits.length) continue;
    found.push({
      m,
      score: Math.max(...hits.map((t) => WEIGHT[t.type])) * m.importance,
      count: hits.length,
      repo: m.scope === "repo" ? 1 : 0,
      path: hits.some((t) => t.type === "path") ? 1 : 0,
    });
  }
  found.sort(
    (a, b) =>
      b.score - a.score || b.count - a.count || b.repo - a.repo || b.path - a.path ||
      String(b.m.updated ?? "").localeCompare(String(a.m.updated ?? "")) || b.m.id - a.m.id,
  );
  const shown = [];
  const cut = [];
  for (const { m } of found) {
    if (shown.length < ev.limit || (m.importance === 5 && shown.length < HARD_LIMIT)) shown.push(m);
    else cut.push(m);
  }
  const term = cut.length ? String(cut[0].keywords[0] ?? topicWords(cut[0].rule)[0] ?? "misc").replace(/"/g, "") : "";
  return { shown, total: found.length, cut: cut.length, term };
}

export function formatMemories({ shown, total, cut, term }) {
  if (!shown.length) return [];
  return [
    cut ? `Memories (${shown.length} of ${total}):` : "Memories:",
    ...shown.map(memoryLine),
    ...(cut ? [`+${cut} more: crew memory search "${term}"`] : []),
  ];
}

// For SubagentStart. Fail-soft: returns [] on any problem and never creates the DB.
export async function subagentMemories(cwd, role) {
  try {
    if (!sqliteVersionOk()) return [];
    const file = join(logDir(), "crew.db");
    if (!existsSync(file)) return [];
    const { openDb } = await import("./crew-db.mjs");
    const db = await openDb(file);
    try {
      db.exec("PRAGMA busy_timeout=300");
      const r = matchMemories(db, { repo: repoRoot(cwd), event: "subagent", role });
      const lines = formatMemories(r);
      try {
        touchMemories(db, r.shown.map((m) => m.id));
      } catch {
        // Usage counters only.
      }
      return lines;
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
