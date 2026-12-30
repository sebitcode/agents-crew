#!/usr/bin/env node
// Todos: pending or half-finished work, shown at session start until done.
//
//   node scripts/crew-todo.mjs add "<text>" [--priority 1-5] [--due ISO|7d] [--scope repo|global] [--keywords a,b] [--category C] [--source lead|user]
//   node scripts/crew-todo.mjs done <id...>
//   node scripts/crew-todo.mjs start|block|reopen <id>
//   node scripts/crew-todo.mjs edit <id> [text] [--status S] [--priority 1-5] [--due ISO|7d|none] [--keywords a,b] [--category C]
//   node scripts/crew-todo.mjs rm <id...>
//   node scripts/crew-todo.mjs search <query...> [--json]
//   node scripts/crew-todo.mjs list [--all] [--done] [--json]
//
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.

import { resolve } from "node:path";
import { SCOPES, SOURCES, parseId, repoRoot } from "./lib/notes.mjs";
import { TODO_STATUSES, addTodo, listTodos, pruneTodos, removeTodo, searchTodos, setTodoStatus, todoLine, updateTodo } from "./lib/todos.mjs";
import { openDb } from "./lib/crew-db.mjs";
import { assertLogDir } from "./hooks/lib.mjs";

const USAGE = `Usage: node scripts/crew-todo.mjs <command> [options]

Todos: pending or half-finished work (repo + global). Ids: T3, #3 or 3.

Commands:
  add <text...>         add a todo (same text on an unfinished one only refreshes it)
  done <id...>          mark finished
  start <id>            status doing
  block <id>            status blocked
  reopen <id>           status open
  edit <id> [text...]   change text and/or --status --priority --due --keywords --category
  rm <id...>            remove
  search <query...>     todos matching words of the query, finished ones too
  list                  unfinished todos (default command)

Options:
  --priority 1-5        default 3 (5 highest)
  --due <when>          ISO date or relative (7d, 12h, 2w); edit: none clears it
  --status <s>          edit: ${TODO_STATUSES.join(", ")}
  --scope repo|global   add: where it applies (default repo); list: filter
  --keywords a,b,c      1-8 search keywords; default: taken from the text
  --category <slug>     shared with notes and memories
  --source lead|user    who writes it (default user)
  --all                 list: every repo, not only this one
  --done                list: finished todos only (kept 30 days)
  --json                list, search: print JSON
  --cwd <dir>           act as if run in <dir> (default: current directory)
  -h, --help            this help
  --                    end of flags; the rest is the text

Environment:
  AGENTS_CREW_LOG_DIR   folder with crew.db (default ~/.agents-crew)
  AGENTS_CREW_NOTES=off nothing is injected by the hooks
Needs Node 22.13+ (node:sqlite).`;

const fail = (msg) => {
  console.error(`crew-todo: ${msg}`);
  process.exit(1);
};

const argv = process.argv.slice(2);
const end = argv.indexOf("--");
if ((end < 0 ? argv : argv.slice(0, end)).some((a) => a === "--help" || a === "-h")) {
  console.log(USAGE);
  process.exit(0);
}

const VALUE_FLAGS = new Set(["--priority", "--due", "--status", "--scope", "--source", "--cwd", "--keywords", "--category"]);
const BOOL_FLAGS = new Set(["--all", "--done", "--json"]);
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

const STATUS_OF = { done: "done", start: "doing", block: "blocked", reopen: "open" };
const cmd = pos.shift() ?? "list";
if (!["add", "done", "start", "block", "reopen", "edit", "rm", "search", "list"].includes(cmd)) fail(`unknown command ${cmd} (see --help)`);
const text = pos.join(" ");
const ids = (list) => {
  if (!list.length) fail(`${cmd} needs a todo id`);
  return list.map((s) => parseId(s, "T") ?? fail(`invalid todo id "${s}"`));
};

if (cmd === "add" && !text.trim()) fail("add needs the todo text");
if (cmd === "edit" && pos.length < 2 && !["status", "priority", "due", "keywords", "category"].some((k) => opts[k])) fail("edit needs an id and new text or a flag");
if (cmd === "edit" && opts.scope) fail("edit cannot change the scope");
if (cmd === "search" && !text.trim()) fail("search needs a query");
if (opts.scope && !SCOPES.includes(opts.scope)) fail(`scope must be one of: ${SCOPES.join(", ")}`);
if (opts.status && !TODO_STATUSES.includes(opts.status)) fail(`status must be one of: ${TODO_STATUSES.join(", ")}`);
if (opts.source && !SOURCES.includes(opts.source)) fail(`source must be one of: ${SOURCES.join(", ")}`);

if (!["list", "search"].includes(cmd)) {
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

  if (cmd === "add") {
    pruneTodos(db);
    const scope = opts.scope ?? "repo";
    const { id, existed, category, categoryFrom } = addTodo(db, {
      text, scope, repo, source: opts.source ?? "user", priority: opts.priority, due: opts.due, keywords: opts.keywords, category: opts.category,
    });
    if (categoryFrom) console.log(`category "${categoryFrom}" → "${category}"`);
    console.log(`todo T${id} ${existed ? "updated" : "added"} (${scope})`);
  } else if (Object.hasOwn(STATUS_OF, cmd) || cmd === "rm") {
    const list = cmd === "done" || cmd === "rm" ? pos : pos.slice(0, 1);
    if (list.length !== pos.length) fail(`${cmd} takes one id`);
    let missing = 0;
    for (const id of ids(list)) {
      const ok = cmd === "rm" ? removeTodo(db, id) : setTodoStatus(db, id, STATUS_OF[cmd]);
      if (ok) console.log(`todo T${id} ${cmd === "rm" ? "removed" : STATUS_OF[cmd]}`);
      else {
        console.error(`crew-todo: todo T${id} not found`);
        missing++;
      }
    }
    if (missing) process.exitCode = 1;
  } else if (cmd === "edit") {
    const [id] = ids(pos.slice(0, 1));
    const newText = pos.slice(1).join(" ");
    const r = updateTodo(db, id, {
      text: newText || undefined, status: opts.status, priority: opts.priority, due: opts.due, keywords: opts.keywords, category: opts.category,
    });
    if (!r.ok) fail(`todo T${id} not found`);
    if (r.categoryFrom) console.log(`category "${r.categoryFrom}" → "${r.category}"`);
    console.log(`todo T${id} edited`);
  } else if (cmd === "search") {
    const rows = searchTodos(db, { repo, query: text, limit: 10 });
    if (opts.json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log("no matching todos");
    else for (const r of rows) console.log(todoLine(r).slice(2));
  } else {
    const rows = listTodos(db, { repo, all: !!opts.all, scope: opts.scope, done: !!opts.done });
    if (opts.json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log(opts.done ? "no finished todos" : "no pending todos");
    else {
      console.log(`Todos (${rows.length} ${opts.done ? "done" : "pending"})${opts.all ? "" : ` for ${repo} + global`}`);
      for (const r of rows) console.log(`${todoLine(r).slice(2)}${opts.all && r.scope === "repo" ? `  ${r.repo}` : ""}`);
    }
  }
} catch (e) {
  // A read says why and stops; a write failed.
  if (e?.code === "NO_SQLITE" && ["list", "search"].includes(cmd)) {
    console.log(e.message);
    process.exit(0);
  }
  const msg = String(e?.message ?? e).split("\n")[0];
  fail(/database is locked|busy/i.test(msg) ? "crew db busy, retry" : msg);
} finally {
  try {
    db?.close();
  } catch {
    // Ignore.
  }
}
