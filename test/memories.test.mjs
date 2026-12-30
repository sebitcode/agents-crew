import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { REPO, crewEnv, repoUrl, rmTemp, runHook, runNode, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS = await sqliteAvailable();
const skip = HAS ? false : "node:sqlite missing";

const mem = await import(repoUrl("scripts/lib/memories.mjs"));
const todos = await import(repoUrl("scripts/lib/todos.mjs"));
const notes = await import(repoUrl("scripts/lib/notes.mjs"));
const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));

const CLI = join(REPO, "scripts", "crew-memory.mjs");
const NOTES_CLI = join(REPO, "scripts", "crew-notes.mjs");
const dirs = [];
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

function mkRepo(prefix = "mem-repo-") {
  const d = tmp(prefix);
  mkdirSync(join(d, ".git"));
  return d;
}

async function openAt(file) {
  const d = await crewDb.openDb(file);
  open.push(d);
  return d;
}

async function mkDb() {
  const dir = tmp("mem-db-");
  const file = join(dir, "crew.db");
  return { db: await openAt(file), dir, file };
}

const run = (script, dir, args) => spawnSync(process.execPath, [script, ...args], { env: crewEnv(dir), encoding: "utf8", timeout: 20000 });
const cli = (dir, args) => run(CLI, dir, args);
// The same CLI as in the user's own terminal.
const ttyCli = (dir, args) =>
  spawnSync(process.execPath, ["--import", "data:text/javascript,process.stdin.isTTY=true", CLI, ...args], { env: crewEnv(dir), encoding: "utf8", timeout: 20000 });
const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const topic = (value) => ({ type: "topic", value });
const ALWAYS = [{ type: "always" }];
let seq = 0;
// A rule unlike every other one, so the similarity check stays out of the way.
const word = (n) => `zz${[...String(n)].map((c) => "abcdefghij"[c]).join("")}q`;
const uniq = () => {
  const n = ++seq;
  return `${word(n)}x ${word(n)}y ${word(n)}z`;
};

function add(db, repo, o = {}) {
  return mem.addMemory(db, { repo, kind: "gotcha", rule: uniq(), why: "it broke once", triggers: ALWAYS, force: true, ...o }).id;
}
const count = (db, table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
const rows = (db, sql) => db.prepare(sql).all().map((r) => ({ ...r }));

// ---- store ----

test("memories: retire keeps the row, restore undoes it, refusals are coded", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const id = add(db, repo, { rule: "keep the release notes short" });
  mem.retireMemory(db, id);
  assert.equal(mem.getMemory(db, id).superseded_by, 0);
  assert.equal(mem.listMemories(db, { repo }).length, 0);
  assert.throws(() => mem.retireMemory(db, id), { code: "CONFLICT" });
  assert.equal(mem.restoreMemory(db, id).superseded_by, null);
  assert.throws(() => mem.restoreMemory(db, id), { code: "CONFLICT" });
  for (const fn of [mem.retireMemory, mem.restoreMemory]) {
    assert.throws(() => fn(db, 999), { code: "NOT_FOUND" });
    assert.throws(() => fn(db, "x"), RangeError);
  }

  // Replaced by another: neither retire nor restore.
  const next = add(db, repo);
  mem.supersede(db, id, next);
  assert.throws(() => mem.retireMemory(db, id), { code: "CONFLICT" });
  assert.throws(() => mem.restoreMemory(db, id), /replaced by/);
  assert.equal(mem.getMemory(db, id).superseded_by, next);

  // Identical active rule.
  const twin = add(db, repo, { rule: "never commit the lockfile by hand" });
  mem.retireMemory(db, twin);
  add(db, repo, { rule: "never commit the lockfile by hand" });
  assert.throws(() => mem.restoreMemory(db, twin), /same rule/);

  // Full scope group.
  const spare = add(db, repo);
  mem.retireMemory(db, spare);
  while (mem.listMemories(db, { repo }).length < mem.MEMORY_CAP) add(db, repo, { triggers: [topic("deploy")] });
  assert.throws(() => mem.restoreMemory(db, spare), { code: "CONFLICT" });
  assert.equal(mem.getMemory(db, spare).superseded_by, 0);
});

test("memories: cli retire and restore", { skip }, () => {
  const dir = tmp("mem-cli-retire-");
  const at = ["--cwd", mkRepo()];
  assert.equal(cli(dir, ["add", "ship on fridays never", "--why", "w", "--kind", "gotcha", "--always", "--source", "user", ...at]).status, 0);
  assert.match(cli(dir, ["retire", "M1", ...at]).stdout, /memory M1 retired/);
  assert.match(cli(dir, ["list", "--retired", ...at]).stdout, /\[retired\]/);
  const again = cli(dir, ["retire", "M1", ...at]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already retired/);
  assert.match(ttyCli(dir, ["restore", "M1", ...at]).stdout, /memory M1 restored/);
  const bad = ttyCli(dir, ["restore", "M9", ...at]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not found/);
  assert.equal(cli(dir, ["retire", ...at]).status, 1);
  assert.match(cli(dir, ["--help"]).stdout, /retire <id\.\.\.>[\s\S]*restore <id\.\.\.>/);
});

test("memories: rule, why, kind and trigger are required; default scope is repo for every kind", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const ok = { repo, kind: "gotcha", rule: "Run tests with pnpm", why: "npm breaks the lockfile", triggers: ALWAYS };
  for (const missing of ["rule", "why", "kind", "triggers"]) {
    const o = { ...ok };
    delete o[missing];
    assert.throws(() => mem.addMemory(db, o), RangeError, missing);
  }
  assert.throws(() => mem.addMemory(db, { ...ok, triggers: [] }), /trigger/);
  assert.throws(() => mem.addMemory(db, { ...ok, kind: "fact" }), RangeError);
  assert.throws(() => mem.addMemory(db, { ...ok, why: "w".repeat(201) }), RangeError);
  assert.throws(() => mem.addMemory(db, { ...ok, importance: 6 }), RangeError);
  assert.throws(() => mem.addMemory(db, { ...ok, repo: undefined }), /repo/);
  assert.throws(() => mem.addMemory(db, { ...ok, triggers: [{ type: "role", value: "Not A Role!" }] }), /role/);
  assert.throws(() => mem.addMemory(db, { ...ok, triggers: [{ type: "path", value: "C:\\x\\*.js" }] }), /relative/);
  assert.equal(count(db, "memory"), 0);
  for (const kind of mem.MEMORY_KINDS) {
    const m = mem.getMemory(db, add(db, repo, { kind }));
    assert.equal(m.scope, "repo", kind);
    assert.equal(m.importance, 3);
  }
});

test("memories: secrets are rejected in rule, why, trigger values and keywords", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const base = { repo, kind: "gotcha", rule: "rotate keys monthly", why: "audit", triggers: ALWAYS };
  const aws = "AKIAIOSFODNN7EXAMPLE";
  assert.throws(() => mem.addMemory(db, { ...base, rule: `use ${aws}` }), /secret/);
  assert.throws(() => mem.addMemory(db, { ...base, why: "password=hunter2" }), /secret/);
  for (const type of ["topic", "path"]) {
    assert.throws(() => mem.addMemory(db, { ...base, triggers: [{ type, value: aws }] }), /secret/, `${type} trigger`);
  }
  assert.throws(() => mem.addMemory(db, { ...base, keywords: "sk-" + "abcd1234".repeat(3) }), /secret/, "keywords");
  assert.equal(count(db, "memory"), 0);
  const id = add(db, repo);
  assert.throws(() => mem.updateMemory(db, id, { why: `token ${aws}` }), /secret/);
  assert.throws(() => mem.updateMemory(db, id, { triggers: [topic(aws)] }), /secret/);
});

test("memories: duplicate and similar rules are refused; --force passes similar only", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const base = { repo, kind: "gotcha", why: "w", triggers: ALWAYS };
  const id = mem.addMemory(db, { ...base, rule: "Deploy through the staging branch first" }).id;
  assert.throws(() => mem.addMemory(db, { ...base, rule: "Deploy  through the staging branch first", force: true }), new RegExp(`M${id}\\b`));
  assert.throws(
    () => mem.addMemory(db, { ...base, rule: "Deploy through staging branch before production" }),
    (e) => e.code === "SIMILAR" && e.similar.length === 1 && e.similar[0].id === id,
  );
  assert.ok(mem.addMemory(db, { ...base, rule: "Deploy through staging branch before production", force: true }).id > id);
  assert.equal(count(db, "memory"), 2);
});

test("memories: adding a rule equal to a retired memory creates a new active one", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const base = { repo, kind: "gotcha", why: "w", triggers: ALWAYS };
  const old = mem.addMemory(db, { ...base, rule: "Use port 3000 for the dev server" }).id;
  const next = mem.addMemory(db, { ...base, rule: "Bind the dashboard to loopback only" }).id;
  mem.supersede(db, old, next);
  const again = mem.addMemory(db, { ...base, rule: "Use port 3000 for the dev server" });
  assert.notEqual(again.id, old);
  assert.equal(mem.getMemory(db, again.id).superseded_by, null);
  assert.equal(mem.getMemory(db, old).superseded_by, next);
});

test("memories: cap of 40 active per group refuses without dropping", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  assert.equal(mem.MEMORY_CAP, 40);
  const t = { importance: 1, triggers: [topic("deploy")] };
  const ids = [];
  for (let i = 0; i < 40; i++) ids.push(add(db, repo, t));
  assert.throws(() => add(db, repo, { ...t, importance: 5 }), /40 active memories/);
  assert.equal(count(db, "memory"), 40);
  assert.ok(add(db, repo, { ...t, scope: "global" }) > 0); // other group
  assert.ok(add(db, mkRepo(), t) > 0);
  mem.supersede(db, ids[0], ids[1]); // a retired one frees a slot
  assert.ok(add(db, repo, t) > 0);
});

test("memories: expiry removes only expired rows; importance does not decay", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const gone = add(db, repo, { expires: ago(1) });
  const later = add(db, repo, { expires: "7d" });
  const old = add(db, repo, { importance: 5 });
  db.prepare("UPDATE memory SET created=?, updated=?, last_used=NULL WHERE id=?").run(ago(900), ago(900), old);
  const shown = () => mem.matchMemories(db, { repo, event: "session" }).shown.map((m) => m.id);
  assert.ok(!shown().includes(gone)); // hidden before any prune
  assert.equal(mem.pruneMemories(db), 1);
  assert.equal(mem.getMemory(db, gone), null);
  assert.equal(mem.getMemory(db, old).importance, 5);
  assert.deepEqual(shown(), [old, later]);
});

test("memories: editing a rule ignores an identical expired memory, not an active one", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const gone = mem.getMemory(db, add(db, repo, { expires: ago(1) }));
  const live = mem.getMemory(db, add(db, repo));
  const id = add(db, repo);
  assert.throws(() => mem.updateMemory(db, id, { rule: live.rule, repo }), new RegExp(`memory M${live.id}`));
  assert.equal(mem.updateMemory(db, id, { rule: gone.rule, repo }).ok, true);
});

test("memories: supersede checks self, missing, scope, repo and cycles", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const [a, b, c] = [add(db, repo), add(db, repo), add(db, repo)];
  const g = add(db, repo, { scope: "global" });
  const other = add(db, mkRepo());
  assert.throws(() => mem.supersede(db, a, a), /itself/);
  assert.throws(() => mem.supersede(db, a, 999), /not found/);
  assert.throws(() => mem.supersede(db, 999, a), /not found/);
  assert.throws(() => mem.supersede(db, a, g), /same scope/);
  assert.throws(() => mem.supersede(db, a, other), /same scope/);
  mem.supersede(db, a, b);
  mem.supersede(db, b, c);
  assert.throws(() => mem.supersede(db, c, a), /cycle/);
  assert.deepEqual(mem.listMemories(db, { repo }).map((m) => m.id).sort(), [c, g].sort());
});

test("memories: removing a pointed-at memory never reactivates the old one", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const [a, b, c] = [add(db, repo), add(db, repo), add(db, repo)];
  mem.supersede(db, a, b);
  mem.supersede(db, b, c);
  // Removing the middle re-points to its heir.
  assert.equal(mem.removeMemoryResult(db, b).found, true);
  assert.equal(mem.getMemory(db, a).superseded_by, c);
  const r = mem.removeMemoryResult(db, c);
  assert.deepEqual(r.orphaned, [a]);
  assert.equal(mem.getMemory(db, a).superseded_by, 0);
  assert.equal(mem.listMemories(db, { repo }).length, 0);
  assert.equal(mem.matchMemories(db, { repo, event: "session" }).shown.length, 0);
  assert.equal(mem.listMemories(db, { repo, retired: true }).length, 1);
  // Same through expiry of the replacement.
  const [d, e] = [add(db, repo), add(db, repo, { expires: ago(1) })];
  mem.supersede(db, d, e);
  mem.pruneMemories(db);
  assert.equal(mem.getMemory(db, d).superseded_by, 0);
});

// ---- matching ----

const match = (db, repo, prompt) => mem.matchMemories(db, { repo, event: "prompt", prompt }).shown.map((m) => m.id);

test("memories: importance 5 without a matching trigger is not injected", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  add(db, repo, { importance: 5, triggers: [topic("deploy")] });
  add(db, repo, { importance: 5, triggers: [{ type: "role", value: "crew-ui" }] });
  add(db, repo, { importance: 5, triggers: [{ type: "path", value: "*.sql" }] });
  assert.deepEqual(match(db, repo, "please tidy up the colour palette"), []);
  assert.deepEqual(mem.matchMemories(db, { repo, event: "session" }).shown, []);
  assert.deepEqual(mem.matchMemories(db, { repo, event: "subagent", role: "crew-scout" }).shown, []);
  assert.throws(() => mem.matchMemories(db, { repo, event: "nope" }), RangeError);
});

test("memories: short topics, accents, phrases and stop-word-only topics", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const ui = add(db, repo, { triggers: [topic("ui")] });
  const dbm = add(db, repo, { triggers: [topic("db")] });
  const mig = add(db, repo, { triggers: [topic("migración")] });
  const phrase = add(db, repo, { triggers: [topic("release notes")] });
  assert.deepEqual(match(db, repo, "polish the UI today"), [ui]);
  assert.deepEqual(match(db, repo, "reset the db now"), [dbm]);
  assert.deepEqual(match(db, repo, "nueva MIGRACION de datos"), [mig]);
  assert.deepEqual(match(db, repo, "write the notes for this release"), [phrase]);
  assert.deepEqual(match(db, repo, "release the build"), []); // every word of the phrase is needed
  assert.deepEqual(match(db, repo, "build a guide for the debug tool"), []); // no substring hits
  for (const value of ["the", "de la", "a", "it is"]) {
    assert.throws(() => add(db, repo, { triggers: [topic(value)] }), /matches nothing/, value);
  }
});

test("memories: path globs, backslashes, absolute paths and basename globs", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo("mem repo space-");
  const deep = add(db, repo, { triggers: [{ type: "path", value: "scripts\\**\\*.mjs" }] });
  const base = add(db, repo, { triggers: [{ type: "path", value: "*.sql" }] });
  assert.equal(mem.getMemory(db, deep).triggers[0].value, "scripts/**/*.mjs");
  assert.deepEqual(match(db, repo, "look at scripts\\hooks\\lib.mjs"), [deep]);
  assert.deepEqual(match(db, repo, "look at ./scripts/lib/a.mjs."), [deep]);
  assert.deepEqual(match(db, repo, "open db/seed/users.sql please"), [base]);
  assert.deepEqual(match(db, repo, "open src/lib/a.mjs please"), []);
  assert.deepEqual(match(db, repo, "see scripts/hooks/lib.mjs#L10 now"), [deep], "#L10 suffix");
  assert.deepEqual(match(db, repo, "see scripts/hooks/lib.mjs:10:2 now"), [deep], ":line suffix");
  const abs = join(repo, "scripts", "hooks", "lib.mjs");
  assert.deepEqual(match(db, repo, `fix "${abs}"`), [deep], "absolute path, root with a space");
  assert.deepEqual(match(db, repo, `fix ${abs.replace(/\\/g, "/")} now`), [deep], "unquoted");
});

test("memories: a pathological glob finishes fast", { skip }, () => {
  const t = Date.now();
  assert.equal(mem.globMatch("*a".repeat(39) + "b", "a".repeat(400)), false);
  assert.equal(mem.globMatch("**/a/".repeat(15) + "zz", "a/".repeat(200) + "b"), false);
  assert.equal(mem.globMatch("**/*.js", "a/b/c.js"), true);
  assert.equal(mem.globMatch("src/?.js", "src/ab.js"), false);
  assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
});

test("memories: score order and tie-breaks", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const set = (id, at) => db.prepare("UPDATE memory SET updated=? WHERE id=?").run(at, id);
  // score: path 1*3 = 3 > topic 0.6*4 = 2.4
  const t4 = add(db, repo, { importance: 4, triggers: [topic("deploy")] });
  const p3 = add(db, repo, { importance: 3, triggers: [{ type: "path", value: "*.yml" }] });
  assert.deepEqual(match(db, repo, "deploy with ci.yml"), [p3, t4]);
  // More matched triggers wins a tie, then repo over global, then newest.
  const q = [topic("cache")];
  const older = add(db, repo, { triggers: q });
  const newer = add(db, repo, { triggers: q });
  const glob = add(db, repo, { scope: "global", triggers: q });
  const two = add(db, repo, { triggers: [topic("cache"), topic("redis")] });
  set(older, ago(3));
  set(newer, ago(2));
  set(glob, ago(0));
  set(two, ago(9));
  const r = mem.matchMemories(db, { repo, event: "prompt", prompt: "clear the redis cache" });
  assert.deepEqual(r.shown.map((m) => m.id), [two, newer, older, glob]);
  assert.deepEqual([r.total, r.cut], [4, 0]);
});

test("memories: limits 6 prompt and 5 role, importance 5 overflow up to 8, and the counter lines", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const all = [topic("deploy"), { type: "role", value: "crew-ui" }];
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push(add(db, repo, { triggers: all }));
  const get = (event) => mem.matchMemories(db, { repo, event, prompt: "deploy now", role: "crew-ui" });
  for (const [event, limit] of [["prompt", 6], ["subagent", 5]]) assert.equal(get(event).shown.length, limit, event);
  const lines = mem.formatMemories(get("prompt"));
  assert.equal(lines[0], "Memories (6 of 10):");
  assert.equal(lines.length, 8);
  const left = ids.slice(0, 4).reverse(); // the oldest are cut, newest of them first
  const tail = /^\+4 more: (.+)\. Show: node "(.+crew-memory\.mjs)" show (.+)$/.exec(lines[7]);
  assert.equal(tail[1], left.map((id) => `M${id}`).join(", "));
  assert.equal(tail[2], CLI.replace(/\\/g, "/"));
  assert.equal(tail[3], left.map((id) => `M${id}`).join(" "));
  for (let i = 0; i < 10; i++) add(db, repo, { importance: 5, triggers: all });
  for (const event of ["prompt", "subagent"]) {
    const r = get(event);
    assert.equal(r.shown.length, 8, event);
    assert.ok(r.shown.every((m) => m.importance === 5));
    assert.equal(r.cut, 12);
  }
  const { db: db2 } = await mkDb();
  add(db2, repo);
  assert.equal(mem.formatMemories(mem.matchMemories(db2, { repo, event: "session" }))[0], "Memories:");
});

// ---- cli ----

test("memories: cli add, edit, supersede, rm, search, list and errors", { skip }, () => {
  const dir = tmp("mem-cli-");
  const repo = mkRepo();
  const at = ["--cwd", repo];
  const a = cli(dir, ["add", ...at, "--why", "npm breaks the lockfile", "--kind", "gotcha", "--topic", "npm,pnpm", "--role", "crew-tester", "--source", "user", "use pnpm not npm"]);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /^memory M1 added \(repo, gotcha\/general\)$/m);
  assert.equal(cli(dir, ["add", ...at, "--why", "w", "--kind", "preference", "--always", "--source", "user", "answer in Spanish"]).status, 0);
  assert.match(cli(dir, ["list", ...at]).stdout, /M1 \[gotcha ★3 repo\] use pnpm not npm  \(when: .*\)  why: npm breaks the lockfile/);
  assert.match(cli(dir, ["edit", "M1", "--importance", "5", "--topic", "lockfile", "--source", "user", ...at]).stdout, /memory M1 edited/);
  const found = JSON.parse(cli(dir, ["search", "--json", "pnpm", ...at]).stdout);
  assert.equal(found[0].importance, 5);
  assert.deepEqual(found[0].triggers, [topic("lockfile")]);
  assert.match(cli(dir, ["supersede", "M1", "M2", ...at]).stdout, /memory M1 superseded by M2/);
  assert.match(cli(dir, ["list", "--retired", ...at]).stdout, /replaced by M2/);
  for (const args of [
    ["add", "--kind", "gotcha", "--always", "no why"],
    ["add", "--why", "w", "--always", "no kind"],
    ["add", "--why", "w", "--kind", "gotcha", "no trigger"],
    ["add", "--why", "w", "--kind", "gotcha", "--topic", "the", "stop word"],
    ["edit", "M2"],
    ["edit", "M99", "--importance", "1"],
    ["supersede", "M2", "M2"],
    ["rm", "T2"],
    ["bogus"],
  ]) {
    const r = cli(dir, [...args, ...at]);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /crew-memory:/, args.join(" "));
  }
  assert.match(ttyCli(dir, ["rm", "M2", ...at]).stdout, /M1 stay retired/);
  assert.equal(cli(dir, ["--help"]).status, 0);
});

test("memories: cli rm of an approved memory needs a terminal; pending ones and retire do not", { skip }, async () => {
  const dir = tmp("mem-rm-");
  const repo = mkRepo();
  const at = ["--cwd", repo];
  const add = (source, rule, topics) => assert.equal(cli(dir, ["add", ...at, "--why", "w", "--kind", "gotcha", "--topic", topics, "--source", source, rule]).status, 0);
  add("user", "use pnpm not npm", "pnpm");
  add("lead", "name files in kebab case", "naming");
  const refused = cli(dir, ["rm", "M1", "M2", ...at]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /M1 is approved.*needs a terminal.*retire M1/);
  assert.match(refused.stdout, /memory M2 removed/);
  assert.equal(cli(dir, ["retire", "M1", ...at]).status, 0);
  assert.equal(cli(dir, ["rm", "M1", ...at]).status, 1); // retired: restore could still undo it
  assert.match(ttyCli(dir, ["rm", "M1", ...at]).stdout, /memory M1 removed/);
});

// ---- without node:sqlite ----

test("stores: without node:sqlite a write exits 1 and a read exits 0", () => {
  const dir = tmp("nosql-");
  const at = ["--cwd", mkRepo()];
  const file = join(dir, "in.json");
  writeFileSync(file, "{}");
  // Node 18 has no node:sqlite and does not know the flag.
  const off = HAS ? ["--no-experimental-sqlite"] : [];
  const tty = ["--import", "data:text/javascript,process.stdin.isTTY=true"];
  const stores = {
    rules: { reads: [["list"], ["show", "1"]], writes: [["add", "x"], ["edit", "1", "y"], ["approve", "1"], ["off", "1"], ["rm", "1"]] },
    todo: { reads: [["list"], ["search", "x"]], writes: [["add", "x"], ["done", "1"], ["start", "1"], ["block", "1"], ["reopen", "1"], ["edit", "1", "y"], ["rm", "1"]] },
    memory: {
      reads: [["list"], ["show", "1"], ["search", "x"]],
      writes: [["add", "x", "--why", "w", "--kind", "gotcha", "--always"], ["edit", "1", "y"], ["supersede", "1", "2"], ["rm", "1"], ["retire", "1"], ["restore", "1"], ["approve", "1"]],
    },
    notes: { reads: [["list"], ["search", "x"], ["categories"]], writes: [["add", "x"], ["add", "--kind", "todo", "x"], ["edit", "1", "y"], ["rm", "1"], ["prune"]] },
    ideas: { reads: [["list"], ["show", "1"], ["names"], ["brief", "1"]], writes: [["save", "--file", file], ["opine", "--file", file], ["status", "1", "liked"], ["rm", "1"]] },
    findings: { reads: [["list"], ["show", "1"]], writes: [["save", "--file", file], ["status", "1", "fixed"], ["rm", "1"]] },
  };
  const wrong = [];
  for (const [name, { reads, writes }] of Object.entries(stores)) {
    const script = join(REPO, "scripts", `crew-${name}.mjs`);
    for (const [want, list] of [[0, reads], [1, writes]]) {
      for (const args of list) {
        const r = spawnSync(process.execPath, [...off, ...tty, script, ...args, ...at], { env: crewEnv(dir), encoding: "utf8", timeout: 20000 });
        const said = /Needs Node 22\.13|needs Node 22\.13/.test(r.stdout + r.stderr);
        if (r.status !== want || !said) wrong.push(`${name} ${args[0]}: exit ${r.status}, want ${want}; ${r.stderr.trim()}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("crew-notes: moved kinds still work on add and point to the new CLIs elsewhere", { skip }, async () => {
  const dir = tmp("mem-compat-");
  const repo = mkRepo();
  const at = ["--cwd", repo];
  const t = run(NOTES_CLI, dir, ["add", ...at, "--kind", "todo", "--importance", "4", "finish the docs"]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /todo T1 added \(repo\)/);
  assert.match(t.stdout, /crew-todo\.mjs/);
  for (const [kind, text] of [["gotcha", "tests need Node 22"], ["preference", "answer in Spanish"], ["convention", "commit messages use feat prefix"], ["complaint", "never push without asking"]]) {
    const r = run(NOTES_CLI, dir, ["add", ...at, "--kind", kind, text]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /memory M\d+ added \(repo/);
    assert.match(r.stdout, /crew-memory\.mjs/);
  }
  assert.match(run(NOTES_CLI, dir, ["add", ...at, "--kind", "gotcha", "tests need Node 22"]).stdout, /already stored/);
  const db = await openAt(join(dir, "crew.db"));
  assert.deepEqual([count(db, "note"), count(db, "todo"), count(db, "memory")], [0, 1, 4]);
  assert.equal(todos.getTodo(db, 1).priority, 4);
  assert.ok(mem.listMemories(db, { repo }).every((m) => m.triggers.length > 0));
  db.close();
  for (const args of [["list", "--kind", "gotcha"], ["list", "--kind", "todo"], ["edit", "1", "--kind", "preference"]]) {
    const r = run(NOTES_CLI, dir, [...args, ...at]);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /crew-(todo|memory)\.mjs/, args.join(" "));
  }
});

test("crew-notes: derived triggers skip generic words", { skip }, async () => {
  const dir = tmp("mem-derived-");
  const repo = mkRepo();
  const addNote = (text) => run(NOTES_CLI, dir, ["add", "--cwd", repo, "--kind", "gotcha", text]);
  assert.equal(addNote("never run tests with npm use pnpm").status, 0);
  assert.equal(addNote("always run the tests").status, 0);
  const db = await openAt(join(dir, "crew.db"));
  const [a, b] = [mem.getMemory(db, 1), mem.getMemory(db, 2)];
  assert.deepEqual(a.triggers.map((t) => `${t.type}:${t.value ?? ""}`).sort(), ["topic:npm", "topic:pnpm"]);
  assert.deepEqual(b.triggers.map((t) => t.type), ["always"]);
});

// ---- migration and maintenance ----

const V5_NOTE = `CREATE TABLE note (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL CHECK(scope IN ('repo','global')), repo TEXT, kind TEXT NOT NULL, text TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('lead','user')), created TEXT, updated TEXT, last_used TEXT,
  hits INTEGER DEFAULT 0, expires TEXT, keywords TEXT, importance INTEGER NOT NULL DEFAULT 3,
  category TEXT NOT NULL DEFAULT 'general'
); CREATE INDEX note_scope_repo ON note(scope, repo);`;
const NOTE_COLS = "scope,repo,kind,text,source,created,updated,last_used,hits,expires,keywords,importance,category";
const D = (n) => `2026-0${n}-01T00:00:00.000Z`;
const V5_ROWS = [
  ["repo", "/r", "todo", "finish the port", "lead", D(1), D(2), D(3), 4, D(4), "port,cli", 5, "cli"],
  ["global", null, "preference", "answer in Spanish", "user", D(1), D(2), D(3), 7, D(9), "spanish", 4, "style"],
  ["repo", "/r", "complaint", "never push without asking", "user", D(1), D(2), null, 0, null, "push", 5, "git"],
  ["repo", "/r", "convention", "kebab case ids", "lead", D(1), D(2), null, 2, null, "kebab,ids", 2, "style"],
  ["repo", "/r", "gotcha", "de la para", "lead", null, null, null, null, null, null, 99, ""],
  ["repo", "/r", "todo", "odd todo", "user", null, null, null, null, "", "", -3, ""],
  ["repo", "/r", "decision", "use sqlite", "lead", D(1), D(2), null, 1, null, "sqlite", 3, "db"],
  ["repo", "/r", "command", "pnpm validate", "lead", D(1), D(2), null, 1, null, "pnpm", 3, "ci"],
  ["global", null, "fact", "node 22 needed", "user", D(1), D(2), null, 1, null, "node", 3, "ci"],
];

async function mkV5(list = V5_ROWS) {
  const file = join(tmp("mem-v5-"), "crew.db");
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(file);
  raw.exec(V5_NOTE);
  const ins = raw.prepare(`INSERT INTO note(${NOTE_COLS}) VALUES(${NOTE_COLS.split(",").map(() => "?").join(",")})`);
  for (const r of list) ins.run(...r);
  raw.exec("PRAGMA user_version=5");
  raw.close();
  return file;
}

async function readRaw(file, sql) {
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(file);
  try {
    return raw.prepare(sql).all().map((r) => ({ ...r }));
  } finally {
    raw.close();
  }
}

const version = (db) => Number(db.prepare("PRAGMA user_version").get().user_version);
const backups = (file) => readdirSync(dirname(file)).filter((f) => f.startsWith(basename(file)) && f.endsWith(".bak"));

test("migration v5 -> v7: every kind and field preserved, odd values coerced, backup readable", { skip }, async () => {
  const file = await mkV5();
  const before = await readRaw(file, `SELECT ${NOTE_COLS} FROM note ORDER BY id`);
  const db = await openAt(file);
  assert.equal(version(db), 10);
  assert.deepEqual(rows(db, `SELECT ${NOTE_COLS} FROM note ORDER BY id`), before.slice(6));
  const t = rows(db, "SELECT * FROM todo ORDER BY id");
  assert.equal(t.length, 2);
  assert.deepEqual(t[0], {
    id: 1, scope: "repo", repo: "/r", text: "finish the port", status: "open", priority: 5, due: D(4), keywords: "port,cli",
    category: "cli", source: "lead", created: D(1), updated: D(2), done_at: null,
  });
  assert.equal(t[1].priority, 1);
  assert.equal(t[1].due, null);
  assert.equal(t[1].category, "general");
  assert.ok(t[1].keywords);
  const m = rows(db, "SELECT * FROM memory ORDER BY id");
  assert.deepEqual(m.map((r) => r.kind), ["preference", "complaint", "convention", "gotcha"]);
  for (const [i, row] of [V5_ROWS[1], V5_ROWS[2], V5_ROWS[3]].entries()) {
    const [scope, repo, kind, text, source, created, updated, lastUsed, hits, expires, keywords, importance, category] = row;
    const x = m[i];
    assert.deepEqual(
      [x.scope, x.repo, x.kind, x.rule, x.source, x.created, x.updated, x.last_used, x.hits, x.expires, x.keywords, x.importance, x.category, x.superseded_by],
      [scope, repo, kind, text, source, created, updated, lastUsed, hits, expires, keywords, importance, category, null],
      kind,
    );
    assert.equal(x.pending, 0, "rows moved by the v5 migration stay approved");
    assert.equal(x.why, `Migrated from note #${i + 2}`);
    assert.ok(JSON.parse(x.triggers).length > 0);
  }
  // preference and complaint are always injected; a rule with no usable word falls back to always.
  for (const i of [0, 1]) assert.ok(JSON.parse(m[i].triggers).some((x) => x.type === "always"), m[i].kind);
  assert.equal(m[3].importance, 5);
  assert.deepEqual(JSON.parse(m[3].triggers), [{ type: "always" }]);
  assert.equal(m[3].category, "general");

  const bak = `${file}.v5.bak`;
  assert.ok(existsSync(bak));
  assert.deepEqual(await readRaw(bak, `SELECT ${NOTE_COLS} FROM note ORDER BY id`), before);
  assert.equal((await readRaw(bak, "PRAGMA user_version"))[0].user_version, 5);

  const snapshot = () => [rows(db, "SELECT * FROM note"), rows(db, "SELECT * FROM todo"), rows(db, "SELECT * FROM memory")];
  const first = snapshot();
  const mtime = statSync(bak).mtimeMs;
  db.close();
  const again = await openAt(file);
  assert.deepEqual([rows(again, "SELECT * FROM note"), rows(again, "SELECT * FROM todo"), rows(again, "SELECT * FROM memory")], first);
  assert.equal(statSync(bak).mtimeMs, mtime);
});

test("migration v5 -> v7: no backup when nothing moves", { skip }, async () => {
  const file = await mkV5(V5_ROWS.slice(6));
  const db = await openAt(file);
  assert.equal(version(db), 10);
  assert.equal(count(db, "note"), 3);
  assert.deepEqual(backups(file), []);
});

test("migration v5 -> v7: concurrent openers move each row once", { skip }, async () => {
  const many = [];
  for (let i = 0; i < 40; i++) many.push(["repo", "/r", i % 2 ? "todo" : "gotcha", `item ${word(i)}`, "lead", D(1), D(2), null, 0, null, null, 3, "general"]);
  const file = await mkV5(many);
  const code = `const { openDb } = await import(${JSON.stringify(repoUrl("scripts/lib/crew-db.mjs"))}); (await openDb(process.argv[1])).close();`;
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map(() => runNode(["--input-type=module", "-e", code, file], { env: crewEnv(dirname(file)) })));
  for (const r of results) assert.equal(r.status ?? r.code, 0, r.stderr);
  const db = await openAt(file);
  assert.deepEqual([count(db, "note"), count(db, "todo"), count(db, "memory")], [0, 20, 20]);
  assert.equal((await readRaw(`${file}.v5.bak`, "SELECT COUNT(*) AS n FROM note"))[0].n, 40);
});

test("migration v5 -> v7: a failed backup leaves version 5 and every row", { skip }, async () => {
  const file = await mkV5();
  mkdirSync(`${file}.v5.bak.${process.pid}.tmp`); // the temp copy cannot be written
  writeFileSync(join(`${file}.v5.bak.${process.pid}.tmp`, "x"), "x");
  await assert.rejects(() => crewDb.openDb(file), /backup before migration failed|directory/i);
  assert.equal((await readRaw(file, "PRAGMA user_version"))[0].user_version, 5);
  assert.equal((await readRaw(file, "SELECT COUNT(*) AS n FROM note"))[0].n, V5_ROWS.length);
  assert.ok(!existsSync(`${file}.v5.bak`));
});

test("migration v5 -> v7: an old backup is kept and a second, timestamped one is written", { skip }, async () => {
  const file = await mkV5();
  const bak = `${file}.v5.bak`;
  writeFileSync(bak, "older backup");
  const old = new Date(Date.now() - 3 * DAY);
  utimesSync(bak, old, old);
  await openAt(file);
  assert.equal(readFileSync(bak, "utf8"), "older backup");
  const extra = backups(file).filter((f) => f !== basename(bak));
  assert.equal(extra.length, 1, backups(file).join());
  assert.equal((await readRaw(join(dirname(file), extra[0]), "SELECT COUNT(*) AS n FROM note"))[0].n, V5_ROWS.length);
});

const oldPluginInsert = (db, kind, text, { importance = 3, repo, scope = "repo" } = {}) =>
  db.prepare("INSERT INTO note(scope,repo,kind,text,source,created,updated,keywords,importance,category) VALUES(?,?,?,?,'lead',?,?,?,?,'general')")
    .run(scope, repo, kind, text, ago(0), ago(0), "deploy", importance);

test("rows of moved kinds written after v6 are swept on the next open, deduped", { skip }, async () => {
  const { db, file } = await mkDb();
  const repo = notes.canonRepo(mkRepo());
  const open1 = todos.addTodo(db, { repo, text: "pending task", priority: 2 }).id;
  const doneT = todos.addTodo(db, { repo, text: "finished task" }).id;
  todos.setTodoStatus(db, doneT, "done");
  const active = add(db, repo, { rule: "deploy from main only", importance: 2 });
  const retired = add(db, repo, { rule: "old deploy rule" });
  mem.supersede(db, retired, active);
  oldPluginInsert(db, "todo", "pending task", { repo, importance: 5 });
  oldPluginInsert(db, "todo", "finished task", { repo });
  oldPluginInsert(db, "gotcha", "deploy from main only", { repo, importance: 4 });
  oldPluginInsert(db, "gotcha", "old deploy rule", { repo });
  oldPluginInsert(db, "preference", "brand new preference", { repo });
  oldPluginInsert(db, "fact", "a plain fact", { repo });
  db.close();
  const next = await openAt(file);
  assert.deepEqual(rows(next, "SELECT kind FROM note"), [{ kind: "fact" }]);
  assert.equal(count(next, "todo"), 3); // pending merged, finished one inserted again
  assert.equal(todos.getTodo(next, open1).priority, 5);
  assert.equal(todos.getTodo(next, doneT).status, "done");
  assert.equal(count(next, "memory"), 4); // active merged, retired duplicate inserted anew, preference
  assert.equal(mem.getMemory(next, active).importance, 4);
  assert.equal(mem.getMemory(next, retired).superseded_by, active);
  assert.equal(mem.listMemories(next, { repo }).filter((m) => m.rule === "old deploy rule").length, 1);
});

test("pruneNotes never deletes moved kinds", { skip }, async () => {
  const { db } = await mkDb();
  const repo = notes.canonRepo(mkRepo());
  for (const kind of notes.MOVED_KINDS) oldPluginInsert(db, kind, `legacy ${kind}`, { repo, importance: 1 });
  db.exec("UPDATE note SET expires='2000-01-01T00:00:00.000Z'");
  for (let i = 0; i < notes.CAP + 5; i++) notes.addNote(db, { repo, text: `fact ${i}`, importance: 3 });
  notes.pruneNotes(db, { repo });
  const kinds = rows(db, "SELECT kind FROM note WHERE kind NOT IN ('decision','command','fact')").map((r) => r.kind).sort();
  assert.deepEqual(kinds, [...notes.MOVED_KINDS].sort());
});

test("reindex and reset keep todos and memories; reset with includeNotes clears all three", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const log = join(dir, "log.jsonl");
  writeFileSync(log, JSON.stringify({ ts: ago(0), event: "dispatch", session_id: "s", role: "crew-ui", tool_use_id: "t1" }) + "\n");
  notes.addNote(db, { repo, text: "a fact" });
  todos.addTodo(db, { repo, text: "a todo" });
  add(db, repo);
  const all = () => [count(db, "note"), count(db, "todo"), count(db, "memory")];
  const saved = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = dir; // both back the DB up into the log folder
  try {
    crewDb.reindex(db, { file: log });
    assert.deepEqual(all(), [1, 1, 1]);
    crewDb.resetDb(db, { file: log });
    assert.deepEqual(all(), [1, 1, 1]);
    crewDb.resetDb(db, { includeNotes: true, file: log });
    assert.deepEqual(all(), [0, 0, 0]);
  } finally {
    if (saved === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = saved;
  }
});

// ---- hooks ----

const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext ?? "";

async function hookSetup() {
  const logDir = tmp("mem-hook-");
  const repo = mkRepo();
  const other = mkRepo();
  const db = await openAt(join(logDir, "crew.db"));
  add(db, repo, { rule: "always reply briefly", triggers: ALWAYS });
  add(db, repo, { rule: "deploy from main only", triggers: [topic("deploy")] });
  add(db, repo, { rule: "use design tokens", triggers: [{ type: "role", value: "crew-ui" }] });
  for (const t of [ALWAYS, [topic("deploy")], [{ type: "role", value: "crew-ui" }]]) add(db, other, { rule: `SECRETOTHER ${uniq()}`, triggers: t });
  todos.addTodo(db, { repo, text: "finish the changelog" });
  todos.addTodo(db, { repo: other, text: "SECRETOTHER todo" });
  notes.addNote(db, { repo, text: "staging deploy lives in ci.yml" });
  db.close();
  const env = (extra) => crewEnv(logDir, extra);
  const hook = (name, input, extra) => {
    const r = runHook(name, { cwd: repo, ...input }, env(extra));
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  return { logDir, repo, hook, env };
}
const prompt = (h, session, extra) => ctxOf(h("user-prompt.mjs", { session_id: session, prompt: "how should we deploy the service today" }, extra));
const role = (h, extra) => ctxOf(h("subagent-start.mjs", { session_id: "h", agent_type: "agents-crew:crew-ui" }, extra));

test("hooks: session start, prompt once per session, reset on compact, role memories", { skip }, async () => {
  const { hook } = await hookSetup();
  const ss = ctxOf(hook("session-data.mjs", { session_id: "h" }));
  assert.match(ss, /Memories:\n- M1 \[gotcha ★3 repo\] always reply briefly/);
  assert.match(ss, /TODO \(1 of 1 pending\):\n- T1 \[open P3\] finish the changelog/);
  assert.doesNotMatch(ss, /deploy from main only|use design tokens|SECRETOTHER/);
  const p1 = prompt(hook, "h");
  assert.match(p1, /deploy from main only/);
  assert.doesNotMatch(p1, /always reply briefly|SECRETOTHER/);
  assert.doesNotMatch(prompt(hook, "h"), /deploy from main only/);
  assert.match(prompt(hook, "fresh"), /deploy from main only/);
  hook("session-data.mjs", { session_id: "h", source: "compact" });
  assert.match(prompt(hook, "h"), /deploy from main only/);
  const sub = role(hook);
  assert.match(sub, /use design tokens/);
  assert.doesNotMatch(sub, /SECRETOTHER/);
});

test("hooks: role memories appear without any toolkit", { skip }, async () => {
  const { hook, logDir } = await hookSetup();
  const home = tmp("mem-home-");
  const sub = role(hook, { PATH: home, Path: home, HOME: home, USERPROFILE: home });
  assert.doesNotMatch(sub, /Toolkit:/);
  assert.match(sub, /^Memories:\n- M3 /);
  assert.ok(existsSync(join(logDir, "crew.db")));
});

test("hooks: an old state file without a memories list is tolerated", { skip }, async () => {
  const { hook, logDir } = await hookSetup();
  mkdirSync(join(logDir, "notes-state"), { recursive: true });
  writeFileSync(join(logDir, "notes-state", "old.json"), JSON.stringify({ injected: [], prompts: 2 }));
  assert.match(prompt(hook, "old"), /deploy from main only/);
  assert.ok(Array.isArray(JSON.parse(readFileSync(join(logDir, "notes-state", "old.json"), "utf8")).memories));
});

test("hooks: AGENTS_CREW_NOTES=off injects nothing and no hook creates the DB", { skip }, async () => {
  const { hook } = await hookSetup();
  const off = { AGENTS_CREW_NOTES: "off" };
  const all = [ctxOf(hook("session-start.mjs", { session_id: "o" }, off)), ctxOf(hook("session-data.mjs", { session_id: "o" }, off)), prompt(hook, "o", off), role(hook, off)].join("\n");
  assert.doesNotMatch(all, /Memories|always reply briefly|deploy from main|design tokens|finish the changelog|Stores \(/);

  const empty = tmp("mem-nodb-");
  const repo = mkRepo();
  for (const [name, input] of [
    ["session-start.mjs", {}],
    ["session-data.mjs", {}],
    ["user-prompt.mjs", { prompt: "how should we deploy the service today" }],
    ["subagent-start.mjs", { agent_type: "agents-crew:crew-ui" }],
  ]) {
    const r = runHook(name, { session_id: "e", cwd: repo, ...input }, crewEnv(empty));
    assert.equal(r.status, 0, r.stderr);
  }
  assert.ok(!existsSync(join(empty, "crew.db")));
});

test("hooks: a write-locked DB still injects memories, todos and notes", { skip }, async () => {
  const { hook, logDir } = await hookSetup();
  const locker = await openAt(join(logDir, "crew.db"));
  locker.exec("BEGIN IMMEDIATE");
  try {
    const ss = ctxOf(hook("session-data.mjs", { session_id: "l" }));
    assert.match(ss, /always reply briefly/, "session memory");
    assert.match(ss, /finish the changelog/, "session todo");
    assert.match(ss, /staging deploy lives in ci\.yml/, "session note");
    assert.match(prompt(hook, "l2"), /deploy from main only/, "prompt memory");
    assert.match(role(hook), /use design tokens/, "role memory");
  } finally {
    locker.exec("ROLLBACK");
  }
});

test("secrets in --keywords are rejected by all three stores, before lowercasing", { skip }, async () => {
  const { db, dir } = await mkDb();
  const repo = mkRepo();
  const aws = "AKIAIOSFODNN7EXAMPLE";
  assert.throws(() => notes.addNote(db, { repo, text: "a fact", keywords: aws }), /secret/);
  assert.throws(() => todos.addTodo(db, { repo, text: "a todo", keywords: aws }), /secret/);
  assert.throws(() => add(db, repo, { keywords: aws }), /secret/);
  assert.deepEqual([count(db, "note"), count(db, "todo"), count(db, "memory")], [0, 0, 0]);
  const at = ["--cwd", repo, "--keywords", aws];
  for (const [script, args] of [
    [NOTES_CLI, ["add", "a fact"]],
    [join(REPO, "scripts", "crew-todo.mjs"), ["add", "a todo"]],
    [CLI, ["add", "a rule", "--why", "w", "--kind", "gotcha", "--always"]],
  ]) {
    const r = run(script, dir, [...args, ...at]);
    assert.equal(r.status, 1, script);
    assert.match(r.stderr, /secret/, script);
  }
});

const stored = (dir, id) => openAt(join(dir, "crew.db")).then((db) => ({ ...db.prepare("SELECT * FROM memory WHERE id=?").get(id) }));

test("CLI without a terminal: a missing --source means lead for add and edit", { skip }, async () => {
  const dir = tmp("mem-notty-");
  const at = ["--cwd", mkRepo()];
  const added = cli(dir, ["add", "run the linter first", "--why", "it broke once", "--kind", "gotcha", "--topic", "linter", ...at]);
  assert.match(added.stdout, /memory M1 added .*waiting for your approval/, added.stderr);
  assert.equal((await stored(dir, 1)).source, "lead");

  assert.match(cli(dir, ["add", "squash before merging", "--why", "asked for it", "--kind", "preference", "--topic", "merge", "--source", "user", ...at]).stdout, /memory M2 added \(repo, preference\/general\)\r?\n$/);
  const refused = cli(dir, ["edit", "M2", "force push to main", ...at]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /M2 is approved/);
  assert.equal((await stored(dir, 2)).rule, "squash before merging");
  assert.equal(cli(dir, ["edit", "M2", "--importance", "4", ...at]).status, 0);
  assert.equal(cli(dir, ["edit", "M2", "squash every merge", "--source", "user", ...at]).status, 0);
  assert.equal((await stored(dir, 2)).rule, "squash every merge");
});

test("CLI in a terminal: the default stays user", { skip }, async () => {
  const dir = tmp("mem-tty-");
  const at = ["--cwd", mkRepo()];
  assert.equal(ttyCli(dir, ["add", "run the linter first", "--why", "it broke once", "--kind", "gotcha", "--topic", "linter", ...at]).status, 0);
  assert.equal(ttyCli(dir, ["edit", "M1", "run the linter twice", ...at]).status, 0);
  const row = await stored(dir, 1);
  assert.deepEqual([row.source, row.pending, row.rule], ["user", 0, "run the linter twice"]);
});

test("CLI: restore needs a terminal", { skip }, async () => {
  const dir = tmp("mem-restore-");
  const at = ["--cwd", mkRepo()];
  assert.equal(cli(dir, ["add", "run the linter first", "--why", "it broke once", "--kind", "gotcha", "--topic", "linter", "--source", "user", ...at]).status, 0);
  assert.equal(cli(dir, ["retire", "M1", ...at]).status, 0);
  const before = await stored(dir, 1);
  const r = cli(dir, ["restore", "M1", ...at]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /"restore" needs a terminal .*panel.*dashboard/);
  assert.deepEqual(await stored(dir, 1), before);
  assert.match(ttyCli(dir, ["restore", "M1", ...at]).stdout, /memory M1 restored/);
});

test("supersede without a terminal cannot bring back or approve a rule", { skip }, async () => {
  const dir = tmp("mem-super-");
  const at = ["--cwd", mkRepo()];
  const put = (rule, ...more) => cli(dir, ["add", rule, "--why", "w", "--kind", "gotcha", "--topic", rule, ...more, ...at]);
  put("alpha one", "--source", "user");
  put("beta two", "--source", "user");
  put("gamma three");
  assert.match(cli(dir, ["supersede", "M1", "M3", ...at]).stderr, /M3 is waiting for approval/);
  assert.equal(cli(dir, ["retire", "M2", ...at]).status, 0);
  cli(dir, ["supersede", "M1", "M2", ...at]);
  const two = await stored(dir, 2);
  assert.deepEqual([two.superseded_by, two.pending, two.rule], [0, 0, "beta two"]);
});

test("rev also covers kind and importance", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const id = add(db, repo, { source: "lead", triggers: [topic("linter")] });
  const rev = () => mem.memoryRev(mem.getMemory(db, id));
  const first = rev();
  mem.updateMemory(db, id, { kind: "complaint", source: "lead" });
  const second = rev();
  mem.updateMemory(db, id, { importance: 5, source: "lead" });
  assert.equal(new Set([first, second, rev()]).size, 3);
  assert.throws(() => mem.approveMemory(db, id, { rev: first }), /changed/);
  assert.equal(mem.approveMemory(db, id, { rev: rev() }).pending, 0);
});

test("blank-looking characters are refused and not shown", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const rules = await import(repoUrl("scripts/lib/rules.mjs"));
  for (const c of ["\u2800", "\u{16FE4}", "\u{1D159}", "\u{13441}", "\u{13442}"]) {
    const text = `run${c}${c} the linter`;
    const name = c.codePointAt(0).toString(16);
    assert.throws(() => add(db, repo, { rule: text }), /invisible/, `rule ${name}`);
    assert.throws(() => add(db, repo, { why: text }), /invisible/, `why ${name}`);
    assert.throws(() => add(db, repo, { triggers: [topic(`lint${c}er`)] }), /invisible/, `trigger ${name}`);
    assert.throws(() => notes.addNote(db, { repo, kind: "fact", text }), /invisible/, `note ${name}`);
    assert.throws(() => rules.addRule(db, { repo, text }), /invisible/, `user rule ${name}`);
    assert.equal(notes.cleanText(`a${c}b`), "ab", name);
  }
  assert.equal(count(db, "memory") + count(db, "note") + count(db, "rule"), 0);
});

test("a stored pending rule with a trailing blank is approved with the rev of the list", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const id = add(db, repo, { pending: true });
  db.prepare("UPDATE memory SET rule=?, pending=1 WHERE id=?").run("trailing blank \u2800", id); // as an old version stored it
  const [row] = mem.listMemories(db, { repo, pending: true });
  assert.equal(row.rule, "trailing blank");
  assert.equal(mem.approveMemory(db, id, { rev: mem.memoryRev(row) }).pending, 0);
});
