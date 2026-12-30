#!/usr/bin/env node
// Context notes: a small persistent notebook the lead and the user write to.
//
//   node scripts/crew-notes.mjs add [--scope repo|global] [--kind K] [--keywords a,b] [--category C] [--importance 1-5] [--expires ISO|7d] [--source lead|user] <text...>
//   node scripts/crew-notes.mjs rm <id...>
//   node scripts/crew-notes.mjs edit <id> [--kind K] [--keywords a,b] [--category C] [--importance 1-5] [--expires ISO|7d] [text...]
//   node scripts/crew-notes.mjs search <query...> [--json]
//   node scripts/crew-notes.mjs categories [--json]
//   node scripts/crew-notes.mjs list [--all] [--json]
//   node scripts/crew-notes.mjs prune
//
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.

import { resolve } from "node:path";
import { KINDS, MOVED_KINDS, SCOPES, SOURCES, addNoteResult, derivedTopics, extractKeywords, listCategories, listNotes, movedHint, normalizeKeywords, parseId, pruneNotes, removeNote, repoRoot, searchNotes, updateNoteResult, CAP } from "./lib/notes.mjs";
import { addTodo } from "./lib/todos.mjs";
import { addMemory } from "./lib/memories.mjs";
import { openDb } from "./lib/crew-db.mjs";
import { assertLogDir } from "./hooks/lib.mjs";

const USAGE = `Usage: node scripts/crew-notes.mjs <command> [options]

Context notes: durable facts injected at session start (repo + global). Pending work has its own
CLI (crew-todo.mjs), and so do rules and preferences (crew-memory.mjs). Ids: N3, #3 or 3.

Commands:
  add <text...>         add a note (same text again only refreshes it)
  rm <id...>            remove notes
  edit <id> [text...]   change a note: text and/or any flag (--kind --keywords --category --importance --expires)
  search <query...>     notes matching words of the query (keywords, text), best first
  categories            categories in use here, with counts
  list                  notes for this repo and global, most important first
  prune                 delete expired notes and enforce the ${CAP} per scope cap

Options:
  --scope repo|global   add: where the note applies (default repo)
  --kind <kind>         ${KINDS.join(", ")} (default fact). A fixed set.
                        add --kind todo stores a todo, and ${MOVED_KINDS.slice(1).join("|")}
                        stores a memory
  --keywords a,b,c      1-8 search keywords (lowercase a-z 0-9 . _ / -); default: taken from the text
  --category <slug>     free-form per repo, 2-24 chars (a-z 0-9 -), default general. A near-duplicate
                        of a category in use (tests/test) maps to the existing one
  --importance 1-5      5 critical, 3 useful (default), 1 minor. Re-rate any time with edit; ranking also
                        counts recent use (+1) and 60 days idle (-1)
  --expires <when>      ISO date or relative (7d, 12h, 2w); default never
  --source lead|user    who writes it (default user; a moved kind saved as a memory without a
                        terminal: lead, so it waits for your approval)
  --all                 list: every repo, not only this one
  --json                list, search, categories: print JSON
  --cwd <path>          repo to use (default current directory)
  -h, --help            show this help

Text is 1-300 characters. Secrets (keys, tokens, passwords) are rejected.
Environment:
  AGENTS_CREW_LOG_DIR   folder with crew.db (default ~/.agents-crew)
  AGENTS_CREW_NOTES=off no notes at session start
Needs Node 22.13+ (node:sqlite).`;

const fail = (msg) => {
  console.error(`crew-notes: ${msg}`);
  process.exit(1);
};

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const VALUE_FLAGS = new Set(["--scope", "--kind", "--expires", "--source", "--cwd", "--keywords", "--category", "--importance"]);
const BOOL_FLAGS = new Set(["--all", "--json"]);
const opts = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--") {
    pos.push(...argv.slice(i + 1));
    break;
  }
  if (!a.startsWith("--")) {
    pos.push(a);
    continue;
  }
  const eq = a.indexOf("=");
  const flag = eq > 0 ? a.slice(0, eq) : a;
  if (BOOL_FLAGS.has(flag)) {
    if (eq > 0) fail(`${flag} takes no value`);
    opts[flag.slice(2)] = true;
  } else if (VALUE_FLAGS.has(flag)) {
    const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (v === undefined || v === "") fail(`${flag} needs a value`);
    opts[flag.slice(2)] = v;
  } else fail(`unknown flag ${flag} (see --help)`);
}

const cmd = pos.shift() ?? "list";
if (!["add", "rm", "edit", "list", "prune", "search", "categories"].includes(cmd)) fail(`unknown command ${cmd} (see --help)`);
const text = pos.join(" ");
const ids = (list) => {
  if (!list.length) fail(`${cmd} needs a note id`);
  return list.map((s) => {
    const n = parseId(s, "N");
    if (n == null) fail(`invalid note id "${s}"`);
    return n;
  });
};

if (cmd === "add" && !text.trim()) fail("add needs the note text");
if (cmd === "edit" && pos.length < 2 && !["kind", "expires", "keywords", "category", "importance"].some((k) => opts[k])) fail("edit needs an id and new text or a flag");
if (cmd === "search" && !text.trim()) fail("search needs a query");
if (opts.scope && !SCOPES.includes(opts.scope)) fail(`scope must be one of: ${SCOPES.join(", ")}`);
if (opts.kind && MOVED_KINDS.includes(opts.kind) && cmd !== "add") fail(movedHint(opts.kind));
if (opts.kind && !KINDS.includes(opts.kind) && !MOVED_KINDS.includes(opts.kind)) fail(`kind must be one of: ${KINDS.join(", ")}`);
if (opts.source && !SOURCES.includes(opts.source)) fail(`source must be one of: ${SOURCES.join(", ")}`);

// "N<id> [kind/category ★importance] text  (kw: a, b)"; ★ is the effective importance.
const fmt = (r) => `N${r.id} [${r.kind}/${r.category} ★${r.effective_importance}] ${r.text}${r.keywords.length ? `  (kw: ${r.keywords.join(", ")})` : ""}`;

// `add` with a kind that moved out of the notes: store it in its new table and say which command to use.
function addMoved(db, repo, scope, kind) {
  const common = {
    scope, repo, source: opts.source ?? "user", keywords: opts.keywords, category: opts.category,
  };
  // A memory from a shell without a terminal waits for the user, as with crew-memory.
  const memorySource = opts.source ?? (process.stdin.isTTY ? "user" : "lead");
  if (kind === "todo") {
    const { id, existed } = addTodo(db, { ...common, text, priority: opts.importance, due: opts.expires });
    console.log(`todo T${id} ${existed ? "updated" : "added"} (${scope})`);
    console.log("hint: use crew-todo.mjs add (crew todo add) for pending work");
    return;
  }
  const words = normalizeKeywords(opts.keywords) ?? extractKeywords(text);
  const triggers = derivedTopics(words).map((value) => ({ type: "topic", value }));
  if (kind === "preference" || kind === "complaint" || !triggers.length) triggers.unshift({ type: "always" });
  try {
    const { id, pending } = addMemory(db, {
      ...common, source: memorySource, rule: text, why: "Added with crew-notes", kind, triggers, importance: opts.importance, expires: opts.expires, force: true,
    });
    console.log(`memory M${id} added (${scope}, ${kind})${pending ? ", waiting for your approval" : ""}`);
  } catch (e) {
    if (e?.code !== "DUPLICATE") throw e;
    console.log(`memory M${e.id} already stored${e.pending ? ", waiting for your approval" : ""}`);
  }
  console.log('hint: use crew-memory.mjs add "<rule>" --why "<reason>" (crew memory add)');
}

if (!["list", "search", "categories"].includes(cmd)) {
  try {
    assertLogDir();
  } catch (e) {
    fail(e.message);
  }
}

let db;
try {
  db = await openDb();
  const repo = repoRoot(opts.cwd ? resolve(opts.cwd) : process.cwd());

  if (cmd === "add" && MOVED_KINDS.includes(opts.kind)) {
    addMoved(db, repo, opts.scope ?? "repo", opts.kind);
  } else if (cmd === "add") {
    const scope = opts.scope ?? "repo";
    const kind = opts.kind ?? "fact";
    const { id, existed, category, categoryFrom } = addNoteResult(db, {
      text, scope, kind, source: opts.source ?? "user", expires: opts.expires, repo,
      keywords: opts.keywords, importance: opts.importance, category: opts.category,
    });
    if (categoryFrom) console.log(`category "${categoryFrom}" → "${category}"`);
    pruneNotes(db, { repo });
    const kept = db.prepare("SELECT 1 FROM note WHERE id=?").get(id);
    if (!kept) fail(`note N${id} dropped by the ${CAP} note cap; remove older notes first`);
    console.log(`note N${id} ${existed ? "updated" : "added"} (${scope}, ${kind}/${category})`);
  } else if (cmd === "rm") {
    let missing = 0;
    for (const id of ids(pos)) {
      if (removeNote(db, id)) console.log(`note N${id} removed`);
      else {
        console.error(`crew-notes: note N${id} not found`);
        missing++;
      }
    }
    if (missing) process.exit(1);
  } else if (cmd === "edit") {
    const [id] = ids(pos.slice(0, 1));
    const newText = pos.slice(1).join(" ");
    const r = updateNoteResult(db, id, {
      text: newText || undefined, kind: opts.kind, expires: opts.expires,
      keywords: opts.keywords, importance: opts.importance, category: opts.category,
    });
    if (!r.ok) fail(`note N${id} not found`);
    if (r.categoryFrom) console.log(`category "${r.categoryFrom}" → "${r.category}"`);
    console.log(`note N${id} edited`);
  } else if (cmd === "search") {
    const rows = searchNotes(db, { repo, query: text, limit: 10 });
    if (opts.json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log("no matching notes");
    else for (const r of rows) console.log(fmt(r));
  } else if (cmd === "categories") {
    const rows = listCategories(db, repo);
    if (opts.json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log("no categories yet");
    else console.log(rows.map((c) => `${c.category}(${c.count})`).join(", "));
  } else if (cmd === "prune") {
    const r = pruneNotes(db, opts.cwd ? { repo } : {});
    console.log(`pruned ${r.expired} expired, ${r.dropped} over cap`);
  } else {
    const rows = listNotes(db, { repo, all: !!opts.all, scope: opts.scope, kind: opts.kind });
    if (opts.json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log("no notes");
    else {
      console.log(`Context notes (${rows.length})${opts.all ? "" : ` for ${repo} + global`}`);
      for (const r of rows) {
        const where = opts.all && r.scope === "repo" ? ` ${r.repo}` : "";
        const exp = r.expires ? `, expires ${r.expires.slice(0, 10)}` : "";
        console.log(`${fmt(r)}  (${r.scope}, ${r.source}, ${String(r.updated ?? "").slice(0, 10)}, used ${r.hits}x${exp})${where}`);
      }
    }
  }
} catch (e) {
  // A read says why and stops; a write failed.
  if (e?.code === "NO_SQLITE" && ["list", "search", "categories"].includes(cmd)) {
    console.log(e.message);
    process.exit(0);
  }
  const msg = String(e?.message ?? e).split("\n")[0];
  fail(/locked|busy/i.test(msg) ? "crew db busy, retry" : msg);
} finally {
  try {
    db?.close();
  } catch {
    // Ignore.
  }
}
