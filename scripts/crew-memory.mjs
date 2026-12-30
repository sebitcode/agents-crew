#!/usr/bin/env node
// Memories: rules that prevent mistakes and keep user preferences, injected when a trigger matches.
//
//   node scripts/crew-memory.mjs add "<rule>" --why "<reason>" --kind K (--session | --always | --topic a,b | --path glob,glob | --role a,b) [--importance 1-5] [--scope global] [--force]
//   node scripts/crew-memory.mjs edit <id> [rule] [--why R] [--kind K] [--session] [--always] [--topic a,b] [--path g] [--role a] [--importance 1-5]
//   node scripts/crew-memory.mjs supersede <old> <new>
//   node scripts/crew-memory.mjs rm <id...>
//   node scripts/crew-memory.mjs retire <id...>
//   node scripts/crew-memory.mjs restore <id...>
//   node scripts/crew-memory.mjs approve <id...> [--rev <rev>]
//   node scripts/crew-memory.mjs show <id...>
//   node scripts/crew-memory.mjs search <query...> [--all] [--json]
//   node scripts/crew-memory.mjs list [--all] [--retired] [--pending] [--json]
//
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.

import { resolve } from "node:path";
import { agentCatalog, assertLogDir } from "./hooks/lib.mjs";
import { SCOPES, SOURCES, parseId, repoRoot } from "./lib/notes.mjs";
import {
  ALWAYS_CAP, ALWAYS_CHARS, MEMORY_CAP, MEMORY_KINDS, addMemory, approveMemory, getMemory, listMemories, memoryLine, memoryRev, pruneMemories,
  removeMemoryResult, restoreMemory, retireMemory, searchMemories, supersede, triggerLabel, updateMemory,
} from "./lib/memories.mjs";
import { openDb } from "./lib/crew-db.mjs";

const USAGE = `Usage: node scripts/crew-memory.mjs <command> [options]

Memories: "when X, do or avoid Y". Injected only when a trigger matches. Ids: M3, #3 or 3.

Commands:
  add <rule...>         add a memory; needs --why, --kind and at least one trigger
  edit <id> [rule...]   change rule and/or flags; trigger flags replace ALL triggers
  supersede <old> <new> old memory is retired in favour of new (same scope and repo)
  rm <id...>            remove for good; an approved memory needs your own terminal (else retire it)
  retire <id...>        stop injecting, keep the row (no replacement)
  restore <id...>       bring back a retired memory (not one replaced by another); needs your own
                        terminal (Undo in the panel or dashboard covers only a discard just made there)
  approve <id...>       the user's approval of a pending memory, printed back (retire rejects it);
                        needs your own terminal, or use the panel or the dashboard Project tab
  show <id...>          full rule, why, triggers and state
  search <query...>     active memories matching words of the query, best first
  list                  active memories (default command)

Triggers (add, edit):
  --session             injected at every session start, lead only (dropped when --always is given too)
  --always              injected at every session start and into every subagent
  --topic a,b           words or phrases in the prompt (accents and case ignored)
  --path glob,glob      file paths in the prompt: *, **, ?; a glob without / matches the file name
  --role a,b            subagent roles (plugin or user-defined agents), e.g. crew-ui

Options:
  --why <reason>        why the rule exists (1-200 chars)
  --kind <kind>         ${MEMORY_KINDS.join(", ")}
  --importance 1-5      default 3; 5 may exceed the injection limits
  --scope repo|global   add: default repo for every kind; list: filter
  --force               add: even when a similar memory exists
  --keywords a,b,c      1-8 search keywords; default: taken from the rule
  --category <slug>     shared with notes and todos
  --source lead|user    who writes it (default: user in a terminal, lead without one); lead: add
                        waits for the user's approval, edit cannot change the rule, why or triggers
                        of a memory
  --all                 list: every repo, not only this one; search: every result, not the first 10
  --retired             list: superseded memories only
  --pending             list: memories waiting for approval only
  --rev <rev>           approve, one id: only if the memory still is the version list --json showed
  --json                list, search: print JSON
  --cwd <dir>           act as if run in <dir> (default: current directory)
  -h, --help            this help
  --                    end of flags; the rest is the rule

At most ${MEMORY_CAP} active memories per scope (global, and each repo), and ${ALWAYS_CAP} approved --session or --always ones
with ${ALWAYS_CHARS} characters of rule text visible in a repo (global + that repo); nothing is dropped to make room.

Environment:
  AGENTS_CREW_LOG_DIR   folder with crew.db (default ~/.agents-crew)
  AGENTS_CREW_NOTES=off nothing is injected by the hooks
Needs Node 22.13+ (node:sqlite).`;

const fail = (msg) => {
  console.error(`crew-memory: ${msg}`);
  process.exit(1);
};

const argv = process.argv.slice(2);
const end = argv.indexOf("--");
if ((end < 0 ? argv : argv.slice(0, end)).some((a) => a === "--help" || a === "-h")) {
  console.log(USAGE);
  process.exit(0);
}

const VALUE_FLAGS = new Set(["--why", "--kind", "--topic", "--path", "--role", "--importance", "--scope", "--source", "--cwd", "--keywords", "--category", "--rev"]);
const BOOL_FLAGS = new Set(["--always", "--session", "--force", "--all", "--retired", "--pending", "--json"]);
const LIST_FLAGS = new Set(["--topic", "--path", "--role"]); // may be repeated; comma separated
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
    const key = flag.slice(2);
    opts[key] = LIST_FLAGS.has(flag) && opts[key] ? `${opts[key]},${v}` : v;
  } else fail(`unknown flag ${flag} (see --help)`);
}

const cmd = pos.shift() ?? "list";
if (!["add", "edit", "supersede", "rm", "retire", "restore", "approve", "show", "search", "list"].includes(cmd)) fail(`unknown command ${cmd} (see --help)`);
const text = pos.join(" ");
const ids = (list) => {
  if (!list.length) fail(`${cmd} needs a memory id`);
  return list.map((s) => parseId(s, "M") ?? fail(`invalid memory id "${s}"`));
};

// undefined when no trigger flag was given.
function triggers() {
  if (!opts.always && !opts.session && !opts.topic && !opts.path && !opts.role) return undefined;
  const out = ["session", "always"].filter((type) => opts[type]).map((type) => ({ type }));
  for (const type of ["topic", "path", "role"]) {
    for (const value of String(opts[type] ?? "").split(",")) if (value.trim()) out.push({ type, value });
  }
  return out;
}

if (cmd === "add") {
  if (!text.trim()) fail("add needs the rule text");
  if (!opts.why) fail("add needs --why <reason>");
  if (!opts.kind) fail(`add needs --kind (${MEMORY_KINDS.join(", ")})`);
  if (!triggers()) fail("add needs a trigger: --session, --always, --topic, --path or --role");
}
if (cmd === "edit" && pos.length < 2 && !triggers() && !["why", "kind", "importance", "keywords", "category"].some((k) => opts[k])) fail("edit needs an id and a new rule or a flag");
if (cmd === "edit" && opts.scope) fail("edit cannot change the scope");
if (cmd === "supersede" && pos.length !== 2) fail("supersede needs <old> <new>");
if (cmd === "search" && !text.trim()) fail("search needs a query");
if (opts.rev && (cmd !== "approve" || pos.length !== 1)) fail("--rev goes with approve and one id");
if (opts.scope && !SCOPES.includes(opts.scope)) fail(`scope must be one of: ${SCOPES.join(", ")}`);
if (opts.kind && !MEMORY_KINDS.includes(opts.kind)) fail(`kind must be one of: ${MEMORY_KINDS.join(", ")}`);
if (opts.source && !SOURCES.includes(opts.source)) fail(`source must be one of: ${SOURCES.join(", ")}`);
if (opts.role) {
  const known = agentCatalog().roles; // disabled agents are valid
  for (const value of opts.role.split(",")) {
    const id = value.trim().toLowerCase().replace(/^agents-crew[:/]/, "");
    if (id && !known.has(id)) fail(`unknown role "${value.trim()}"; valid: ${[...known].sort().join(", ")}`);
  }
}

// "M7 [complaint ★5 repo] rule  (when: topic:deploy)  why: ..."
const fmt = (r) => {
  const retired = r.superseded_by == null ? "" : r.superseded_by ? `  [replaced by M${r.superseded_by}]` : "  [retired]";
  return `${memoryLine(r).slice(2)}  (when: ${r.triggers.map(triggerLabel).join(", ")})  why: ${r.why}${retired}`;
};

const state = (r) => {
  if (r.superseded_by) return `replaced by M${r.superseded_by}`;
  if (r.superseded_by === 0) return r.pending ? "retired (never approved)" : "retired";
  if (Date.parse(r.expires ?? "") < Date.now()) return "expired";
  return r.pending ? "waiting for approval" : "active";
};

const report = (r) => {
  if (r.categoryFrom) console.log(`category "${r.categoryFrom}" → "${r.category}"`);
  for (const w of r.warnings ?? []) {
    console.log(`warning: trigger ${w.trigger} has ${w.count} active memories; merge or narrow them. Similar:`);
    for (const s of w.similar) console.log(`  M${s.id} ${s.rule}`);
  }
};

// The user's approval only: an agent shell has no terminal. Restore puts a rule back into contexts too.
if ((cmd === "approve" || cmd === "restore") && !process.stdin.isTTY) {
  fail(`"${cmd}" needs a terminal (this shell has none, e.g. an agent shell). ${cmd === "restore" ? "Use Undo in the panel or dashboard right after a discard; else `crew memory restore <id>` in your own terminal." : "Use the panel or the dashboard Project tab."}`);
}
// Without a terminal an unnamed writer is the lead: its text waits for the user.
const source = opts.source ?? (process.stdin.isTTY ? "user" : "lead");

if (!["show", "search", "list"].includes(cmd)) {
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
    pruneMemories(db);
    const scope = opts.scope ?? "repo";
    const r = addMemory(db, {
      rule: text, why: opts.why, kind: opts.kind, triggers: triggers(), importance: opts.importance, scope, repo,
      keywords: opts.keywords, category: opts.category, source, force: !!opts.force,
    });
    console.log(`memory M${r.id} added (${scope}, ${opts.kind}/${r.category})${r.pending ? ", waiting for your approval" : ""}`);
    report(r);
  } else if (cmd === "edit") {
    const [id] = ids(pos.slice(0, 1));
    const rule = pos.slice(1).join(" ");
    const r = updateMemory(db, id, {
      rule: rule || undefined, why: opts.why, kind: opts.kind, triggers: triggers(), importance: opts.importance,
      keywords: opts.keywords, category: opts.category, source, repo,
    });
    if (!r.ok) fail(`memory M${id} not found`);
    console.log(`memory M${id} edited`);
    report(r);
  } else if (cmd === "supersede") {
    const [a, b] = ids(pos);
    supersede(db, a, b);
    console.log(`memory M${a} superseded by M${b}`);
  } else if (cmd === "rm") {
    let failed = 0;
    for (const id of ids(pos)) {
      // Permanent, so an approved one is the user's to remove. Retiring it can be undone.
      if (!process.stdin.isTTY && getMemory(db, id)?.pending === 0) {
        console.error(`crew-memory: memory M${id} is approved: "rm" needs a terminal (this shell has none, e.g. an agent shell). Use "retire M${id}": restore undoes it.`);
        failed++;
        continue;
      }
      const r = removeMemoryResult(db, id);
      if (!r.found) {
        console.error(`crew-memory: memory M${id} not found`);
        failed++;
        continue;
      }
      console.log(`memory M${id} removed`);
      if (r.orphaned.length) console.log(`${r.orphaned.map((n) => `M${n}`).join(", ")} stay retired (their replacement was removed)`);
    }
    if (failed) process.exitCode = 1;
  } else if (cmd === "retire" || cmd === "restore" || cmd === "approve") {
    for (const id of ids(pos)) {
      try {
        let wait = "";
        if (cmd === "retire") retireMemory(db, id);
        else if (cmd === "approve") {
          const r = approveMemory(db, id, { rev: opts.rev });
          wait = `\n  rule: ${r.rule}\n  why: ${r.why}\n  when: ${r.triggers.map(triggerLabel).join(", ")}`;
        } else if (restoreMemory(db, id).pending) wait = ", waiting for your approval";
        console.log(`memory M${id} ${cmd}d${wait}`);
      } catch (e) {
        if (e?.code !== "NOT_FOUND" && e?.code !== "CONFLICT") throw e;
        console.error(`crew-memory: ${e.message}`);
        process.exitCode = 1;
      }
    }
  } else if (cmd === "show") {
    for (const id of ids(pos)) {
      const r = getMemory(db, id);
      if (!r) {
        console.error(`crew-memory: memory M${id} not found`);
        process.exitCode = 1;
        continue;
      }
      console.log(`${memoryLine(r).slice(2)}\n  why: ${r.why}\n  when: ${r.triggers.map(triggerLabel).join(", ")}\n  state: ${state(r)}${r.scope === "repo" ? `\n  repo: ${r.repo}` : ""}`);
    }
  } else if (cmd === "search") {
    const found = searchMemories(db, { repo, query: text, limit: Infinity });
    const rows = opts.all ? found : found.slice(0, 10);
    if (opts.json) console.log(JSON.stringify(rows, null, 2));
    else if (!rows.length) console.log("no matching memories");
    else for (const r of rows) console.log(fmt(r));
    // stderr with --json, so stdout stays one JSON value.
    if (found.length > rows.length) (opts.json ? console.error : console.log)(`${found.length - rows.length} more, use --all`);
  } else {
    const rows = listMemories(db, { repo, all: !!opts.all, retired: !!opts.retired, pending: opts.pending || undefined, scope: opts.scope, kind: opts.kind });
    const what = [opts.retired && "retired", opts.pending && "pending"].filter(Boolean).join(" ");
    if (opts.json) console.log(JSON.stringify(rows.map((r) => ({ ...r, rev: memoryRev(r) })), null, 2));
    else if (!rows.length) console.log(`no ${what ? what + " " : ""}memories`);
    else {
      console.log(`Memories (${rows.length}${what ? " " + what : ""})${opts.all ? "" : ` for ${repo} + global`}`);
      for (const r of rows) console.log(`${fmt(r)}${opts.all && r.scope === "repo" ? `  ${r.repo}` : ""}`);
    }
  }
} catch (e) {
  // A read says why and stops; a write failed.
  if (e?.code === "NO_SQLITE" && ["show", "search", "list"].includes(cmd)) {
    console.log(e.message);
    process.exit(0);
  }
  // Keep every line: a similarity refusal lists the similar memories.
  const msg = String(e?.message ?? e);
  fail(/database is locked|busy/i.test(msg) ? "crew db busy, retry" : msg);
} finally {
  try {
    db?.close();
  } catch {
    // Ignore.
  }
}
