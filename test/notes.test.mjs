import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { REPO, crewEnv, repoUrl, rmTemp, runHook, sqliteAvailable, tempDir } from "./helpers.mjs";
import { spawnSync } from "node:child_process";

const HAS = await sqliteAvailable();
const skip = HAS ? false : "node:sqlite needs Node 22.13+";

const notes = await import(repoUrl("scripts/lib/notes.mjs"));
const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));

const CLI = join(REPO, "scripts", "crew-notes.mjs");
const dirs = [];
const open = [];
test.after(() => {
  for (const d of open) {
    try {
      d.close();
    } catch {
      // Already closed.
    }
  }
  for (const d of dirs) rmTemp(d);
});

const tmp = (p) => {
  const d = tempDir(p);
  dirs.push(d);
  return d;
};
// A temp "repo" (has .git) with a src subfolder.
function mkRepo() {
  const d = tmp("notes-repo-");
  mkdirSync(join(d, ".git"));
  mkdirSync(join(d, "src"));
  return d;
}
async function mkDb() {
  const dir = tmp("notes-db-");
  const db = await crewDb.openDb(join(dir, "crew.db"));
  open.push(db);
  return { dir, db };
}
const cli = (dir, args, extra = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { env: crewEnv(dir, extra), encoding: "utf8", timeout: 20000 });
const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

test("notes: add, list and rm", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const id = notes.addNote(db, { repo, kind: "gotcha", text: "  run   pnpm\n test  ", source: "lead" });
  assert.ok(id > 0);
  const rows = notes.listNotes(db, { repo });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "run pnpm test"); // whitespace collapsed
  assert.equal(rows[0].scope, "repo");
  assert.equal(rows[0].source, "lead");
  assert.equal(rows[0].kind, "gotcha");
  assert.equal(rows[0].hits, 0);
  assert.equal(notes.removeNote(db, id), true);
  assert.equal(notes.removeNote(db, id), false);
  assert.equal(notes.listNotes(db, { repo }).length, 0);
  assert.equal(notes.updateNote(db, 999, { text: "x" }), false);
});

test("notes: update changes text and kind", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const id = notes.addNote(db, { repo, text: "old" });
  assert.equal(notes.updateNote(db, id, { text: "new text", kind: "decision" }), true);
  const [r] = notes.listNotes(db, { repo });
  assert.equal(r.text, "new text");
  assert.equal(r.kind, "decision");
  assert.throws(() => notes.updateNote(db, id, { kind: "bogus" }), RangeError);
});

test("notes: invalid input is rejected", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  assert.throws(() => notes.addNote(db, { repo, text: "   " }), /empty/);
  assert.throws(() => notes.addNote(db, { repo, text: "x", kind: "nope" }), RangeError);
  assert.throws(() => notes.addNote(db, { repo, text: "x", scope: "nope" }), RangeError);
  assert.throws(() => notes.addNote(db, { repo, text: "x", source: "robot" }), RangeError);
  assert.throws(() => notes.addNote(db, { repo, text: "x", expires: "never-ever" }), RangeError);
  assert.throws(() => notes.addNote(db, { text: "x" }), /repo/); // repo scope needs a repo
});

test("notes: dedupe by normalised text per scope and repo", { skip }, async () => {
  const { db } = await mkDb();
  const a = mkRepo();
  const b = mkRepo();
  const r1 = notes.addNoteResult(db, { repo: a, text: "same  fact" });
  const r2 = notes.addNoteResult(db, { repo: a, text: " same fact " });
  assert.equal(r1.existed, false);
  assert.equal(r2.existed, true);
  assert.equal(r2.id, r1.id);
  assert.equal(notes.listNotes(db, { repo: a }).length, 1);
  // Different repo and global are separate notes.
  const r3 = notes.addNoteResult(db, { repo: b, text: "same fact" });
  const r4 = notes.addNoteResult(db, { scope: "global", text: "same fact" });
  assert.notEqual(r3.id, r1.id);
  assert.notEqual(r4.id, r1.id);
  assert.equal(notes.addNoteResult(db, { scope: "global", text: "same fact" }).id, r4.id);
});

test("notes: secrets are rejected", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const bad = [
    "key is sk-abcdefghijklmnop1234",
    "token ghp_abcdefghijklmnopqrstuv",
    "aws AKIAABCDEFGHIJKLMNOP",
    "-----BEGIN PRIVATE KEY-----",
    "hash " + "a1b2c3d4e5".repeat(4),
    "login with password=hunter2",
    "blob " + "AbCdEfGh1234".repeat(4),
  ];
  for (const text of bad) assert.throws(() => notes.addNote(db, { repo, text }), /secret/, text);
  assert.equal(notes.listNotes(db, { repo }).length, 0);
  // Normal text with a path or a short hash is fine.
  notes.addNote(db, { repo, text: "config lives in scripts/hooks/lib.mjs, commit 02a71b7" });
  assert.equal(notes.listNotes(db, { repo }).length, 1);
});

test("notes: text limit is 300 chars after trimming", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  assert.ok(notes.addNote(db, { repo, text: "  " + "w".repeat(300) + "  " }) > 0);
  assert.throws(() => notes.addNote(db, { repo, text: "w".repeat(301) }), /max 300/);
  assert.ok(notes.addNote(db, { repo, text: "a" }) > 0); // 1 char is fine
});

test("notes: expiry and prune", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const gone = notes.addNote(db, { repo, text: "old", expires: ago(1) });
  const keep = notes.addNote(db, { repo, text: "later", expires: "7d" });
  const forever = notes.addNote(db, { repo, text: "forever" });
  // contextNotes already hides expired rows.
  assert.deepEqual(notes.contextNotes(db, repo, 1600, { touch: false }).ids.sort(), [keep, forever].sort());
  const res = notes.pruneNotes(db, { repo });
  assert.equal(res.expired, 1);
  assert.deepEqual(
    notes.listNotes(db, { repo }).map((r) => r.id).sort(),
    [keep, forever].sort(),
  );
  assert.ok(!notes.listNotes(db, { repo }).some((r) => r.id === gone));
  assert.equal(notes.parseExpires("2d", 0), new Date(2 * 86_400_000).toISOString());
});

test("notes: caps drop the lowest score, lead before user", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  // 40 user notes of the lowest kind, then 3 lead notes of the highest kind: lead goes first anyway.
  const userIds = [];
  for (let i = 0; i < notes.CAP; i++) userIds.push(notes.addNote(db, { repo, kind: "todo", source: "user", text: `user ${i}` }));
  const leadIds = [];
  for (let i = 0; i < 3; i++) leadIds.push(notes.addNote(db, { repo, kind: "gotcha", source: "lead", text: `lead ${i}` }));
  const res = notes.pruneNotes(db, { repo });
  assert.equal(res.dropped, 3);
  const left = notes.listNotes(db, { repo });
  assert.equal(left.length, notes.CAP);
  assert.ok(left.every((r) => r.source === "user"));
  assert.ok(leadIds.every((id) => !left.some((r) => r.id === id)));
  // Within one source, the lowest score (kind) goes first.
  const { db: db2 } = await mkDb();
  const lowA = notes.addNote(db2, { repo, kind: "todo", source: "lead", text: "low todo" });
  for (let i = 0; i < notes.CAP; i++) notes.addNote(db2, { repo, kind: "gotcha", source: "lead", text: `high ${i}` });
  notes.pruneNotes(db2, { repo });
  const left2 = notes.listNotes(db2, { repo });
  assert.equal(left2.length, notes.CAP);
  assert.ok(!left2.some((r) => r.id === lowA));
  // Global has its own cap, separate from the repo one.
  const { db: db3 } = await mkDb();
  for (let i = 0; i < notes.CAP + 2; i++) notes.addNote(db3, { scope: "global", text: `g ${i}` });
  for (let i = 0; i < 5; i++) notes.addNote(db3, { repo, text: `r ${i}` });
  assert.equal(notes.pruneNotes(db3, { repo }).dropped, 2);
  assert.equal(notes.listNotes(db3, { repo, scope: "global" }).length, notes.CAP);
  assert.equal(notes.listNotes(db3, { repo, scope: "repo" }).length, 5);
});

test("notes: contextNotes order, maxChars cut and hits bump", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const fact = notes.addNote(db, { repo, kind: "fact", text: "a fact" });
  const todo = notes.addNote(db, { repo, kind: "todo", text: "a todo" });
  const gotcha = notes.addNote(db, { scope: "global", kind: "gotcha", text: "a gotcha" });
  const conv = notes.addNote(db, { repo, kind: "convention", text: "a convention" });
  const dec = notes.addNote(db, { repo, kind: "decision", text: "a decision" });
  const cmd = notes.addNote(db, { repo, kind: "command", text: "a command" });
  const all = notes.contextNotes(db, repo);
  assert.deepEqual(all.ids, [gotcha, conv, dec, cmd, fact, todo]);
  assert.equal(all.count, 6);
  assert.equal(all.shown, 6);
  assert.equal(all.lines[0], `- #${gotcha} [gotcha/global] a gotcha`);
  assert.equal(all.lines[1], `- #${conv} [convention/repo] a convention`);
  // The hits bump: every shown note, once per call.
  const hits = (id) => Number(db.prepare("SELECT hits FROM note WHERE id=?").get(id).hits);
  assert.equal(hits(gotcha), 1);
  assert.ok(db.prepare("SELECT last_used FROM note WHERE id=?").get(todo).last_used);
  // A small budget keeps the highest priority notes and bumps only those.
  const small = notes.contextNotes(db, repo, all.lines[0].length + 1 + all.lines[1].length);
  assert.deepEqual(small.ids, [gotcha, conv]);
  assert.equal(small.count, 6);
  assert.equal(small.shown, 2);
  assert.ok(small.lines.join("\n").length <= all.lines[0].length + 1 + all.lines[1].length);
  assert.equal(hits(gotcha), 2);
  assert.equal(hits(todo), 1);
  // touch:false leaves the counters alone.
  notes.contextNotes(db, repo, 1600, { touch: false });
  assert.equal(hits(gotcha), 2);
  // Nothing fits: no lines, no bump.
  const none = notes.contextNotes(db, repo, 5);
  assert.equal(none.shown, 0);
  assert.equal(none.count, 6);
});

test("notes: repo and global isolation across two repos", { skip }, async () => {
  const { db } = await mkDb();
  const a = mkRepo();
  const b = mkRepo();
  notes.addNote(db, { repo: a, text: "only in a" });
  notes.addNote(db, { repo: b, text: "only in b" });
  notes.addNote(db, { scope: "global", text: "everywhere" });
  const texts = (repo, o = {}) => notes.listNotes(db, { repo, ...o }).map((r) => r.text).sort();
  assert.deepEqual(texts(a), ["everywhere", "only in a"]);
  assert.deepEqual(texts(b), ["everywhere", "only in b"]);
  assert.deepEqual(texts(a, { all: true }), ["everywhere", "only in a", "only in b"]);
  assert.deepEqual(notes.contextNotes(db, a, 1600, { touch: false }).lines.map((l) => l.replace(/^- #\d+ /, "")).sort(), [
    "[fact/global] everywhere",
    "[fact/repo] only in a",
  ]);
  // The repo key comes from the nearest .git, so a subfolder is the same repo.
  assert.equal(notes.repoRoot(join(a, "src")), notes.repoRoot(a));
  assert.notEqual(notes.repoRoot(a), notes.repoRoot(b));
  // No .git anywhere up: the folder itself.
  assert.equal(notes.repoRoot(join(a, "src")), notes.canonRepo(a));
  if (process.platform === "win32") assert.equal(notes.canonRepo("C:\\Foo\\Bar"), "c:/foo/bar");
});

test("notes: cli --help, unknown flag, add, list and rm", { skip }, async () => {
  const dir = tmp("notes-cli-");
  const repo = mkRepo();
  const help = cli(dir, ["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/crew-notes\.mjs/);

  const bad = cli(dir, ["list", "--bogus"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown flag --bogus/);
  assert.equal(bad.stderr.trim().split("\n").length, 1);

  const add = cli(dir, ["add", "--cwd", repo, "--kind", "gotcha", "use", "pnpm", "not", "npm"]);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /^note #1 added \(repo, gotcha\)$/m);
  const glob = cli(dir, ["add", "--cwd", repo, "--scope", "global", "--source", "lead", "--expires", "7d", "answer in Spanish"]);
  assert.match(glob.stdout, /^note #2 added \(global, fact\)$/m);

  const secret = cli(dir, ["add", "--cwd", repo, "password=hunter2"]);
  assert.equal(secret.status, 1);
  assert.match(secret.stderr, /secret/);

  const list = cli(dir, ["list", "--cwd", repo]);
  assert.equal(list.status, 0);
  assert.match(list.stdout, /#1 \[gotcha\/repo\] use pnpm not npm/);
  assert.match(list.stdout, /#2 \[fact\/global\] answer in Spanish/);
  const json = JSON.parse(cli(dir, ["list", "--cwd", repo, "--json"]).stdout);
  assert.equal(json.length, 2);

  const edit = cli(dir, ["edit", "1", "use", "pnpm", "only"]);
  assert.equal(edit.status, 0, edit.stderr);
  assert.match(edit.stdout, /note #1 edited/);

  const rm = cli(dir, ["rm", "1"]);
  assert.equal(rm.status, 0);
  assert.match(rm.stdout, /note #1 removed/);
  const rm2 = cli(dir, ["rm", "1"]);
  assert.equal(rm2.status, 1);
  assert.match(rm2.stderr, /note #1 not found/);
  const prune = cli(dir, ["prune", "--cwd", repo]);
  assert.equal(prune.status, 0);
});

test("notes: session-start injects notes and the instruction line", { skip }, async () => {
  const logDir = tmp("notes-ss-");
  const repo = mkRepo();
  const other = mkRepo();
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--kind", "gotcha", "tests need Node 22"]).status, 0);
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--scope", "global", "--kind", "convention", "answer in Spanish"]).status, 0);
  assert.equal(cli(logDir, ["add", "--cwd", other, "only in the other repo"]).status, 0);

  const r = runHook("session-start.mjs", { session_id: "n1", cwd: join(repo, "src") }, crewEnv(logDir));
  assert.equal(r.status, 0, r.stderr);
  const ctx = r.json?.hookSpecificOutput?.additionalContext ?? "";
  assert.match(ctx, /Context notes \(2 of 2\):/);
  assert.match(ctx, /^- #1 \[gotcha\/repo\] tests need Node 22$/m);
  assert.match(ctx, /^- #2 \[convention\/global\] answer in Spanish$/m);
  assert.doesNotMatch(ctx, /only in the other repo/);
  assert.match(ctx, /Notes: keep durable, reusable facts only/);
  assert.match(ctx, /node "[^"\n]*crew-notes\.mjs" add --source lead --kind <k>/);
  assert.match(ctx, /At most 3 adds per task/);
  assert.match(r.json.systemMessage, /\[on\] notes 2/);
  // The shown notes were counted as used.
  const list = JSON.parse(cli(logDir, ["list", "--cwd", repo, "--json"]).stdout);
  assert.ok(list.every((n) => n.hits >= 1));
});

test("notes: AGENTS_CREW_NOTES=off gives no notes", { skip }, async () => {
  const logDir = tmp("notes-off-");
  const repo = mkRepo();
  assert.equal(cli(logDir, ["add", "--cwd", repo, "a durable fact"]).status, 0);
  const r = runHook("session-start.mjs", { session_id: "n2", cwd: repo }, crewEnv(logDir, { AGENTS_CREW_NOTES: "off" }));
  assert.equal(r.status, 0, r.stderr);
  const ctx = r.json?.hookSpecificOutput?.additionalContext ?? "";
  assert.doesNotMatch(ctx, /Context notes/);
  assert.doesNotMatch(ctx, /a durable fact/);
  assert.doesNotMatch(ctx, /crew-notes\.mjs/);
  assert.doesNotMatch(r.json.systemMessage, /\[on\] notes/);
  // Mode off: no notes either.
  const off = runHook("session-start.mjs", { session_id: "n3", cwd: repo }, crewEnv(logDir, { AGENTS_CREW_MODE: "off" }));
  assert.equal(off.status, 0);
  assert.doesNotMatch(off.stdout, /a durable fact/);
});

test("notes: session-start with no db stays quiet and exits 0", { skip }, async () => {
  const logDir = tmp("notes-nodb-");
  const repo = mkRepo();
  const r = runHook("session-start.mjs", { session_id: "n4", cwd: repo }, crewEnv(logDir));
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.json?.hookSpecificOutput?.additionalContext ?? "", /Context notes/);
});

test("notes: migration v3 -> v4 creates the note table, idempotent", { skip }, async () => {
  const dir = tmp("notes-mig-");
  const file = join(dir, "v3.db");
  const { DatabaseSync } = await import("node:sqlite");
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, repo TEXT, started TEXT, ended TEXT);
    CREATE TABLE dispatch (
      id TEXT PRIMARY KEY, session_id TEXT, repo TEXT, role TEXT, model TEXT, effort TEXT,
      resolved_model TEXT, status TEXT, reason TEXT, task TEXT, ts TEXT,
      duration_ms INTEGER, tokens INTEGER, outcome TEXT, retry_of TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_5m_tokens INTEGER, cache_write_1h_tokens INTEGER, escalated INTEGER NOT NULL DEFAULT 0,
      started_at TEXT
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE agent_map (agent_id TEXT PRIMARY KEY, dispatch_id TEXT);
    INSERT INTO dispatch(id,session_id,role,status,ts) VALUES ('o1','V','crew-ui','done','2026-12-01T15:30:00.000Z');
    PRAGMA user_version=3;
  `);
  raw.close();
  const d = await crewDb.openDb(file);
  open.push(d);
  assert.equal(Number(d.prepare("PRAGMA user_version").get().user_version), 4);
  const cols = d.prepare("PRAGMA table_info(note)").all().map((c) => c.name);
  for (const c of ["id", "scope", "repo", "kind", "text", "source", "created", "updated", "last_used", "hits", "expires"]) {
    assert.ok(cols.includes(c), `column ${c}`);
  }
  assert.ok(d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='note_scope_repo'").get());
  assert.equal(Number(d.prepare("SELECT COUNT(*) AS n FROM dispatch").get().n), 1); // old data kept
  // CHECK constraints hold even for raw writes.
  assert.throws(() => d.exec("INSERT INTO note(scope,kind,text,source) VALUES('bogus','fact','x','user')"));
  assert.throws(() => d.exec("INSERT INTO note(scope,kind,text,source) VALUES('global','fact','x','robot')"));
  assert.ok(notes.addNote(d, { scope: "global", text: "works after migration" }) > 0);
  d.close();
  const again = await crewDb.openDb(file);
  open.push(again);
  assert.equal(Number(again.prepare("PRAGMA user_version").get().user_version), 4);
  assert.equal(notes.listNotes(again, { all: true }).length, 1);
  assert.ok(crewDb.DATA_TABLES.includes("note"));
});
