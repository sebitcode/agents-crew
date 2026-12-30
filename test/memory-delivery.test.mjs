// How memories reach the agents (always cap, subagents, prompts, cut lines, topics) and the user's
// approval of the ones the lead saves.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { REPO, crewEnv, repoUrl, rmTemp, runHook, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS = await sqliteAvailable();
const skip = HAS ? false : "node:sqlite missing";

// Nothing here may reach the real ~/.agents-crew or Claude config.
process.env.AGENTS_CREW_LOG_DIR = tempDir("md-self-log-");
process.env.CLAUDE_CONFIG_DIR = tempDir("md-self-claude-");

const mem = await import(repoUrl("scripts/lib/memories.mjs"));
const notes = await import(repoUrl("scripts/lib/notes.mjs"));
const todos = await import(repoUrl("scripts/lib/todos.mjs"));
const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));

const CLI = join(REPO, "scripts", "crew-memory.mjs");
const dirs = [process.env.AGENTS_CREW_LOG_DIR, process.env.CLAUDE_CONFIG_DIR];
const open = [];

after(() => {
  for (const d of open) {
    try {
      d.close();
    } catch {
      // Already closed.
    }
  }
  for (const d of dirs) rmTemp(d);
});

function tmp(prefix) {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
}
function mkRepo() {
  const d = tmp("md-repo-");
  mkdirSync(join(d, ".git"));
  return d;
}
async function openAt(file) {
  const d = await crewDb.openDb(file);
  open.push(d);
  return d;
}
async function mkDb() {
  const dir = tmp("md-db-");
  const file = join(dir, "crew.db");
  return { db: await openAt(file), dir, file };
}

const env = (dir, extra) => crewEnv(dir, { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, ...extra });
const run = (script, dir, args) => spawnSync(process.execPath, [join(REPO, "scripts", script), ...args], { env: env(dir), encoding: "utf8", timeout: 20000 });
const cli = (dir, args) => run("crew-memory.mjs", dir, args);
// The same CLI as the user runs it, in a terminal.
const ttyCli = (dir, args) =>
  spawnSync(process.execPath, ["--import", "data:text/javascript,process.stdin.isTTY=true", CLI, ...args], { env: env(dir), encoding: "utf8", timeout: 20000 });
// approveMemory on the crew.db of a CLI test.
async function approveIn(dir, id, opts) {
  const db = await openAt(join(dir, "crew.db"));
  try {
    return mem.approveMemory(db, id, opts);
  } finally {
    db.close();
  }
}
const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext ?? "";
function hook(dir, name, input) {
  const r = runHook(name, input, env(dir));
  assert.equal(r.status, 0, r.stderr);
  return r;
}
// The two SessionStart outputs: the protocol and rules, then the stored data.
const startParts = (dir, input) => ["session-start.mjs", "session-data.mjs"].map((name) => ctxOf(hook(dir, name, input)));
const startCtx = (dir, input) => startParts(dir, input).join("\n");

const ALWAYS = [{ type: "always" }];
const topic = (value) => ({ type: "topic", value });
const roleT = (value) => ({ type: "role", value });
const pathT = (value) => ({ type: "path", value });
let seq = 0;
const word = (n) => `yy${[...String(n)].map((c) => "abcdefghij"[c]).join("")}k`;
const uniq = () => {
  const n = ++seq;
  return `${word(n)}x ${word(n)}y ${word(n)}z`;
};
const add = (db, repo, o = {}) => mem.addMemory(db, { repo, kind: "gotcha", rule: uniq(), why: "it broke once", triggers: ALWAYS, force: true, ...o }).id;
const ids = (r) => r.shown.map((m) => m.id);
const match = (db, repo, prompt) => mem.matchMemories(db, { repo, event: "prompt", prompt });
const full = /max 20\. Merge some \(edit\), retire one, or use a topic\/path trigger instead/;

// ---- subagents ----

test("subagent gets role memories first, then every always one, without duplicates", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const always = [add(db, repo), add(db, repo, { scope: "global" })];
  const both = add(db, repo, { triggers: [{ type: "always" }, roleT("crew-ui")] });
  const roles = [];
  for (let i = 0; i < 7; i++) roles.push(add(db, repo, { triggers: [roleT("crew-ui")] }));
  add(db, mkRepo()); // another repo
  add(db, repo, { triggers: [topic("deploy")] });
  const get = (role) => mem.matchMemories(db, { repo, event: "subagent", role });
  const r = get("crew-ui");
  assert.deepEqual(ids(r).slice(0, 6), [both, ...roles.slice(2).reverse()]);
  assert.deepEqual(ids(r).slice(6).sort(), always.slice().sort());
  assert.equal(new Set(ids(r)).size, ids(r).length);
  assert.deepEqual([r.total, r.cut], [10, 2]);
  assert.deepEqual(ids(get("crew-scout")).sort(), [...always, both].sort(), "a role with no memory still gets always");
  for (let i = 0; i < 9; i++) add(db, repo, { importance: 5, triggers: [roleT("crew-ui")] });
  const five = get("crew-ui");
  assert.equal(five.shown.filter((m) => !m.triggers.some((t) => t.type === "always")).length, 8);
  assert.equal(five.shown.length, 11);
  db.close();
  const out = ctxOf(hook(dir, "subagent-start.mjs", { session_id: "s", agent_type: "agents-crew:crew-scout", cwd: repo }));
  for (const id of [...always, both]) assert.match(out, new RegExp(`- M${id} `));
});

// ---- the always cap ----

test("always cap 20: add, approve, restore and edit are refused; global checks the fullest repo", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const other = mkRepo();
  assert.equal(mem.ALWAYS_CAP, 20);
  const retired = add(db, repo);
  mem.retireMemory(db, retired);
  const waiting = add(db, repo, { source: "lead" });
  const plain = add(db, repo, { triggers: [topic("deploy")] });
  for (let i = 0; i < 17; i++) add(db, repo);
  for (let i = 0; i < 2; i++) add(db, repo, { scope: "global" });
  add(db, other);
  // repo is at 17 + 2 = 19: one more fits.
  add(db, repo);
  assert.throws(() => add(db, repo), full);
  assert.throws(() => add(db, repo, { scope: "global" }), full, "global + the repo with the most");
  assert.ok(add(db, other), "the other repo has room");
  assert.throws(() => mem.approveMemory(db, waiting), full);
  assert.throws(() => mem.restoreMemory(db, retired), full);
  assert.throws(() => mem.updateMemory(db, plain, { triggers: ALWAYS }), full);
  assert.equal(mem.getMemory(db, waiting).pending, 1);
  assert.equal(mem.getMemory(db, retired).superseded_by, 0);
  assert.deepEqual(mem.getMemory(db, plain).triggers, [topic("deploy")]);
  // Editing one that already is `always` adds nothing; a pending add is never counted.
  const one = mem.listMemories(db, { repo, pending: false }).find((m) => m.triggers[0].type === "always");
  assert.equal(mem.updateMemory(db, one.id, { importance: 5, triggers: ALWAYS }).ok, true);
  assert.ok(add(db, repo, { source: "lead" }));
  mem.retireMemory(db, one.id);
  assert.equal(mem.approveMemory(db, waiting).pending, 0);
});

test("over the cap (migrated DB): session shows the first 20 and names the hidden ones", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const all = [];
  for (let i = 0; i < 20; i++) all.push(add(db, repo));
  const extra = add(db, repo, { source: "lead", importance: 1 });
  const extra2 = add(db, repo, { source: "lead", importance: 2 });
  db.exec("UPDATE memory SET pending=0"); // as rows that existed before the cap
  for (let i = 0; i < 10; i++) todos.addTodo(db, { repo, text: `todo ${i} ${"t".repeat(100)}` });
  notes.addNote(db, { repo, text: "a short note" });
  db.close();
  const ctx = startCtx(dir, { session_id: "o", cwd: repo });
  for (const id of all) assert.match(ctx, new RegExp(`^- M${id} `, "m"));
  assert.match(ctx, /^Memories \(20 of 22\):$/m);
  assert.match(ctx, new RegExp(`^\\+2 more: M${extra2}, M${extra}\\. Show: node ".+crew-memory\\.mjs" show M${extra2} M${extra}$`, "m"));
  assert.equal(ctx.match(/^- T\d/gm).length, 10);
  assert.match(ctx, /a short note/);
});

// ---- cut lines, show, search ----

test("show prints full memories; search says how many are left and takes --all", { skip }, async () => {
  const dir = tmp("md-show-");
  const at = ["--cwd", mkRepo()];
  for (let i = 0; i < 12; i++) assert.equal(cli(dir, ["add", `zebra rule ${word(i)}`, "--why", `reason ${i}`, "--kind", "gotcha", "--topic", "zebra", "--force", "--source", "user", ...at]).status, 0);
  const some = cli(dir, ["search", "zebra", ...at]).stdout;
  assert.equal(some.match(/^M\d+ /gm).length, 10);
  assert.match(some, /^2 more, use --all$/m);
  const every = cli(dir, ["search", "zebra", "--all", ...at]).stdout;
  assert.equal(every.match(/^M\d+ /gm).length, 12);
  assert.doesNotMatch(every, /more, use/);
  const json = cli(dir, ["search", "zebra", "--json", ...at]);
  assert.equal(JSON.parse(json.stdout).length, 10);
  assert.match(json.stderr, /2 more/);
  const shown = cli(dir, ["show", "M1", "2", ...at]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /^M1 \[gotcha ★3 repo\] zebra rule \S+\n {2}why: reason 0\n {2}when: topic:zebra\n {2}state: active\n {2}repo: /);
  assert.match(shown.stdout, /^M2 /m);
  cli(dir, ["retire", "M1", ...at]);
  assert.match(cli(dir, ["show", "M1", ...at]).stdout, /state: retired/);
  const missing = cli(dir, ["show", "M99", ...at]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /M99 not found/);
  assert.equal(cli(dir, ["show", ...at]).status, 1);
});

// ---- prompt matching ----

test("prompt: 6 memories, importance 5 up to 8; words matched, then score, repo, newest", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const two = add(db, repo, { importance: 1, triggers: [topic("redis cache")] });
  const file = add(db, repo, { importance: 2, triggers: [pathT("*.yml")] });
  const three = add(db, repo, { importance: 1, triggers: [topic("redis"), topic("cache"), topic("deploy")] });
  const glob = add(db, repo, { scope: "global", triggers: [topic("redis")] });
  const local = add(db, repo, { triggers: [topic("redis")] });
  const big = add(db, repo, { importance: 4, triggers: [topic("cache")] });
  const prompt = "deploy the redis cache with ci.yml";
  // words: three=3, file=2 (a path), two=2, then one word each: big (score), local (repo), glob.
  assert.deepEqual(ids(match(db, repo, prompt)), [three, file, two, big, local, glob]);
  const low = add(db, repo, { importance: 1, triggers: [topic("redis")] });
  assert.deepEqual(ids(match(db, repo, prompt)).length, 6);
  assert.deepEqual(match(db, repo, prompt).cutIds, [low]);
  for (let i = 0; i < 4; i++) add(db, repo, { importance: 5, triggers: [topic("redis")] });
  const r = match(db, repo, prompt);
  assert.ok(r.shown.length <= 8 && r.shown.length >= 6);
  assert.equal(r.shown.filter((m) => m.importance === 5).length, 4);
});

test("prompt notes only fill up to 3 entries in total", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  for (let i = 0; i < 2; i++) add(db, repo, { triggers: [topic("zebra")] });
  for (let i = 0; i < 3; i++) notes.addNote(db, { repo, text: `zebra fact ${i}`, keywords: "zebra" });
  db.close();
  const out = ctxOf(hook(dir, "user-prompt.mjs", { session_id: "n", cwd: repo, prompt: "tell me about the zebra" }));
  assert.equal(out.match(/^- M\d/gm).length, 2);
  assert.equal(out.match(/^- N\d/gm).length, 1);
});

// ---- roles ----

test("--role accepts plugin and user-defined agents, disabled ones too, and lists them otherwise", { skip }, () => {
  const dir = tmp("md-role-");
  const at = ["--cwd", mkRepo()];
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(join(dir, "agents", "crew-mine.md"), "---\nname: crew-mine\ndescription: mine\n---\nx\n");
  writeFileSync(join(dir, "agents.json"), JSON.stringify({ disabled: ["crew-mine", "crew-ui"] }));
  const addRole = (role) => cli(dir, ["add", `rule for ${role}`, "--why", "w", "--kind", "gotcha", "--role", role, "--force", ...at]);
  for (const role of ["crew-mine", "crew-ui", "agents-crew:crew-scout"]) assert.equal(addRole(role).status, 0, role);
  const bad = addRole("crew-nobody");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown role "crew-nobody"; valid: .*crew-mine.*crew-ui/);
  assert.equal(cli(dir, ["edit", "M1", "--role", "crew-ui,crew-nobody", ...at]).status, 1);
});

// ---- short prompts ----

test("a short prompt gets memories only: no notes, nudge or prompt count", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  add(db, repo, { rule: "run the linter before deploy", triggers: [topic("deploy")] });
  notes.addNote(db, { repo, text: "deploy note", keywords: "deploy" });
  db.close();
  const state = () => JSON.parse(readFileSync(join(dir, "notes-state", "q.json"), "utf8"));
  const prompt = (p) => ctxOf(hook(dir, "user-prompt.mjs", { session_id: "q", cwd: repo, prompt: p }));
  assert.equal(prompt("ok"), "");
  assert.equal(prompt("/deploy"), "");
  const out = prompt("deploy");
  assert.match(out, /run the linter before deploy/);
  assert.doesNotMatch(out, /Relevant notes|deploy note|Memory check|triage/);
  assert.equal(state().prompts, 0);
  assert.equal(state().memories.length, 1);
  assert.equal(prompt("deploy"), "", "not repeated in the session");
  assert.match(prompt("please deploy the service"), /deploy note/);
  assert.equal(state().prompts, 1);
});

// ---- symbol topics ----

test("topics c++, c#, f#, .net and node.js are accepted and match, plain letters do not", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const of = Object.fromEntries(["C++", "c#", "f#", ".NET", "node.js"].map((t) => [t, add(db, repo, { triggers: [topic(t)] })]));
  const got = (p) => ids(match(db, repo, p));
  assert.deepEqual(got("uso C++, ok?"), [of["C++"]]);
  assert.deepEqual(got("this is c#."), [of["c#"]]);
  assert.deepEqual(got("(F#)!"), [of["f#"]]);
  assert.deepEqual(got("upgrade .NET."), [of[".NET"]]);
  assert.deepEqual(got("an ASP.NET app"), [of[".NET"]]);
  assert.deepEqual(got("we run node.js, right?"), [of["node.js"]]);
  assert.deepEqual(got("plan c, option f and net income"), []);
  assert.throws(() => add(db, repo, { triggers: [topic("c")] }), /matches nothing/);
  const issue = add(db, repo, { triggers: [topic("issue")] });
  assert.deepEqual(got("see issue#12 please"), [issue], "existing word matching stays");
  assert.deepEqual(mem.searchMemories(db, { repo, query: "c++" }).map((m) => m.id), [of["C++"]]);
});

// ---- schema and who is pending ----

test("v6 -> v7: rows stay approved, no backup, and the sweep stores lead rows as pending", { skip }, async () => {
  const { db, dir, file } = await mkDb();
  const repo = notes.canonRepo(mkRepo());
  const kept = add(db, repo);
  db.close();
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(file);
  raw.exec("ALTER TABLE memory DROP COLUMN pending; PRAGMA user_version=6");
  const ins = raw.prepare("INSERT INTO note(scope,repo,kind,text,source,keywords,importance,category) VALUES('repo',?,?,?,?,'deploy',3,'general')");
  ins.run(repo, "gotcha", "lead wrote this with an old plugin", "lead");
  ins.run(repo, "gotcha", "the user wrote this one", "user");
  raw.close();
  const next = await openAt(file);
  assert.equal(Number(next.prepare("PRAGMA user_version").get().user_version), 10);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".bak")), []);
  assert.equal(mem.getMemory(next, kept).pending, 0);
  const by = Object.fromEntries(mem.listMemories(next, { repo }).map((m) => [m.rule, m.pending]));
  assert.equal(by["lead wrote this with an old plugin"], 1);
  assert.equal(by["the user wrote this one"], 0);
  next.close();
  const again = await openAt(file);
  assert.equal(mem.listMemories(again, { repo }).length, 3);
});

test("lead saves wait, user saves do not, crew-notes compatibility included", { skip }, async () => {
  const dir = tmp("md-source-");
  const at = ["--cwd", mkRepo()];
  const base = ["--why", "w", "--kind", "gotcha", "--topic", "zebra", "--force", ...at];
  assert.match(cli(dir, ["add", "first", "--source", "lead", ...base]).stdout, /M1 added .*, waiting for your approval$/m);
  assert.doesNotMatch(cli(dir, ["add", "second", "--source", "user", ...base]).stdout, /waiting/);
  assert.doesNotMatch(cli(dir, ["add", "third", "--source", "user", ...base]).stdout, /waiting/);
  const notesAdd = (text, source) => run("crew-notes.mjs", dir, ["add", "--kind", "gotcha", "--source", source, ...at, text]).stdout;
  assert.match(notesAdd("fourth thing", "lead"), /memory M4 added .*waiting for your approval/);
  assert.match(notesAdd("fourth thing", "lead"), /M4 already stored, waiting for your approval/);
  assert.doesNotMatch(notesAdd("fifth thing", "user"), /waiting/);
  const db = await openAt(join(dir, "crew.db"));
  assert.deepEqual([1, 2, 3, 4, 5].map((id) => mem.getMemory(db, id).pending), [1, 0, 0, 1, 0]);
});

// ---- pending rules ----

test("pending: never injected, counts for the 40 cap and duplicates, cannot replace", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const base = { repo, kind: "gotcha", why: "w" };
  const waiting = mem.addMemory(db, { ...base, source: "lead", rule: "Deploy through the staging branch first", triggers: [{ type: "always" }, topic("deploy"), roleT("crew-ui"), pathT("*.yml")] });
  assert.equal(waiting.pending, true);
  assert.deepEqual(ids(mem.matchMemories(db, { repo, event: "session" })), []);
  assert.deepEqual(ids(mem.matchMemories(db, { repo, event: "subagent", role: "crew-ui" })), []);
  assert.deepEqual(ids(match(db, repo, "deploy ci.yml")), []);
  assert.equal(mem.countMemories(db, repo), 0);
  assert.equal(mem.countPending(db, repo), 1);
  assert.throws(() => mem.addMemory(db, { ...base, rule: "Deploy through the staging branch first", triggers: ALWAYS }), /M1 \(waiting for approval\)/);
  assert.throws(() => mem.addMemory(db, { ...base, rule: "Deploy through staging branch before production", triggers: ALWAYS }), /\[pending\] ones are waiting for approval[\s\S]*\[pending\] Deploy/);
  const live = add(db, repo);
  assert.throws(() => mem.supersede(db, live, waiting.id), /waiting for approval/);
  assert.equal(mem.getMemory(db, live).superseded_by, null);
  for (let i = 0; i < 38; i++) add(db, repo, { triggers: [topic("zz")], source: i ? "user" : "lead" });
  assert.throws(() => add(db, repo, { triggers: [topic("zz")] }), /40 active memories .*\(2 waiting for approval\)/);
  mem.approveMemory(db, waiting.id);
  mem.supersede(db, live, waiting.id);
});

test("edit keeps the state; --source lead cannot rewrite a memory, approved or pending", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const ok = add(db, repo, { rule: "keep it short", triggers: [topic("style")] });
  const waiting = add(db, repo, { source: "lead" });
  for (const change of [{ rule: "keep it long" }, { why: "other" }, { triggers: [topic("tone")] }]) {
    assert.throws(() => mem.updateMemory(db, ok, { ...change, source: "lead" }), /approved: --source lead cannot change[\s\S]*Add a new one \(--force if similar\) whose --why names M1/);
  }
  assert.equal(mem.getMemory(db, ok).rule, "keep it short");
  assert.equal(mem.updateMemory(db, ok, { source: "lead", importance: 5, keywords: "short", category: "style", rule: "keep it short", triggers: [topic("style")] }).ok, true);
  assert.equal(mem.updateMemory(db, ok, { rule: "keep it very short" }).ok, true);
  assert.equal(mem.getMemory(db, ok).pending, 0);
  for (const change of [{ rule: "a better rule" }, { why: "other" }, { triggers: [topic("tone")] }]) {
    assert.throws(() => mem.updateMemory(db, waiting, { ...change, source: "lead" }), /waiting for approval: --source lead cannot change[\s\S]*Retire it and add a new one/);
  }
  assert.equal(mem.updateMemory(db, waiting, { source: "lead", importance: 4 }).ok, true);
  assert.equal(mem.updateMemory(db, waiting, { why: "user touched it" }).ok, true);
  assert.equal(mem.getMemory(db, waiting).pending, 1);
});

// ---- cli ----

test("cli: approve is refused without a terminal, even with the right --rev", { skip }, () => {
  const dir = tmp("md-notty-");
  const at = ["--cwd", mkRepo()];
  cli(dir, ["add", "zebra lead rule", "--why", "w", "--kind", "gotcha", "--topic", "zebra", "--source", "lead", ...at]);
  const { rev } = JSON.parse(cli(dir, ["list", "--pending", "--json", ...at]).stdout)[0];
  for (const extra of [[], ["--rev", rev]]) {
    const r = cli(dir, ["approve", "M1", ...extra, ...at]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /"approve" needs a terminal .*panel or the dashboard Project tab/);
    assert.equal(r.stdout, "");
  }
  assert.match(cli(dir, ["list", "--pending", ...at]).stdout, /M1 .*\[pending\]/);
});

test("cli: approve, list --pending, [pending] marks, reject and restore", { skip }, async () => {
  const dir = tmp("md-cli-");
  const at = ["--cwd", mkRepo()];
  const base = ["--why", "w", "--kind", "gotcha", "--topic", "zebra", "--force", ...at];
  cli(dir, ["add", "zebra lead rule", "--source", "lead", ...base]);
  cli(dir, ["add", "zebra user rule", "--source", "user", ...base]);
  for (const args of [["list"], ["search", "zebra"], ["show", "M1"]]) assert.match(cli(dir, [...args, ...at]).stdout, /M1 \[gotcha ★3 repo\] \[pending\] zebra lead rule/, args[0]);
  const list = cli(dir, ["list", "--pending", ...at]).stdout;
  assert.match(list, /M1 /);
  assert.doesNotMatch(list, /M2 /);
  const lead = cli(dir, ["edit", "M2", "new words", "--source", "lead", ...at]);
  assert.equal(lead.status, 1);
  assert.match(lead.stderr, /approved/);
  assert.match(cli(dir, ["retire", "M1", ...at]).stdout, /M1 retired/);
  assert.match(cli(dir, ["list", "--pending", ...at]).stdout, /no pending memories/);
  await assert.rejects(approveIn(dir, 1), /is retired/);
  assert.match(ttyCli(dir, ["restore", "M1", ...at]).stdout, /M1 restored, waiting for your approval/);
  const { rev } = JSON.parse(cli(dir, ["list", "--pending", "--json", ...at]).stdout)[0];
  cli(dir, ["edit", "M1", "zebra changed rule", "--source", "user", ...at]);
  await assert.rejects(approveIn(dir, 1, { rev }), /changed; read it again/);
  const now = JSON.parse(cli(dir, ["list", "--pending", "--json", ...at]).stdout)[0].rev;
  await approveIn(dir, 1, { rev: now });
  assert.doesNotMatch(cli(dir, ["list", ...at]).stdout, /\[pending\]/);
  for (const [id, why] of [[1, /not waiting/], [9, /not found/]]) await assert.rejects(approveIn(dir, id), why);
  assert.match(cli(dir, ["--help"]).stdout, /approve <id\.\.\.>[\s\S]*show <id\.\.\.>[\s\S]*--pending/);
});

// ---- dashboard api ----

test("api: /api/project lists pending apart; approve 200, 404, 409 behind the write guard", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { db } = await mkDb();
  const repo = mkRepo();
  const approved = add(db, repo);
  const first = add(db, repo, { source: "lead" });
  const second = add(db, repo, { source: "lead" });
  db.prepare("UPDATE memory SET created='2026-01-01T00:00:00.000Z' WHERE id=?").run(first);
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async () => (await fetch(base + "/api/project")).json();
  const revOf = (id) => mem.memoryRev(mem.getMemory(db, id) ?? { rule: "", why: "", triggers: [] });
  const approve = async (id, { token = server.token, body = JSON.stringify({ rev: revOf(id) }) } = {}) => {
    const r = await fetch(`${base}/api/memories/${id}/approve`, { method: "POST", body, headers: { "Content-Type": "application/json", ...(token ? { "X-Crew-Token": token } : {}) } });
    return { status: r.status, json: await r.json() };
  };
  try {
    const before = await get();
    assert.equal(before.pending[1].rev, revOf(first));
    assert.deepEqual(before.memories.map((m) => m.id), [approved]);
    assert.deepEqual(before.pending.map((m) => m.id), [second, first]);
    assert.deepEqual(Object.keys(before.pending[0]), Object.keys(before.memories[0]));
    assert.equal((await approve(first, { token: null })).status, 403);
    assert.equal((await approve(first, { body: '{"x":1}' })).status, 400);
    const ok = await approve(first);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.id, first);
    assert.deepEqual(Object.keys(ok.json), Object.keys(before.memories[0]));
    assert.equal((await approve(first)).status, 409);
    assert.equal((await approve(approved)).status, 409);
    assert.equal((await approve(999)).status, 404);
    mem.retireMemory(db, second);
    assert.equal((await approve(second)).status, 409);
    for (let i = 0; i < 18; i++) add(db, repo);
    const third = add(db, repo, { source: "lead" });
    const over = await approve(third);
    assert.equal(over.status, 409);
    assert.match(over.json.error, full);
    assert.deepEqual((await get()).pending.map((m) => m.id), [third]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

// ---- instructions and status ----

test("session start tells the lead how to save and the user what waits", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  add(db, repo, { source: "lead" });
  add(db, repo, { source: "lead" });
  db.close();
  const r = hook(dir, "session-start.mjs", { session_id: "i", cwd: repo });
  const ctx = ctxOf(r);
  assert.match(ctx, /--source lead saves await user approval: never run approve\. --source user only if asked to remember that thing\./);
  assert.match(ctx, /edit <id> --source lead;/);
  assert.match(ctx, /Approved memory corrected again: raise importance; new text: add one, --why naming the old id; ask user to approve it and retire old\./);
  assert.doesNotMatch(ctx, /edit the existing memory/);
  assert.match(ctx, /mention only if asked or for approval/);
  assert.doesNotMatch(ctx, /^Memories/m);
  assert.match(r.json.systemMessage, /2 memories to approve \(dashboard Project tab, or `crew memory list --pending`\)/);
  const none = hook(tmp("md-none-"), "session-start.mjs", { session_id: "j", cwd: repo });
  assert.doesNotMatch(none.json.systemMessage, /to approve/);
  const skill = readFileSync(join(REPO, "skills", "crew-orchestrator", "SKILL.md"), "utf8");
  assert.match(skill, /never run `approve`/);
  assert.match(skill, /Approved memory corrected again: raise its importance; new text: add one, `--why` naming the old id/);
  assert.doesNotMatch(skill, /Never keep two that contradict|Edit a changed fact/);
  assert.match(skill, /copy the topic\/path memories that apply/);
});

// ---- the always text budget ----

const sized = (n, chars) => `${word(n)} `.padEnd(chars, "w");
const tooLong = /max 3600\. Shorten it, merge some \(edit\), or use a topic\/path trigger instead/;

test("always text 3600 chars: add, approve, restore and edit are refused; shortening is not", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const other = mkRepo();
  assert.equal(mem.ALWAYS_CHARS, 3600);
  const retired = add(db, repo, { rule: sized(1, 300) });
  mem.retireMemory(db, retired);
  const waiting = add(db, repo, { rule: sized(2, 300), source: "lead" });
  const plain = add(db, repo, { rule: sized(3, 300), triggers: [topic("deploy")] });
  const own = [];
  for (let i = 0; i < 11; i++) own.push(add(db, repo, { rule: sized(30 + i, 300) }));
  const glob = add(db, repo, { scope: "global", rule: sized(4, 200) });
  add(db, other, { rule: sized(5, 100) });
  add(db, repo, { rule: sized(9, 50) });
  // 11 * 300 + 50 + 200 = 3550 visible in repo
  assert.throws(() => add(db, repo, { rule: sized(6, 51) }), /hold 3550 characters and this one adds 51; max 3600/);
  assert.throws(() => add(db, repo, { scope: "global", rule: sized(7, 51) }), tooLong, "global + the fullest repo");
  assert.ok(add(db, other, { rule: sized(8, 300) }), "the other repo has room");
  assert.throws(() => mem.approveMemory(db, waiting), tooLong);
  assert.throws(() => mem.restoreMemory(db, retired), tooLong);
  assert.throws(() => mem.updateMemory(db, plain, { triggers: ALWAYS }), tooLong);
  assert.throws(() => mem.updateMemory(db, glob, { rule: sized(4, 251) }), tooLong);
  assert.equal(mem.updateMemory(db, glob, { rule: sized(4, 250) }).ok, true, "exactly 3600");
  assert.equal(mem.updateMemory(db, own[0], { importance: 5 }).ok, true);
  db.prepare("UPDATE memory SET pending=0 WHERE id=?").run(waiting); // over, as after a migration
  const short = add(db, repo, { rule: sized(20, 40), triggers: [topic("deploy")] });
  assert.throws(() => mem.updateMemory(db, short, { triggers: ALWAYS }), RangeError);
  assert.equal(mem.updateMemory(db, own[0], { rule: sized(30, 250) }).ok, true, "shorter, still over");
});

test("session start: 3600 chars of rules all load, todos are cut and notes still show", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const rules = [];
  for (let i = 0; i < 12; i++) rules.push(add(db, repo, { rule: sized(i, 300) }));
  for (let i = 0; i < 11; i++) todos.addTodo(db, { repo, text: `todo ${i} ${"t".repeat(250)}` });
  for (let i = 0; i < 4; i++) notes.addNote(db, { repo, text: `note ${i} ${"n".repeat(280)}` });
  db.close();
  const ctx = ctxOf(hook(dir, "session-data.mjs", { session_id: "b", cwd: repo }));
  for (const id of rules) assert.match(ctx, new RegExp(`^- M${id} `, "m"));
  assert.match(ctx, /^TODO \(10 of 11 pending; full text: crew todo list\):$/m);
  const lines = ctx.match(/^- T\d.*$/gm);
  assert.equal(lines.length, 10);
  for (const line of lines) {
    assert.match(line, /t\.\.\.$/);
    assert.ok(line.slice(line.indexOf("todo ")).length <= 120);
  }
  assert.ok(ctx.length < 9500, String(ctx.length));
});

test("over 3600 chars (migrated DB): rules show in order while they fit, the rest by id", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const all = [];
  for (let i = 0; i < 14; i++) all.push(add(db, repo, { rule: sized(i, 300), source: "lead", importance: i < 12 ? 3 : 1 }));
  db.exec("UPDATE memory SET pending=0");
  const r = mem.matchMemories(db, { repo, event: "session" });
  assert.equal(r.shown.length, 12);
  assert.deepEqual(r.cutIds, [all[13], all[12]]);
  assert.equal(mem.matchMemories(db, { repo, event: "subagent", role: "crew-ui" }).shown.length, 12);
  db.close();
  const ctx = ctxOf(hook(dir, "session-data.mjs", { session_id: "c", cwd: repo }));
  assert.match(ctx, new RegExp(`^\\+2 more: M${all[13]}, M${all[12]}\\. Show: `, "m"));
});

// ---- the context size limit ----

test("default roster and full stores: each part under 9500 chars and a note still shows", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  for (let i = 0; i < 8; i++) add(db, repo, { rule: sized(i, 300) });
  for (let i = 0; i < 5; i++) todos.addTodo(db, { repo, text: `todo ${"lorem ipsum ".repeat(20)}${i}` });
  for (let i = 0; i < 4; i++) notes.addNote(db, { repo, text: `note ${word(i)} ${"lorem ipsum ".repeat(23)}` });
  db.close();
  const [start, data] = startParts(dir, { session_id: "d", cwd: repo, source: "compact" });
  assert.ok(start.length <= 9500, String(start.length));
  assert.ok(data.length <= 9500, String(data.length));
  assert.match(data, /^- N\d/m);
});

test("a roster too big to fit: names stay, and the data part keeps everything", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  mkdirSync(join(dir, "agents"), { recursive: true });
  const users = Array.from({ length: 300 }, (_, i) => `crew-custom-specialist-${word(i)}`);
  for (const id of users) writeFileSync(join(dir, "agents", `${id}.md`), `---\nname: ${id}\ndescription: x\n---\nx\n`);
  const rule = add(db, repo, { rule: "always this rule" });
  for (let i = 0; i < 3; i++) todos.addTodo(db, { repo, text: `finish part ${i}` });
  notes.addNote(db, { repo, text: "zebra note", keywords: "zebra" });
  db.close();
  const [start, data] = startParts(dir, { session_id: "big", cwd: repo, source: "compact" });
  for (const id of users) assert.ok(start.includes(id), id);
  assert.match(start, /^Stores \(/m);
  assert.match(data, new RegExp(`^- M${rule} `, "m"));
  assert.equal(data.match(/^- T\d/gm).length, 3);
  assert.match(data, /zebra note/);
});

test("data over its limit: notes go first, and a later prompt may bring one", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  for (let i = 0; i < 20; i++) add(db, repo, { rule: sized(i, 180) });
  for (let i = 0; i < 10; i++) todos.addTodo(db, { repo, text: `finish part ${i} ${"t".repeat(120)}`, due: "7d" });
  for (let i = 0; i < 12; i++) notes.addNote(db, { repo, text: `zebra ${word(i)} ${"n".repeat(270)}`, category: `category-number-${i}` });
  db.close();
  const data = ctxOf(hook(dir, "session-data.mjs", { session_id: "over", cwd: repo }));
  assert.ok(data.length <= 9500, String(data.length));
  assert.equal(data.match(/^- M\d/gm).length, 20);
  assert.equal(data.match(/^- T\d/gm).length, 10);
  const shown = data.match(/^- N\d+(?= )/gm).map((l) => Number(l.slice(3)));
  assert.ok(shown.length < 12, String(shown.length));
  assert.match(data, new RegExp(`^${12 - shown.length} context notes left out for size: node ".+crew-notes\\.mjs" list$`, "m"));
  const state = JSON.parse(readFileSync(join(dir, "notes-state", "over.json"), "utf8"));
  assert.deepEqual(state.injected.sort(), shown.sort(), "the ones left out are not marked as injected");
});

test("the data builder then turns todos into a count line and drops memories from the tail", async () => {
  const { sessionDataBlocks, joinBlocks } = await import(repoUrl("scripts/lib/inject.mjs"));
  const shown = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, kind: "gotcha", importance: 3, scope: "repo", rule: "m".repeat(600) }));
  const built = sessionDataBlocks({
    notes: {
      state: "on", count: 1, shown: 1, lines: ["- N1 zebra"], ids: [1],
      todos: { count: 10, lines: ["TODO (10 of 10 pending):", "- T1 [open P3] one"] },
      memories: { lines: ["Memories:", ...shown.map((m) => `- M${m.id} [gotcha ★3 repo] ${m.rule}`)], shown, cutIds: [] },
    },
  });
  const text = joinBlocks(built.blocks);
  assert.ok(text.length <= 9500, String(text.length));
  assert.deepEqual([built.shown, built.todosLeftOut], [0, true]);
  assert.match(text, /^1 context notes left out for size: node ".+crew-notes\.mjs" list$/m);
  assert.match(text, /^TODO: 10 pending, left out for size: node ".+crew-todo\.mjs" list$/m);
  assert.ok(built.memories > 0 && built.memories < 20, String(built.memories));
  assert.match(text, new RegExp(`^\\+${20 - built.memories} more: M${built.memories + 1}, .*M20\\. Show: `, "m"));
});

test("140 custom agents: the cuts keep the text under the host's 10000 characters", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  mkdirSync(join(dir, "agents"), { recursive: true });
  for (let i = 0; i < 140; i++) {
    const id = `crew-custom-specialist-${word(i)}`;
    writeFileSync(join(dir, "agents", `${id}.md`), `---\nname: ${id}\ndescription: x\n---\nx\n`);
  }
  for (let i = 0; i < 8; i++) add(db, repo, { rule: sized(i, 300) });
  for (let i = 0; i < 5; i++) todos.addTodo(db, { repo, text: `todo ${"lorem ipsum ".repeat(20)}${i}` });
  db.close();
  for (const source of ["compact", "startup"]) {
    const ctx = ctxOf(hook(dir, "session-start.mjs", { session_id: `m-${source}`, cwd: repo, source }));
    console.log(`140 agents ${source}: ${ctx.length} chars`);
    assert.ok(ctx.length <= 10_000, `${source}: ${ctx.length}`);
    assert.match(ctx, /^Stores \(/m);
    assert.doesNotMatch(ctx, /^- [MT]\d/m);
  }
});

test("worst case: each part stays under 9500 chars, rules and role names stay", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const long = (s, n) => `${s} ${"lorem ipsum ".repeat(100)}`.slice(0, n);
  const users = [];
  mkdirSync(join(dir, "agents"), { recursive: true });
  for (let i = 0; i < 20; i++) {
    const id = `crew-custom-specialist-${word(i)}`;
    users.push(id);
    writeFileSync(join(dir, "agents", `${id}.md`), `---\nname: ${id}\ndescription: ${long("Does a very particular thing", 900)}. Use ${long("when", 100)}.\ntools: Read, Edit\n---\nx\n`);
  }
  const rules = [];
  for (let i = 0; i < 8; i++) rules.push(add(db, repo, { rule: sized(i, 300), why: long("why", 200) }));
  for (let i = 0; i < 5; i++) todos.addTodo(db, { repo, text: long(`todo ${i}`, 300), due: "7d" });
  for (let i = 0; i < 4; i++) notes.addNote(db, { repo, text: long(`note ${i}`, 300), category: `category-number-${i}`, keywords: "zebra" });
  db.close();
  const sizes = {};
  const roster = readdirSync(join(REPO, "agents")).map((f) => f.slice(0, -3));
  for (const source of ["compact", "startup"]) {
    const [ctx, data] = startParts(dir, { session_id: `w-${source}`, cwd: repo, source });
    sizes[source] = [ctx.length, data.length];
    assert.ok(ctx.length <= 9500, `${source}: ${ctx.length}`);
    assert.ok(data.length <= 9500, `${source}: ${data.length}`);
    for (const id of rules) assert.match(data, new RegExp(`^- M${id} `, "m"));
    assert.equal(data.match(/^- T\d/gm).length, 5);
    for (const id of [...users, ...roster]) assert.ok(ctx.includes(id), id);
    for (const re of [/^Stores \(/m, /^- TODO, pending/m, /^- MEMORY, a lesson or habit/m, /^- NOTE, decision/m, /Approved memory corrected again/]) assert.match(ctx, re);
    for (const note of data.match(/^- N\d.*$/gm) ?? []) assert.ok(note.length > 100, "a note is whole or left out");
  }
  console.log("worst case additionalContext:", JSON.stringify(sizes));
});

// ---- approval is for the text that was read ----

test("rev changes with rule, why and triggers, even twice in one tick", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const id = add(db, repo, { source: "lead", rule: "rule one", triggers: [topic("style")] });
  const seen = [mem.memoryRev(mem.getMemory(db, id))];
  for (const change of [{ rule: "rule two" }, { why: "another reason" }, { triggers: [topic("tone")] }]) {
    mem.updateMemory(db, id, change);
    seen.push(mem.memoryRev(mem.getMemory(db, id)));
  }
  assert.equal(new Set(seen).size, 4);
  assert.throws(() => mem.approveMemory(db, id, { rev: seen[0] }), { code: "CONFLICT", message: "this memory changed; read it again" });
  assert.equal(mem.getMemory(db, id).pending, 1);
  mem.updateMemory(db, id, { importance: 5 });
  assert.throws(() => mem.approveMemory(db, id, { rev: seen[3] }), { code: "CONFLICT" }, "importance is part of rev");
  assert.equal(mem.approveMemory(db, id, { rev: mem.memoryRev(mem.getMemory(db, id)) }).pending, 0);
});

test("api approve needs the rev that was read; app.js sends it", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { db } = await mkDb();
  const id = add(db, mkRepo(), { source: "lead", rule: "what the user read" });
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const approve = async (body) => {
    const r = await fetch(`${base}/api/memories/${id}/approve`, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", "X-Crew-Token": server.token } });
    return { status: r.status, json: await r.json() };
  };
  try {
    const { rev } = (await (await fetch(base + "/api/project")).json()).pending[0];
    for (const body of [{}, { rev: 5 }, { rev: null }, { updated: "x" }]) assert.equal((await approve(body)).status, 400, JSON.stringify(body));
    mem.updateMemory(db, id, { rule: "what it says now" });
    const stale = await approve({ rev });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.json, { error: "this memory changed; read it again", code: "CONFLICT" });
    const fresh = (await (await fetch(base + "/api/project")).json()).pending[0];
    assert.equal(fresh.rule, "what it says now");
    assert.equal((await approve({ rev: fresh.rev })).status, 200);
  } finally {
    server.close();
    server.closeAllConnections();
  }
  assert.match(readFileSync(join(REPO, "scripts", "dashboard", "app.js"), "utf8"), /"\/approve", \{ rev: m\.rev \}\)/);
});

test("cli approve in a terminal prints what it approved", { skip }, () => {
  const dir = tmp("md-print-");
  const at = ["--cwd", mkRepo()];
  cli(dir, ["add", "print this rule", "--why", "print this reason", "--kind", "gotcha", "--topic", "zebra", "--source", "lead", ...at]);
  assert.match(ttyCli(dir, ["approve", "M1", ...at]).stdout, /memory M1 approved\r?\n {2}rule: print this rule\r?\n {2}why: print this reason\r?\n {2}when: topic:zebra/);
});

// ---- the sweep ----

test("sweep: the user's equal note approves a pending memory; a lead note changes no approval", { skip }, async () => {
  const { db, file } = await mkDb();
  const repo = notes.canonRepo(mkRepo());
  const full12 = notes.canonRepo(mkRepo());
  const topics = [topic("deploy")];
  const yes = add(db, repo, { rule: "the user says it too", source: "lead", triggers: topics });
  const no = add(db, repo, { rule: "only the lead says it", source: "lead", triggers: topics });
  const kept = add(db, repo, { rule: "already approved", triggers: topics });
  const capped = add(db, full12, { rule: "no room for this always", source: "lead" });
  for (let i = 0; i < 20; i++) add(db, full12);
  const ins = db.prepare("INSERT INTO note(scope,repo,kind,text,source,keywords,importance,category) VALUES('repo',?,'gotcha',?,?,'deploy',5,'general')");
  ins.run(repo, "the user says it too", "user");
  ins.run(repo, "only the lead says it", "lead");
  ins.run(repo, "already approved", "lead");
  ins.run(full12, "no room for this always", "user");
  db.close();
  const next = await openAt(file);
  const state = (id) => {
    const m = mem.getMemory(next, id);
    return [m.pending, m.source, m.importance];
  };
  assert.deepEqual(state(yes), [0, "user", 5]);
  assert.deepEqual(state(no), [1, "lead", 5]);
  assert.deepEqual(state(kept), [0, "user", 5]);
  assert.deepEqual(state(capped), [1, "user", 5]);
  assert.equal(Number(next.prepare("SELECT COUNT(*) AS n FROM note").get().n), 0);
  assert.equal(mem.listMemories(next, { all: true }).length, 24);
});

// ---- .net against domains ----

test(".net matches .NET and asp.net, not a domain", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const net = add(db, repo, { triggers: [topic(".net")] });
  for (const p of ["use .net here", "upgrade to .NET 8", "an asp.net app", "ASP.NET, please", "(.NET)", ".net"]) assert.deepEqual(ids(match(db, repo, p)), [net], p);
  for (const p of ["see example.net now", "http://www.example.net/a", "mail me@my-site.net", "open sub.example.net.", "myasp.net is a site"]) assert.deepEqual(ids(match(db, repo, p)), [], p);
});

// ---- the session trigger ----

test("session: lead only, dropped next to always, and [session, role] still reaches the role", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const session = add(db, repo, { triggers: [{ type: "session" }] });
  const both = add(db, repo, { triggers: [{ type: "session" }, roleT("crew-ui")] });
  const always = add(db, repo, { triggers: [{ type: "session" }, { type: "always" }] });
  assert.deepEqual(mem.getMemory(db, always).triggers, ALWAYS);
  assert.deepEqual(mem.getMemory(db, session).triggers, [{ type: "session" }]);
  assert.equal(mem.triggerLabel({ type: "session" }), "session");
  const get = (role) => ids(mem.matchMemories(db, { repo, event: "subagent", role })).sort();
  assert.deepEqual(ids(mem.matchMemories(db, { repo, event: "session" })).sort(), [session, both, always].sort());
  assert.deepEqual(get("crew-ui"), [both, always].sort());
  assert.deepEqual(get("crew-scout"), [always]);
  assert.deepEqual(ids(match(db, repo, "anything at all")), []);
  db.close();
  const lead = ctxOf(hook(dir, "session-data.mjs", { session_id: "se", cwd: repo }));
  assert.match(lead, new RegExp(`^- M${session} `, "m"));
  const sub = ctxOf(hook(dir, "subagent-start.mjs", { session_id: "se", agent_type: "agents-crew:crew-scout", cwd: repo }));
  assert.doesNotMatch(sub, new RegExp(`- M${session} `));
  const added = cli(dir, ["add", "Ask before a big refactor", "--why", "w", "--kind", "preference", "--session", "--cwd", repo]);
  assert.equal(added.status, 0, added.stderr);
  assert.match(cli(dir, ["list", "--cwd", repo]).stdout, /Ask before a big refactor {2}\(when: session\)/);
});

test("session and always share the cap: add, approve, restore and edit", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const SESSION = [{ type: "session" }];
  const retired = add(db, repo, { triggers: SESSION });
  mem.retireMemory(db, retired);
  const waiting = add(db, repo, { triggers: SESSION, source: "lead" });
  const plain = add(db, repo, { triggers: [topic("deploy")] });
  for (let i = 0; i < 10; i++) add(db, repo, { triggers: SESSION });
  for (let i = 0; i < 10; i++) add(db, repo);
  for (const triggers of [SESSION, ALWAYS]) assert.throws(() => add(db, repo, { triggers }), full);
  assert.throws(() => mem.approveMemory(db, waiting), full);
  assert.throws(() => mem.restoreMemory(db, retired), full);
  assert.throws(() => mem.updateMemory(db, plain, { triggers: SESSION }), full);
  // Already counted: changing session to always adds nothing.
  const one = mem.listMemories(db, { repo, pending: false }).find((m) => m.triggers[0].type === "session");
  assert.equal(mem.updateMemory(db, one.id, { triggers: ALWAYS }).ok, true);
});

test("memories that cannot be read: a subagent keeps the user's rules, and a chat start says so", { skip }, async () => {
  const dir = tmp("mem-broken-");
  const repo = mkRepo();
  const db = await crewDb.openDb(join(dir, "crew.db"));
  const rules = await import(repoUrl("scripts/lib/rules.mjs"));
  rules.addRule(db, { text: "Never push without asking.", audience: "all", scope: "global", status: "active" });
  db.exec("DROP TABLE memory");
  db.close();
  const sub = ctxOf(hook(dir, "subagent-start.mjs", { session_id: "s1", cwd: repo, agent_type: "agents-crew:crew-builder" }));
  assert.match(sub, /Never push without asking\./);
  assert.match(sub, /Blocked:/);
  const [start, data] = startParts(dir, { session_id: "s1", cwd: repo, source: "startup" });
  assert.match(start, /Never push without asking\./);
  assert.match(data, /could not be loaded/);
});
