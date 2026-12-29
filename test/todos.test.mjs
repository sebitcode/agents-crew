import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { REPO, crewEnv, repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS = await sqliteAvailable();
const skip = HAS ? false : "node:sqlite missing";

const todos = await import(repoUrl("scripts/lib/todos.mjs"));
const notes = await import(repoUrl("scripts/lib/notes.mjs"));
const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));

const CLI = join(REPO, "scripts", "crew-todo.mjs");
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

function mkRepo() {
  const d = tmp("todos-repo-");
  mkdirSync(join(d, ".git"));
  return d;
}

async function mkDb() {
  const d = await crewDb.openDb(join(tmp("todos-db-"), "crew.db"));
  open.push(d);
  return { db: d };
}

const cli = (dir, args) => spawnSync(process.execPath, [CLI, ...args], { env: crewEnv(dir), encoding: "utf8", timeout: 20000 });
const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

test("todos: add, statuses and done_at", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const { id, existed } = todos.addTodo(db, { repo, text: "  ship   the\nrelease " });
  assert.equal(existed, false);
  let t = todos.getTodo(db, id);
  assert.equal(t.text, "ship the release");
  assert.equal(t.status, "open");
  assert.equal(t.priority, 3);
  assert.equal(t.scope, "repo");
  assert.equal(t.done_at, null);
  for (const s of ["doing", "blocked", "done"]) {
    assert.equal(todos.setTodoStatus(db, id, s), true);
    assert.equal(todos.getTodo(db, id).status, s);
  }
  const doneAt = todos.getTodo(db, id).done_at;
  assert.ok(doneAt);
  todos.updateTodo(db, id, { priority: 5 });
  assert.equal(todos.getTodo(db, id).done_at, doneAt); // staying done keeps the date
  todos.setTodoStatus(db, id, "open");
  assert.equal(todos.getTodo(db, id).done_at, null);
  assert.equal(todos.setTodoStatus(db, 999, "done"), false);
  assert.throws(() => todos.setTodoStatus(db, id, "later"), RangeError);
});

test("todos: invalid input is rejected and nothing is stored", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  for (const o of [
    { text: "  " },
    { text: "x".repeat(301) },
    { text: "key AKIAIOSFODNN7EXAMPLE" },
    { text: "a", priority: 0 },
    { text: "a", priority: 6 },
    { text: "a", due: "soon" },
    { text: "a", scope: "nope" },
    { text: "a", source: "robot" },
    { text: "a", keywords: "Bad Word" },
    { text: "a", category: "!!" },
  ]) assert.throws(() => todos.addTodo(db, { repo, ...o }), RangeError, JSON.stringify(o));
  assert.throws(() => todos.addTodo(db, { text: "a" }), /repo/);
  assert.equal(todos.listTodos(db, { all: true }).length, 0);
});

test("todos: secrets in keywords are rejected", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const key = "ghp_" + "a1".repeat(12);
  assert.throws(() => todos.addTodo(db, { repo, text: "rotate the key", keywords: key }), /secret|invalid keyword/);
  assert.throws(() => todos.addTodo(db, { repo, text: "rotate the key", keywords: "sk-" + "abcd1234".repeat(3) }), /secret/);
  assert.equal(todos.listTodos(db, { repo }).length, 0);
});

test("todos: order is status, due (none last), priority, newest", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const add = (text, o = {}) => todos.addTodo(db, { repo, text, ...o }).id;
  const plainOld = add("plain old");
  const plainNew = add("plain new");
  db.prepare("UPDATE todo SET created=? WHERE id=?").run(ago(2), plainOld);
  const high = add("high", { priority: 5 });
  const dueLater = add("due later", { due: "9d", priority: 1 });
  const dueSoon = add("due soon", { due: "2d", priority: 1 });
  const blocked = add("blocked", { priority: 5, due: "1d" });
  const doing = add("doing", { priority: 1 });
  todos.setTodoStatus(db, blocked, "blocked");
  todos.setTodoStatus(db, doing, "doing");
  assert.deepEqual(todos.listTodos(db, { repo }).map((r) => r.id), [doing, dueSoon, dueLater, high, plainNew, plainOld, blocked]);
});

test("todos: overdue lines and due clearing", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const today = new Date().toISOString().slice(0, 10);
  const past = todos.addTodo(db, { repo, text: "past", due: "2020-01-01" }).id;
  const now = todos.addTodo(db, { repo, text: "today", due: today }).id;
  assert.equal(todos.todoLine(todos.getTodo(db, past)), `- T${past} [open P3 due 2020-01-01 overdue] past`);
  // A date without a time is not overdue until the day ends.
  assert.equal(todos.isOverdue(todos.getTodo(db, now)), false);
  todos.setTodoStatus(db, past, "done");
  assert.doesNotMatch(todos.todoLine(todos.getTodo(db, past)), /overdue/);
  todos.updateTodo(db, now, { due: "none" });
  assert.equal(todos.getTodo(db, now).due, null);
});

test("todos: prune removes only done todos older than 30 days", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const add = (text) => todos.addTodo(db, { repo, text }).id;
  const oldDone = add("old done");
  const freshDone = add("fresh done");
  const stale = ["open", "doing", "blocked"].map((s) => {
    const id = add(`old ${s}`);
    todos.setTodoStatus(db, id, s);
    db.prepare("UPDATE todo SET created=?, updated=?, done_at=?, due=? WHERE id=?").run(ago(400), ago(400), ago(400), ago(400), id);
    return id;
  });
  for (const id of [oldDone, freshDone]) todos.setTodoStatus(db, id, "done");
  db.prepare("UPDATE todo SET done_at=? WHERE id=?").run(ago(31), oldDone);
  db.prepare("UPDATE todo SET done_at=? WHERE id=?").run(ago(29), freshDone);
  assert.equal(todos.pruneTodos(db), 1);
  assert.equal(todos.getTodo(db, oldDone), null);
  for (const id of [freshDone, ...stale]) assert.ok(todos.getTodo(db, id), String(id));
});

test("todos: unfinished todos have no cap", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  for (let i = 0; i < notes.CAP + 20; i++) todos.addTodo(db, { repo, text: `task ${i}` });
  todos.pruneTodos(db);
  assert.equal(todos.listTodos(db, { repo }).length, notes.CAP + 20);
});

test("todos: duplicate text refreshes the unfinished one, not a done one", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const a = todos.addTodo(db, { repo, text: "fix  the build", priority: 2, keywords: "build" });
  todos.setTodoStatus(db, a.id, "doing");
  const b = todos.addTodo(db, { repo, text: "fix the build", due: "3d", keywords: "ci" });
  assert.equal(b.existed, true);
  assert.equal(b.id, a.id);
  const t = todos.getTodo(db, a.id);
  assert.equal(t.status, "doing");
  assert.equal(t.priority, 2); // unchanged when not given
  assert.ok(t.due);
  assert.deepEqual(t.keywords, ["build", "ci"]);
  assert.notEqual(todos.addTodo(db, { repo: mkRepo(), text: "fix the build" }).id, a.id);
  todos.setTodoStatus(db, a.id, "done");
  const c = todos.addTodo(db, { repo, text: "fix the build" });
  assert.equal(c.existed, false);
  assert.notEqual(c.id, a.id);
});

test("todos: reopening a done todo with an identical unfinished one is refused", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const old = todos.addTodo(db, { repo, text: "write docs" }).id;
  todos.setTodoStatus(db, old, "done");
  const cur = todos.addTodo(db, { repo, text: "write docs" }).id;
  for (const status of ["open", "doing", "blocked"]) {
    assert.throws(() => todos.setTodoStatus(db, old, status), new RegExp(`T${cur}\\b`), status);
    assert.equal(todos.getTodo(db, old).status, "done", status);
  }
});

test("todos: ids are never reused; search and visibility", { skip }, async () => {
  const { db } = await mkDb();
  const a = mkRepo();
  const b = mkRepo();
  const id = todos.addTodo(db, { repo: a, text: "migrar la base de datos" }).id;
  todos.addTodo(db, { repo: b, text: "other repo migration" });
  const g = todos.addTodo(db, { scope: "global", text: "global chore" }).id;
  assert.deepEqual(todos.listTodos(db, { repo: a }).map((r) => r.id).sort(), [id, g].sort());
  assert.equal(todos.listTodos(db, { repo: a, all: true }).length, 3);
  assert.deepEqual(todos.searchTodos(db, { repo: a, query: "MIGRÁR" }).map((r) => r.id), [id]);
  assert.deepEqual(todos.searchTodos(db, { repo: a, query: "the of" }), []);
  todos.removeTodo(db, g);
  assert.ok(todos.addTodo(db, { repo: a, text: "next" }).id > g);
});

test("todos: cli add, status changes, list, search and errors", { skip }, () => {
  const dir = tmp("todos-cli-");
  const repo = mkRepo();
  const at = ["--cwd", repo];
  const add = cli(dir, ["add", ...at, "--priority", "4", "--due", "2020-01-01", "publish", "package"]);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /^todo T1 added \(repo\)$/m);
  assert.match(cli(dir, ["add", ...at, "publish package"]).stdout, /todo T1 updated/);
  assert.match(cli(dir, ["list", ...at]).stdout, /^T1 \[open P4 due 2020-01-01 overdue\] publish package$/m);
  for (const [cmd, status] of [["start", "doing"], ["block", "blocked"], ["done", "done"], ["reopen", "open"]]) {
    assert.match(cli(dir, [cmd, "T1", ...at]).stdout, new RegExp(`todo T1 ${status}`), cmd);
  }
  assert.equal(cli(dir, ["done", "1", ...at]).status, 0);
  assert.match(cli(dir, ["list", ...at]).stdout, /no pending todos/);
  assert.match(cli(dir, ["list", "--done", ...at]).stdout, /T1 \[done/);
  assert.equal(JSON.parse(cli(dir, ["search", "--json", ...at, "package"]).stdout)[0].id, 1);
  assert.match(cli(dir, ["edit", "T1", "--status", "open", "--due", "none", ...at]).stdout, /todo T1 edited/);
  for (const args of [["add"], ["done", "T99"], ["done", "N1"], ["edit", "T1"], ["add", "--priority", "9", "x"], ["start", "1", "2"], ["bogus"]]) {
    const r = cli(dir, [...args, ...at]);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /crew-todo:/, args.join(" "));
  }
  assert.match(cli(dir, ["rm", "T1", ...at]).stdout, /todo T1 removed/);
  assert.equal(cli(dir, ["--help"]).status, 0);
});
