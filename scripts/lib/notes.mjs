// Context notes: a small persistent notebook in the crew DB (table `note`, schema v6). Pending work
// lives in lib/todos.mjs and rules/preferences in lib/memories.mjs; this module also holds the helpers
// they share and the hook entry points.
// The lead and the user add durable facts; obsolete ones are removed; the relevant ones are
// injected at session start. No dependencies (node:sqlite, Node 22.13+, through crew-db.mjs).
// Callers pass an open DB from openDb(); every write runs in BEGIN IMMEDIATE with bound parameters.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { logDir, logPath } from "../hooks/lib.mjs";
import { repoTop } from "./safety.mjs";
import { joinBlocks, promptNoteBlocks } from "./inject.mjs";

// Kinds are a fixed set (they do not change between repos). Categories are free-form slugs per repo.
export const KINDS = ["decision", "command", "fact"];
export const MEMORY_KINDS = ["preference", "complaint", "convention", "gotcha"];
export const MOVED_KINDS = ["todo", ...MEMORY_KINDS]; // note kinds that have their own table since v6
export const SCOPES = ["repo", "global"];
export const SOURCES = ["lead", "user"];
export const MAX_TEXT = 300;
export const CAP = 40; // per repo and for global
export const DEFAULT_CONTEXT_CHARS = 4000; // about 1000 tokens of notes; memories and todos have their own limits
export const TODO_TEXT = 120; // chars of each todo shown at session start
export const DEFAULT_CONTEXT_NOTES = 12; // so that the characters are the limit for notes of normal length
export const DEFAULT_CATEGORY = "general";
export const DEFAULT_IMPORTANCE = 3;
export const MAX_KEYWORDS = 8;
export const NUDGE_EVERY = 15; // prompts
export const SHORT_PROMPT = 12; // chars: a shorter prompt gets matching memories only

// Kind weight for the keep score, and the order notes are injected in (index = priority).
const KIND_WEIGHT = { preference: 8, complaint: 8, gotcha: 6, convention: 5, decision: 4, todo: 4, command: 3, fact: 2 };
const KIND_ORDER = ["preference", "complaint", "gotcha", "convention", "decision", "todo", "command", "fact"];
const DAY_MS = 86_400_000;

export const nowIso = () => new Date().toISOString();

// Canonical repo key: nearest dir with .git found upward from cwd, else cwd. On win32 lower-case
// with forward slashes, so C:\Repo and c:/repo are the same repo.
export function repoRoot(cwd = process.cwd()) {
  return canonRepo(repoTop(String(cwd || process.cwd())));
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

// Characters that make text read differently from what the user saw: controls, bidi, zero-width, tags,
// blank-looking ones (BLANK) and other invisible ones. Kept, by the first pattern: ZWJ inside an emoji sequence, ZWNJ/ZWJ after a
// letter of a script that joins with them, one variation selector after a visible character, the flags of
// England, Scotland and Wales, and the visible Arabic and Syriac format signs.
const JOINING = ["Arabic", "Syriac", "Nko", "Mongolian", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala", "Myanmar", "Khmer"];
// Shown as blank space, yet neither whitespace nor default-ignorable: braille blank, Khitan filler,
// null notehead and the Egyptian full and half blanks.
const BLANK = "\\u2800\\u{16FE4}\\u{1D159}\\u{13441}\\u{13442}";
const SEEN = [
  /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/u.source,
  /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D(?=\p{Extended_Pictographic})/u.source,
  `(?<=[${JOINING.map((s) => `\\p{Script=${s}}`).join("")}])[\\u200C\\u200D]`,
  `(?<=[^\\s\\p{Default_Ignorable_Code_Point}\\p{Cc}\\p{Cf}${BLANK}])\\p{Variation_Selector}`,
  /[\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2]/u.source,
];
const UNSEEN = new RegExp(`(${SEEN.join("|")})|[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Default_Ignorable_Code_Point}${BLANK}]`, "gu");

// One line as the user can see it: for all stored text that is injected or shown.
// Repeated until nothing changes: a removal can leave spaces to collapse, or a kept character without what it leaned on.
export const cleanText = (value) => {
  let text = String(value ?? "");
  let before;
  do {
    before = text;
    text = text.replace(/\s+/g, " ").trim().replace(UNSEEN, (_, seen) => seen ?? "");
  } while (text !== before);
  return text;
};

const refuseUnseen = (text, label) => {
  if (cleanText(text) !== text) throw new RangeError(`${label} has control or invisible characters (ESC, bidi, zero-width, tags); remove them`);
};

// Trim and collapse whitespace; validate length, invisible characters and secrets. Throws RangeError.
export function normalizeText(value, { label = "note", max = MAX_TEXT } = {}) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) throw new RangeError(`${label} text is empty`);
  if (text.length > max) throw new RangeError(`${label} text is ${text.length} chars; max ${max}`);
  refuseUnseen(text, label);
  if (looksSecret(text)) throw new RangeError(`${label} looks like a secret; not stored`);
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

export function check(name, value, allowed) {
  if (!allowed.includes(value)) throw new RangeError(`${name} must be one of: ${allowed.join(", ")}`);
  return value;
}

// ---- keywords ----

const STOP = new Set(
  (
    "the and for with that this from have has had are was were not but you your can will would should could into onto over under then than them they their there here when where what which who how why use used using also just only any all each more most some such own same too very via per out off our its about after before because been being both does done even get got make made many may might much must need new now one other see set still take through while without yet " +
    "el la los las un una unos unas del al y o u en con por para que como pero sin sobre entre hasta desde esta este esto estos estas ese esa eso son ser fue era hay muy mas ya no si se su sus lo le les mi tu nos tambien cuando donde cual cuales porque aunque cada todo todos toda todas otro otra otros otras siempre nunca solo hacer tiene tienen debe deben puede pueden"
  ).split(/\s+/),
);
const FILE_EXT = "mjs|cjs|js|jsx|ts|tsx|json|md|py|sql|html|css|yml|yaml|sh|toml|db|env";

const plain = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// One keyword candidate: lowercase, invalid chars become "-". Null when it does not fit.
function kwForm(raw) {
  const k = plain(raw).replace(/[^a-z0-9._/-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return /^[a-z0-9._/-]{2,32}$/.test(k) ? k : null;
}

// Light singular form, used only to compare words.
export const stem = (w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

// Accent- and case-free words of a text.
export const splitWords = (text) => plain(text).split(/[^a-z0-9]+/).filter(Boolean);

// Short words that say nothing on their own. The tokenizer drops them by length; topics keep 2-letter
// words ("ui", "db"), so they need the list.
const SHORT_STOP = new Set("de of to in on at is it be as by or an if do so we me my up es ha he va te os".split(" "));

// The stemmed words a topic (or a search) needs: every word but stop words and single letters.
export const topicWords = (text) => splitWords(text).filter((w) => w.length > 1 && !STOP.has(w) && !SHORT_STOP.has(w)).map(stem);

// Names that plain word splitting destroys (c++, c#, f#, .net): each counts as one word in memory
// triggers. A text keeps its plain words too, so a "net" trigger still matches ".net".
// ".net" stands alone or follows asp, vb or ado; in "example.net" it is a domain, not .NET.
const SYMBOL_WORD = /(?<![a-z0-9_])[a-z](?:\+\+|#)(?![+#])|(?:(?<![a-z0-9_.-])|(?<=(?<![a-z0-9_.-])(?:asp|vb|ado)))\.net(?![a-z0-9_])/g;
// The words a memory topic (or search) needs; and every word a prompt or memory offers to match them.
export const triggerWords = (text) => [...(plain(text).match(SYMBOL_WORD) ?? []), ...topicWords(plain(text).replace(SYMBOL_WORD, " "))];
export const textWords = (text) => new Set([...splitWords(text).map(stem), ...(plain(text).match(SYMBOL_WORD) ?? [])]);

// Words too common to identify a subject, English and Spanish (accent-free).
const GENERIC = new Set(
  (
    "misc never always use uses used using run runs running test tests testing file files code make add added change changes new old work works check checks fix update updates keep create delete remove write read project repo need needs avoid prefer first thing things way task tasks error errors line lines name value data folder command commands script scripts " +
    "nunca siempre usar usa usas usado usando uso ejecutar ejecuta correr corre prueba pruebas probar archivo archivos fichero ficheros codigo haz hace agregar agrega anadir anade cambiar cambia cambio cambios nuevo nueva viejo trabajo trabajar revisar revisa arreglar corregir actualizar crear crea borrar borra eliminar elimina escribir leer proyecto repositorio necesita evitar evita preferir prefiere antes despues cosa cosas forma tarea tareas errores linea lineas nombre valor datos carpeta comando comandos favor"
  ).split(" ").map(stem),
);

// The keywords worth being a topic trigger. Only for triggers derived from keywords (migration,
// crew-notes compatibility): a topic the user typed is taken as given.
export const derivedTopics = (words) => [...new Set(words)].filter((w) => topicWords(w).some((x) => !GENERIC.has(x)));

// Ids as shown ("T3", "M3", "N3", "#3", "3"). null when invalid.
export function parseId(value, letter) {
  const m = new RegExp(`^(?:#|${letter})?(\\d+)$`, "i").exec(String(value).trim());
  const n = m ? Number(m[1]) : 0;
  return Number.isInteger(n) && n > 0 ? n : null;
}

// Tokens of a text: specials (backticked, path-like, file-like) and plain words (3+ chars, no stopwords,
// most frequent and longest first). Same tokenizer for notes and for search queries.
export function tokenize(text) {
  const src = String(text ?? "");
  const specials = [];
  const addSpecial = (raw) => {
    const k = kwForm(raw);
    if (k && !specials.includes(k)) specials.push(k);
  };
  for (const m of src.matchAll(/`([^`\n]+)`/g)) for (const piece of m[1].split(/\s+/)) addSpecial(piece);
  for (const m of src.matchAll(/(?:[\w.-]+\/)+[\w.-]+/g)) addSpecial(m[0]);
  for (const m of src.matchAll(new RegExp(`\\b[\\w-]+\\.(?:${FILE_EXT})\\b`, "gi"))) addSpecial(m[0]);
  const count = new Map();
  splitWords(src)
    .forEach((w, i) => {
      if (w.length < 3 || /^\d+$/.test(w) || STOP.has(w)) return;
      const c = count.get(w);
      if (c) c.n++;
      else count.set(w, { w, n: 1, i });
    });
  const words = [...count.values()].sort((a, b) => b.n - a.n || b.w.length - a.w.length || a.i - b.i).map((c) => c.w);
  return { specials, words };
}

// 1-8 keywords from a text: up to 3 specials, then top words up to 5.
export function extractKeywords(text) {
  const { specials, words } = tokenize(text);
  const out = specials.slice(0, 3);
  for (const w of words) {
    if (out.length >= 3 + 5 || out.length >= MAX_KEYWORDS) break;
    if (!out.includes(w) && kwForm(w) === w) out.push(w);
  }
  if (!out.length) out.push("misc");
  return out.slice(0, MAX_KEYWORDS);
}

// Validates a user-supplied list (array or "a,b,c"). Empty -> null. Invalid -> RangeError.
export function normalizeKeywords(value) {
  if (value == null) return null;
  const raw = (Array.isArray(value) ? value : String(value).split(",")).map((k) => String(k).trim());
  // Before lowercasing (some patterns need the case) and before any message that echoes a keyword.
  if (raw.some(looksSecret)) throw new RangeError("keyword looks like a secret; not stored");
  for (const k of raw) refuseUnseen(k.replace(/\s+/g, " "), "keyword");
  const items = raw.map((k) => k.toLowerCase()).filter(Boolean);
  if (!items.length) return null;
  const out = [];
  for (const k of items) {
    if (!/^[a-z0-9._/-]{2,32}$/.test(k)) throw new RangeError(`invalid keyword "${k}" (use 2-32 chars of a-z 0-9 . _ / -)`);
    if (!out.includes(k)) out.push(k);
  }
  if (out.length > MAX_KEYWORDS) throw new RangeError(`too many keywords (${out.length}); max ${MAX_KEYWORDS}`);
  return out;
}

export const kwList = (s) => (s ? String(s).split(",").filter(Boolean) : []);

export function parseImportance(value) {
  const n = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new RangeError("importance must be an integer from 1 to 5");
  return n;
}

// ---- categories: free-form slugs, reused when a new one is a near-duplicate ----

export function normalizeCategory(value) {
  const c = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9-]{2,24}$/.test(c)) throw new RangeError("category must be 2-24 chars of a-z 0-9 - (a short slug)");
  return c;
}

function editDistanceOne(a, b) {
  if (a === b) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return s.slice(i) === l.slice(i + 1);
}

const singular = (w) => (w.endsWith("ies") && w.length > 4 ? w.slice(0, -3) + "y" : w.endsWith("es") && w.length > 4 ? w.slice(0, -2) : w.endsWith("s") && w.length > 2 ? w.slice(0, -1) : w);

// Existing category (most used first) that `cat` duplicates: same singular/plural form, or edit
// distance 1 when both are 4+ chars (shorter slugs such as api/app stay apart).
function similarCategory(cat, existing) {
  for (const e of existing) {
    if (e === cat) return null;
  }
  for (const e of existing) {
    if (singular(e) === singular(cat)) return e;
    if (e.length >= 4 && cat.length >= 4 && editDistanceOne(e, cat)) return e;
  }
  return null;
}

// Categories in use for this repo plus global, across notes, unfinished todos and active memories
// (not expired): [{ category, count }], most used first.
export function listCategories(db, repo, { skip } = {}) {
  const not = skip?.size ? ` AND id NOT IN (${[...skip].map(Number).join(",")})` : ""; // preview only
  return db
    .prepare(
      `SELECT category, COUNT(*) AS n FROM (
          SELECT category FROM note WHERE (scope='global' OR (scope='repo' AND repo IS ?1)) AND (expires IS NULL OR expires >= ?2)${not}
          UNION ALL SELECT category FROM todo WHERE (scope='global' OR (scope='repo' AND repo IS ?1)) AND status<>'done'
          UNION ALL SELECT category FROM memory WHERE (scope='global' OR (scope='repo' AND repo IS ?1)) AND superseded_by IS NULL AND (expires IS NULL OR expires >= ?2)
        ) GROUP BY category ORDER BY n DESC, category`,
    )
    .all(repo ? canonRepo(repo) : null, nowIso())
    .map((r) => ({ category: cleanText(r.category), count: Number(r.n) }));
}

// Validates `value` and maps it to an existing near-duplicate. Returns { category, from } (from: the
// requested slug when it was mapped, else null).
export function resolveCategory(db, repo, value) {
  const cat = normalizeCategory(value);
  const existing = listCategories(db, repo).map((c) => c.category);
  const hit = similarCategory(cat, existing);
  return hit ? { category: hit, from: cat } : { category: cat, from: null };
}

// ---- importance ----

// Stored importance (the lead's rating) adjusted by use: touched or edited in the last 7 days +1,
// untouched for 60 days -1; clamped to 1-5.
export function effectiveImportance(row, now = Date.now()) {
  const base = Number(row.importance ?? DEFAULT_IMPORTANCE);
  const seen = [row.updated, row.last_used, row.created].filter(Boolean).sort().pop();
  const age = seen ? (now - Date.parse(seen)) / DAY_MS : Infinity;
  const recent = [row.updated, row.last_used].filter(Boolean).some((t) => (now - Date.parse(t)) / DAY_MS < 7);
  const adj = recent ? 1 : age >= 60 ? -1 : 0;
  return Math.max(1, Math.min(5, base + adj));
}

export function tx(db, fn) {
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

// Adds a note. Same normalised text in the same scope+repo: touches `updated`, merges keywords and
// keeps the higher importance instead. Keywords default to an extraction from the text, importance
// to 3, category to "general" (a near-duplicate of a category in use maps to it).
// Returns { id, existed, category, categoryFrom }.
export function addNoteResult(db, o = {}) {
  const scope = check("scope", o.scope ?? "repo", SCOPES);
  const kind = check("kind", o.kind ?? "fact", KINDS);
  const source = check("source", o.source ?? "user", SOURCES);
  const text = normalizeText(o.text);
  const expires = parseExpires(o.expires);
  const given = normalizeKeywords(o.keywords);
  const importance = o.importance != null ? parseImportance(o.importance) : null;
  const wantCat = o.category != null ? normalizeCategory(o.category) : null;
  let repo = null;
  if (scope === "repo") {
    if (!o.repo) throw new RangeError("repo scope needs a repo");
    repo = canonRepo(o.repo);
  }
  const now = nowIso();
  return tx(db, () => {
    const cat = wantCat ? resolveCategory(db, o.repo ?? null, wantCat) : null;
    const same = db
      .prepare("SELECT id, keywords, importance, category FROM note WHERE scope=? AND repo IS ? AND text=?")
      .get(scope, repo, text);
    if (same) {
      const merged = [...new Set([...kwList(same.keywords), ...(given ?? [])])].slice(0, MAX_KEYWORDS);
      const imp = Math.max(Number(same.importance ?? DEFAULT_IMPORTANCE), importance ?? 0);
      const category = cat?.category ?? same.category;
      db.prepare("UPDATE note SET updated=?, expires=COALESCE(?,expires), keywords=?, importance=?, category=? WHERE id=?").run(
        now,
        expires,
        (merged.length ? merged : extractKeywords(text)).join(","),
        imp,
        category,
        same.id,
      );
      return { id: Number(same.id), existed: true, category, categoryFrom: cat?.from ?? null };
    }
    const category = cat?.category ?? DEFAULT_CATEGORY;
    const r = db
      .prepare(
        "INSERT INTO note(scope,repo,kind,text,source,created,updated,hits,expires,keywords,importance,category) VALUES(?,?,?,?,?,?,?,0,?,?,?,?)",
      )
      .run(scope, repo, kind, text, source, now, now, expires, (given ?? extractKeywords(text)).join(","), importance ?? DEFAULT_IMPORTANCE, category);
    return { id: Number(r.lastInsertRowid), existed: false, category, categoryFrom: cat?.from ?? null };
  });
}

export const addNote = (db, o) => addNoteResult(db, o).id;

// Edits text, kind, expires, keywords, importance or category (any subset). Keywords replace the old
// ones; when the text changes and none are given, the old ones stay. Returns { ok, category, categoryFrom }.
export function updateNoteResult(db, id, o = {}) {
  if (MOVED_KINDS.includes(o.kind)) throw new RangeError(movedHint(o.kind));
  const nid = Number(id);
  if (!Number.isInteger(nid) || nid < 1) throw new RangeError("invalid note id");
  const text = o.text != null ? normalizeText(o.text) : null;
  const kind = o.kind != null ? check("kind", o.kind, KINDS) : null;
  const expires = o.expires != null ? parseExpires(o.expires) : null;
  const kws = normalizeKeywords(o.keywords);
  const importance = o.importance != null ? parseImportance(o.importance) : null;
  const wantCat = o.category != null ? normalizeCategory(o.category) : null;
  return tx(db, () => {
    const cur = db.prepare("SELECT id, scope, repo, keywords FROM note WHERE id=?").get(nid);
    if (!cur) return { ok: false };
    if (text != null) {
      const dup = db.prepare("SELECT id FROM note WHERE scope=? AND repo IS ? AND text=? AND id<>?").get(cur.scope, cur.repo, text, nid);
      if (dup) throw new RangeError(`same text already in note N${dup.id}`);
    }
    const cat = wantCat ? resolveCategory(db, cur.repo, wantCat) : null;
    const keywords = kws ? kws.join(",") : cur.keywords || (text != null ? extractKeywords(text).join(",") : null);
    db.prepare(
      "UPDATE note SET text=COALESCE(?,text), kind=COALESCE(?,kind), expires=COALESCE(?,expires), keywords=COALESCE(?,keywords), importance=COALESCE(?,importance), category=COALESCE(?,category), updated=? WHERE id=?",
    ).run(text, kind, expires, keywords, importance, cat?.category ?? null, nowIso(), nid);
    return { ok: true, category: cat?.category ?? null, categoryFrom: cat?.from ?? null };
  });
}

export const updateNote = (db, id, o) => updateNoteResult(db, id, o).ok;

export function removeNote(db, id) {
  const nid = Number(id);
  if (!Number.isInteger(nid) || nid < 1) throw new RangeError("invalid note id");
  return tx(db, () => Number(db.prepare("DELETE FROM note WHERE id=?").run(nid).changes) > 0);
}

const KIND_RANK = Object.fromEntries(KIND_ORDER.map((k, i) => [k, i]));
const kindRank = (k) => KIND_RANK[k] ?? KIND_ORDER.length;

const rowOut = (r, now) => ({
  ...r,
  id: Number(r.id),
  hits: Number(r.hits ?? 0),
  importance: Number(r.importance ?? DEFAULT_IMPORTANCE),
  effective_importance: effectiveImportance(r, now),
  keywords: kwList(r.keywords),
  text: cleanText(r.text),
});

// Context order: effective importance desc, kind priority, newest first.
const byContext = (a, b) =>
  b.effective_importance - a.effective_importance || kindRank(a.kind) - kindRank(b.kind) || String(b.updated ?? "").localeCompare(String(a.updated ?? "")) || b.id - a.id;

export const movedHint = (kind) =>
  kind === "todo" ? "kind todo is no longer a note: use crew-todo.mjs (crew todo)" : `kind ${kind} is no longer a note: use crew-memory.mjs (crew memory)`;

const COLS = "id, scope, repo, kind, text, source, created, updated, last_used, hits, expires, keywords, importance, category";

// Notes for this repo plus global ones (all: every repo too). Ordered like the injected context
// (effective importance, kind priority, newest). Does not bump hits. `importance` is the stored
// rating, `effective_importance` the one used for ranking; `keywords` is an array.
export function listNotes(db, { repo, scope, kind, all } = {}) {
  if (MOVED_KINDS.includes(kind)) throw new RangeError(movedHint(kind));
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
  const now = Date.now();
  const sql = `SELECT ${COLS} FROM note ${where.length ? "WHERE " + where.join(" AND ") : ""}`;
  return db.prepare(sql).all(...params).map((r) => rowOut(r, now)).sort(byContext);
}

// Keep score: importance (dominant) + kind weight + recency (0-3) + hits (0-5).
export function noteScore(row, now = Date.now()) {
  const seen = [row.updated, row.last_used].filter(Boolean).sort().pop();
  const age = seen ? (now - Date.parse(seen)) / DAY_MS : Infinity;
  const recency = age < 7 ? 3 : age < 30 ? 2 : age < 90 ? 1 : 0;
  return effectiveImportance(row, now) * 20 + (KIND_WEIGHT[row.kind] ?? 0) + recency + Math.min(Number(row.hits ?? 0), 5);
}

// Deletes expired notes, then enforces CAP per group (global, and each repo; only `repo` when given).
// Lowest score goes first, and lead notes always go before user notes. Notes with effective importance 5
// are never dropped (a group of them can exceed the cap). Rows of a moved kind (written by an older
// plugin, not yet swept into their table) are neither counted nor deleted. Returns { expired, dropped }.
export function pruneNotes(db, { repo, now = Date.now() } = {}) {
  const kept = `kind NOT IN (${MOVED_KINDS.map((k) => `'${k}'`).join(",")})`;
  return tx(db, () => {
    const expired = Number(db.prepare(`DELETE FROM note WHERE expires IS NOT NULL AND expires < ? AND ${kept}`).run(new Date(now).toISOString()).changes);
    const groups = [{ scope: "global", repo: null }];
    if (repo) groups.push({ scope: "repo", repo: canonRepo(repo) });
    else {
      for (const r of db.prepare("SELECT DISTINCT repo FROM note WHERE scope='repo'").all()) groups.push({ scope: "repo", repo: r.repo });
    }
    const del = db.prepare("DELETE FROM note WHERE id=?");
    let dropped = 0;
    for (const id of overCapNotes(db, groups, now)) {
      del.run(id);
      dropped++;
    }
    return { expired, dropped };
  });
}

// Ids of the notes a prune drops because a { scope, repo } group holds more than CAP. Reads only; expired
// notes must be deleted or filtered out before.
export function overCapNotes(db, groups, now = Date.now()) {
  const kept = `kind NOT IN (${MOVED_KINDS.map((k) => `'${k}'`).join(",")})`;
  const ids = [];
  for (const g of groups) {
    const rows = db
      .prepare(`SELECT id, kind, source, created, updated, last_used, hits, importance FROM note WHERE scope=? AND repo IS ? AND (expires IS NULL OR expires >= ?) AND ${kept}`)
      .all(g.scope, g.repo, new Date(now).toISOString());
    if (rows.length <= CAP) continue;
    const rank = (r) => [r.source === "user" ? 1 : 0, noteScore(r, now), String(r.updated ?? ""), Number(r.id)];
    const candidates = rows.filter((r) => effectiveImportance(r, now) < 5);
    candidates.sort((a, b) => {
      const x = rank(a);
      const y = rank(b);
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
      return 0;
    });
    ids.push(...candidates.slice(0, Math.min(candidates.length, rows.length - CAP)).map((r) => Number(r.id)));
  }
  return ids;
}

// Marks notes as used (last_used, hits) in one statement.
export function touchNotes(db, ids, now = nowIso()) {
  if (!ids.length) return;
  tx(db, () => db.prepare(`UPDATE note SET last_used=?, hits=COALESCE(hits,0)+1 WHERE id IN (${ids.map(() => "?").join(",")})`).run(now, ...ids));
}

const lineOf = (r) => cleanText(`- N${r.id} [${r.kind}/${r.category} ★${r.effective_importance}${r.scope === "global" ? " global" : ""}] ${r.text}`);

// Notes to inject for this repo: repo + global, not expired, effective importance then kind priority
// then newest first, filled until maxNotes or maxChars (a note that does not fit ends the list). Bumps
// last_used and hits of the shown notes in one statement. Returns { lines, count, shown, ids }.
export function contextNotes(db, repo, maxChars = DEFAULT_CONTEXT_CHARS, { touch = true, maxNotes = DEFAULT_CONTEXT_NOTES, skip } = {}) {
  const now = nowIso();
  const t = Date.now();
  const rows = db
    .prepare(`SELECT ${COLS} FROM note WHERE (scope='global' OR (scope='repo' AND repo IS ?)) AND (expires IS NULL OR expires >= ?)`)
    .all(repo ? canonRepo(repo) : null, now)
    .map((r) => rowOut(r, t))
    .filter((r) => !skip?.has(Number(r.id)))
    .sort(byContext);
  const picked = new Set();
  let used = 0;
  for (const r of rows) {
    if (picked.size >= maxNotes) break;
    const cost = lineOf(r).length + (picked.size ? 1 : 0);
    if (used + cost > maxChars) break;
    picked.add(r);
    used += cost;
  }
  const shown = rows.filter((r) => picked.has(r));
  const ids = shown.map((r) => r.id);
  if (touch) touchNotes(db, ids, now);
  return { lines: shown.map(lineOf), count: rows.length, shown: shown.length, ids };
}

// Notes that match a free-text query (prompt, words, paths): repo + global, not expired. Score =
// 3 per keyword hit + 1 per text-word hit + effective importance + small recency (0-1); ties by hit
// count, then newest. Only notes with at least one hit. Returns rows with `score` and `matched`.
export function searchNotes(db, { repo, query, limit = 10, skip } = {}) {
  const q = tokenize(query);
  const terms = [...new Set([...q.specials, ...q.words].map(stem))];
  if (!terms.length) return [];
  const t = Date.now();
  const rows = db
    .prepare(`SELECT ${COLS} FROM note WHERE (scope='global' OR (scope='repo' AND repo IS ?)) AND (expires IS NULL OR expires >= ?)`)
    .all(repo ? canonRepo(repo) : null, nowIso());
  const out = [];
  for (const r of rows) {
    if (skip?.has(Number(r.id))) continue; // preview only: notes a session start would have pruned
    const kw = new Set(kwList(r.keywords).map(stem));
    const tk = tokenize(r.text);
    const tw = new Set([...tk.specials, ...tk.words].map(stem));
    let kwHits = 0;
    let textHits = 0;
    for (const w of terms) {
      if (kw.has(w)) kwHits++;
      if (tw.has(w)) textHits++;
    }
    if (!kwHits && !textHits) continue;
    const o = rowOut(r, t);
    const seen = [r.updated, r.last_used].filter(Boolean).sort().pop();
    const age = seen ? (t - Date.parse(seen)) / DAY_MS : Infinity;
    const recency = age < 7 ? 1 : age < 30 ? 0.5 : 0;
    out.push({ ...o, matched: kwHits + textHits, score: 3 * kwHits + textHits + o.effective_importance + recency });
  }
  out.sort((a, b) => b.score - a.score || b.matched - a.matched || b.id - a.id);
  return out.slice(0, Math.max(1, limit));
}

// ---- per-session state for the prompt hook (ids already injected, prompt counter, nudge timing) ----

const STATE_TTL_MS = 7 * DAY_MS;
const stateDir = () => join(logDir(), "notes-state");
const stateName = (session) => String(session || "default").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "default";

export function readNoteState(session) {
  // injected: note ids, memories: memory ids (absent in older state files).
  const fresh = { injected: [], memories: [], prompts: 0, nudgeAt: null, changeSeen: null, changeAt: 0, mark: nowIso() };
  try {
    const st = JSON.parse(readFileSync(join(stateDir(), stateName(session) + ".json"), "utf8"));
    return { ...fresh, ...st, injected: Array.isArray(st.injected) ? st.injected : [], memories: Array.isArray(st.memories) ? st.memories : [] };
  } catch {
    return fresh;
  }
}

// Notes and memories left out of the session context after all (size limit): a prompt may still inject them.
export function forgetInjected(session, ids, memoryIds = []) {
  if (!session || (!ids.length && !memoryIds.length)) return;
  const st = readNoteState(session);
  st.injected = st.injected.filter((id) => !ids.includes(id));
  st.memories = st.memories.filter((id) => !memoryIds.includes(id));
  writeNoteState(session, st);
}

// After /clear or compaction the injected text may be gone from context: allow it again.
export function resetInjected(session) {
  if (!session || !existsSync(join(stateDir(), stateName(session) + ".json"))) return;
  const st = readNoteState(session);
  st.injected = [];
  st.memories = [];
  writeNoteState(session, st);
}

// Writes the state; the first write of a session also deletes state files older than 7 days.
export function writeNoteState(session, st) {
  try {
    const dir = stateDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, stateName(session) + ".json");
    const isNew = !existsSync(file);
    writeFileSync(file, JSON.stringify(st));
    if (isNew) {
      for (const n of readdirSync(dir)) {
        try {
          const p = join(dir, n);
          if (Date.now() - statSync(p).mtimeMs > STATE_TTL_MS) unlinkSync(p);
        } catch {
          // Ignore.
        }
      }
    }
  } catch {
    // Fail soft.
  }
}

// ---- context-pressure reminder (needs no notes DB) ----

export const COMPACT_THRESHOLD = 150000;
export const COMPACT_STEP = 150000;
const TAIL_BYTES = 262144;

// Context size (input + cache read + cache creation tokens) of the last assistant entry with usage,
// read from the last ~256 KB of a transcript JSONL. null when missing or unparsable.
export function contextTokens(transcriptPath) {
  let fd;
  try {
    if (!transcriptPath || typeof transcriptPath !== "string") return null;
    fd = openSync(transcriptPath, "r");
    const size = statSync(transcriptPath).size;
    const len = Math.min(size, TAIL_BYTES);
    if (!len) return null;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n");
    if (size > len) lines.shift(); // first line is cut
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"')) continue;
      try {
        const e = JSON.parse(lines[i]);
        const u = e?.message?.usage;
        if (!u || (e.type && e.type !== "assistant")) continue;
        const n = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
        if (n > 0) return n;
      } catch {
        // Skip a bad line.
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore.
      }
    }
  }
}

// For UserPromptSubmit. Fail-soft. Returns the reminder when the context is at or above the threshold
// and above the session's next mark (then moves the mark to size + step), else "".
export function pressureNudge({ session, transcriptPath, threshold = COMPACT_THRESHOLD, step = COMPACT_STEP } = {}) {
  try {
    const size = contextTokens(transcriptPath);
    if (size == null || size < threshold) return "";
    const st = readNoteState(session);
    if (size <= (Number(st.pressureNext) || 0)) return "";
    st.pressureNext = size + step;
    writeNoteState(session, st);
    return `Context large (~${Math.round(size / 1000)}k tokens), compaction may come soon: record now what is worth keeping: unfinished work in todos, user corrections and preferences in memories, durable facts and decisions in notes (silent; at most 5 changes in all, and no more than 2 of them new memories, usually none; in doubt, do not save a memory).`;
  } catch {
    return "";
  }
}

// After compaction (SessionStart source "compact"): the pressure mark starts over.
export function resetPressure(session) {
  try {
    const st = readNoteState(session);
    st.pressureNext = 0;
    writeNoteState(session, st);
  } catch {
    // Ignore.
  }
}

// Crew dispatches of this session logged after `sinceIso`; reads only the tail of the JSONL log.
function dispatchesSince(session, sinceIso) {
  try {
    const file = logPath();
    const size = statSync(file).size;
    const len = Math.min(size, 131072);
    const buf = Buffer.alloc(len);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
    let n = 0;
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes('"dispatch"')) continue;
      try {
        const e = JSON.parse(line);
        if (e.event === "dispatch" && e.session_id === session && String(e.ts) > sinceIso) n++;
      } catch {
        // Partial first line or junk.
      }
    }
    return n;
  } catch {
    return 0;
  }
}

export const NUDGE_TEXT =
  "Memory check: unfinished work -> todo (mark finished ones done); a user correction or a verified costly mistake -> memory (edit an existing one first, usually add none); decision, command or fact -> note (with keywords/category/importance). Remove wrong or stale ones. Silent, max 3 changes.";

// What a prompt adds, read from the DB. No writes. st: ids already injected in this session.
// skip: note ids to leave out (preview only).
// Returns { short, matched (memories), found (notes), rest (notes that matched but did not fit) }.
export function readPrompt(db, repo, prompt, st, mem, { skip } = {}) {
  const short = String(prompt ?? "").trim().length < SHORT_PROMPT;
  const matched = mem.matchMemories(db, { repo, event: "prompt", prompt, exclude: st.memories });
  let found = [];
  let rest = [];
  if (!short) {
    // The ids already injected must not fill the limit: a session start injects more of them than it.
    const hits = searchNotes(db, { repo, query: prompt, limit: 8 + st.injected.length, skip });
    const fresh = hits.filter((n) => !st.injected.includes(n.id)).slice(0, 8);
    const room = Math.max(0, 3 - matched.shown.length);
    found = fresh.slice(0, room);
    rest = fresh.slice(room);
  }
  return { short, matched, found, rest };
}

// For UserPromptSubmit. Fail-soft: never throws, returns [] when there is nothing to say. Needs an
// existing DB (never creates one). Adds the matching memories not yet injected in this session, then
// relevant notes not yet injected to fill up to 3 entries in total, and a
// maintenance nudge at most once every NUDGE_EVERY prompts when crew dispatches happened or
// NUDGE_EVERY prompts passed without a note change. Returns blocks (lib/inject.mjs) for additionalContext.
// A prompt under SHORT_PROMPT chars gets the memories only and does not count as a prompt.
export async function promptBlocks({ cwd, session, prompt } = {}) {
  try {
    if (!sqliteVersionOk()) return [];
    const file = join(logDir(), "crew.db");
    if (!existsSync(file)) return [];
    const short = String(prompt ?? "").trim().length < SHORT_PROMPT;
    const st = readNoteState(session);
    if (!short) st.prompts++;
    let changed = !short;
    const { openDb, HOOK_BUSY_MS } = await import("./crew-db.mjs");
    const db = await openDb(file, { busyTimeout: HOOK_BUSY_MS });
    let memoryLines = [];
    let notes = [];
    let nudge = "";
    try {
      db.exec("PRAGMA busy_timeout=300");
      const repo = repoRoot(cwd);
      const mem = await import("./memories.mjs");
      const { matched, found } = readPrompt(db, repo, prompt, st, mem);
      if (matched.shown.length) {
        const ids = matched.shown.map((m) => m.id);
        memoryLines = mem.formatMemories(matched);
        st.memories.push(...ids);
        changed = true;
        soft(() => mem.touchMemories(db, ids));
      }
      if (!short) {
        if (found.length) {
          notes = found;
          st.injected.push(...found.map((n) => n.id));
          soft(() => touchNotes(db, found.map((n) => n.id)));
        }
        const sig = db
          .prepare(
            `SELECT MAX(updated) AS m, COUNT(*) AS c FROM (${["note", "todo", "memory"]
              .map((t) => `SELECT updated FROM ${t} WHERE scope='global' OR (scope='repo' AND repo IS ?1)`)
              .join(" UNION ALL ")})`,
          )
          .get(repo);
        const signature = `${sig.m ?? ""}|${sig.c}`;
        if (signature !== st.changeSeen) {
          st.changeSeen = signature;
          st.changeAt = st.prompts;
          st.mark = nowIso();
        }
        if ((st.nudgeAt == null || st.prompts - st.nudgeAt >= NUDGE_EVERY) && (st.prompts - st.changeAt >= NUDGE_EVERY || dispatchesSince(session, st.mark) > 0)) {
          nudge = NUDGE_TEXT;
          st.nudgeAt = st.prompts;
          st.mark = nowIso();
        }
      }
    } finally {
      try {
        db.close();
      } catch {
        // Ignore.
      }
    }
    if (changed) writeNoteState(session, st);
    return promptNoteBlocks({ memoryLines, notes, nudge });
  } catch {
    return [];
  }
}

// The same as one text, "" when there is nothing to say.
export const promptNotes = async (input) => joinBlocks(await promptBlocks(input));

// Housekeeping and usage counters: a locked DB must not discard what was read.
function soft(fn) {
  try {
    fn();
  } catch {
    // Done on a later run.
  }
}

export function sqliteVersionOk() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

// Session start line after a compaction.
export const COMPACT_LINE = "Context was just compacted. Before continuing, save from the summary above: unfinished work into todos, user corrections and preferences into memories (max 2 new, in doubt none), durable facts and decisions into notes (silent, max 5 changes in all).";

export const emptySessionNotes = () => ({ state: "on", count: 0, shown: 0, lines: [], todos: { count: 0, lines: [] }, memories: { count: 0, lines: [], pending: 0 } });

// The counts and categories of a session start: what its status summary and store rules need. No writes.
// skip: note ids to leave out (notes a prune drops).
export async function readSessionSummary(db, repo, { skip } = {}) {
  const mem = await import("./memories.mjs");
  const td = await import("./todos.mjs");
  const count = db
    .prepare("SELECT id FROM note WHERE (scope='global' OR (scope='repo' AND repo IS ?)) AND (expires IS NULL OR expires >= ?)")
    .all(repo ? canonRepo(repo) : null, nowIso())
    .filter((r) => !skip?.has(Number(r.id))).length;
  const categories = listCategories(db, repo, { skip }).slice(0, 10).map((x) => cleanText(`${x.category}(${x.count})`));
  return { state: "on", count, categories, todos: { count: td.pendingTodos(db, repo).length }, memories: { count: mem.countMemories(db, repo), pending: mem.countPending(db, repo) } };
}

// What session start shows, read from the DB. No writes. skip: note ids to leave out (preview only).
export async function readSessionNotes(db, repo, maxChars = DEFAULT_CONTEXT_CHARS, { skip } = {}) {
  const mem = await import("./memories.mjs");
  const td = await import("./todos.mjs");
  const summary = await readSessionSummary(db, repo, { skip });
  const matched = mem.matchMemories(db, { repo, event: "session" });
  const memories = { ...summary.memories, lines: mem.formatMemories(matched), shown: matched.shown, cutIds: matched.cutIds };
  const pending = td.pendingTodos(db, repo);
  const first = pending.slice(0, td.SESSION_TODOS);
  const long = first.some((r) => r.text.length > TODO_TEXT);
  const short = (r) => (r.text.length > TODO_TEXT ? { ...r, text: `${r.text.slice(0, TODO_TEXT - 3).trimEnd()}...` } : r);
  const header = `TODO (${first.length} of ${pending.length} pending${long ? "; full text: crew todo list" : ""}):`;
  const todos = { count: pending.length, lines: first.length ? [header, ...first.map((r) => td.todoLine(short(r)))] : [], shown: first, cut: pending.slice(first.length) };
  const c = contextNotes(db, repo, maxChars, { touch: false, skip });
  return { ...summary, shown: c.shown, lines: c.lines, ids: c.ids, todos, memories };
}

// read(db, repo) for a session start hook. Fail-soft: never throws. Does not create the DB: with no DB file
// there is nothing to show. Returns its result, { state: "unsupported" } or null.
async function atSessionStart(cwd, read) {
  try {
    if (!sqliteVersionOk()) return { state: "unsupported" };
    const file = join(logDir(), "crew.db");
    try {
      if (!statSync(file).isFile()) return null;
    } catch {
      return emptySessionNotes();
    }
    const { openDb, HOOK_BUSY_MS } = await import("./crew-db.mjs");
    const db = await openDb(file, { busyTimeout: HOOK_BUSY_MS });
    try {
      db.exec("PRAGMA busy_timeout=300");
      return await read(db, repoRoot(cwd));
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

// For session-start.mjs. Writes nothing: session-data.mjs runs at the same time and does the writes.
// Returns { state: "on", count, categories, todos: { count }, memories: { count, pending } }.
export const sessionSummary = (cwd) =>
  atSessionStart(cwd, (db, repo) => readSessionSummary(db, repo, { skip: new Set(overCapNotes(db, [{ scope: "global", repo: null }, { scope: "repo", repo }])) }));

// For session-data.mjs: prunes, reads, counts the uses and records the injected ids of the session.
// Returns the summary plus { shown, lines, ids } for the notes and { lines, shown } for todos and memories.
// Each has its own budget, so none takes another's room: memories ALWAYS_CAP and ALWAYS_CHARS, todos
// SESSION_TODOS lines of TODO_TEXT chars, notes maxChars.
export const sessionNotes = (cwd, maxChars = DEFAULT_CONTEXT_CHARS, session) =>
  atSessionStart(cwd, async (db, repo) => {
    const mem = await import("./memories.mjs");
    const td = await import("./todos.mjs");
    soft(() => pruneNotes(db, { repo }));
    soft(() => td.pruneTodos(db));
    soft(() => mem.pruneMemories(db));
    const found = await readSessionNotes(db, repo, maxChars);
    const memoryIds = found.memories.shown.map((m) => m.id);
    soft(() => mem.touchMemories(db, memoryIds));
    soft(() => touchNotes(db, found.ids));
    if (session && (found.ids.length || memoryIds.length)) {
      const st = readNoteState(session);
      st.injected = [...new Set([...st.injected, ...found.ids])];
      st.memories = [...new Set([...st.memories, ...memoryIds])];
      writeNoteState(session, st);
    }
    return found;
  });
