#!/usr/bin/env node
// Context notes: a small persistent notebook the lead and the user write to.
//
//   node scripts/crew-notes.mjs add [--scope repo|global] [--kind K] [--expires ISO|7d] [--source lead|user] <text...>
//   node scripts/crew-notes.mjs rm <id...>
//   node scripts/crew-notes.mjs edit <id> [--kind K] [--expires ISO|7d] <text...>
//   node scripts/crew-notes.mjs list [--all] [--json]
//   node scripts/crew-notes.mjs prune
//
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.

import { resolve } from "node:path";
import { KINDS, SCOPES, SOURCES, addNoteResult, listNotes, pruneNotes, removeNote, repoRoot, updateNote, CAP } from "./lib/notes.mjs";
import { openDb } from "./lib/crew-db.mjs";

const USAGE = `Usage: node scripts/crew-notes.mjs <command> [options]

Context notes: durable facts injected at session start (repo + global).

Commands:
  add <text...>         add a note (same text again only refreshes it)
  rm <id...>            remove notes
  edit <id> <text...>   change a note's text (or --kind / --expires)
  list                  notes for this repo and global
  prune                 delete expired notes and enforce the ${CAP} per scope cap

Options:
  --scope repo|global   add: where the note applies (default repo)
  --kind <kind>         ${KINDS.join(", ")} (default fact)
  --expires <when>      ISO date or relative (7d, 12h, 2w); default never
  --source lead|user    who writes it (default user)
  --all                 list: every repo, not only this one
  --json                list: print JSON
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

const VALUE_FLAGS = new Set(["--scope", "--kind", "--expires", "--source", "--cwd"]);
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
if (!["add", "rm", "edit", "list", "prune"].includes(cmd)) fail(`unknown command ${cmd} (see --help)`);
const text = pos.join(" ");
const ids = (list) => {
  if (!list.length) fail(`${cmd} needs a note id`);
  return list.map((s) => {
    const n = Number(String(s).replace(/^#/, ""));
    if (!Number.isInteger(n) || n < 1) fail(`invalid note id "${s}"`);
    return n;
  });
};

if (cmd === "add" && !text.trim()) fail("add needs the note text");
if (cmd === "edit" && pos.length < 2 && !opts.kind && !opts.expires) fail("edit needs an id and new text");
if (opts.scope && !SCOPES.includes(opts.scope)) fail(`scope must be one of: ${SCOPES.join(", ")}`);
if (opts.kind && !KINDS.includes(opts.kind)) fail(`kind must be one of: ${KINDS.join(", ")}`);
if (opts.source && !SOURCES.includes(opts.source)) fail(`source must be one of: ${SOURCES.join(", ")}`);

let db;
try {
  db = await openDb();
  const repo = repoRoot(opts.cwd ? resolve(opts.cwd) : process.cwd());

  if (cmd === "add") {
    const scope = opts.scope ?? "repo";
    const kind = opts.kind ?? "fact";
    const { id, existed } = addNoteResult(db, { text, scope, kind, source: opts.source ?? "user", expires: opts.expires, repo });
    pruneNotes(db, { repo });
    const kept = db.prepare("SELECT 1 FROM note WHERE id=?").get(id);
    if (!kept) fail(`note #${id} dropped by the ${CAP} note cap; remove older notes first`);
    console.log(`note #${id} ${existed ? "updated" : "added"} (${scope}, ${kind})`);
  } else if (cmd === "rm") {
    let missing = 0;
    for (const id of ids(pos)) {
      if (removeNote(db, id)) console.log(`note #${id} removed`);
      else {
        console.error(`crew-notes: note #${id} not found`);
        missing++;
      }
    }
    if (missing) process.exit(1);
  } else if (cmd === "edit") {
    const [id] = ids(pos.slice(0, 1));
    const newText = pos.slice(1).join(" ");
    if (!updateNote(db, id, { text: newText || undefined, kind: opts.kind, expires: opts.expires })) fail(`note #${id} not found`);
    console.log(`note #${id} edited`);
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
        console.log(`#${r.id} [${r.kind}/${r.scope}] ${r.text}  (${r.source}, ${String(r.updated ?? "").slice(0, 10)}, used ${r.hits}x${exp})${where}`);
      }
    }
  }
} catch (e) {
  if (e?.code === "NO_SQLITE") {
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
