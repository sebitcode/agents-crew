import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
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
  const id = notes.addNote(db, { repo, kind: "decision", text: "  run   pnpm\n test  ", source: "lead" });
  assert.ok(id > 0);
  const rows = notes.listNotes(db, { repo });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "run pnpm test"); // whitespace collapsed
  assert.equal(rows[0].scope, "repo");
  assert.equal(rows[0].source, "lead");
  assert.equal(rows[0].kind, "decision");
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
  for (let i = 0; i < notes.CAP; i++) userIds.push(notes.addNote(db, { repo, kind: "fact", source: "user", text: `user ${i}` }));
  const leadIds = [];
  for (let i = 0; i < 3; i++) leadIds.push(notes.addNote(db, { repo, kind: "decision", source: "lead", text: `lead ${i}` }));
  const res = notes.pruneNotes(db, { repo });
  assert.equal(res.dropped, 3);
  const left = notes.listNotes(db, { repo });
  assert.equal(left.length, notes.CAP);
  assert.ok(left.every((r) => r.source === "user"));
  assert.ok(leadIds.every((id) => !left.some((r) => r.id === id)));
  // Within one source, the lowest score (kind) goes first.
  const { db: db2 } = await mkDb();
  const lowA = notes.addNote(db2, { repo, kind: "fact", source: "lead", text: "low fact" });
  for (let i = 0; i < notes.CAP; i++) notes.addNote(db2, { repo, kind: "decision", source: "lead", text: `high ${i}` });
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
  const cmd = notes.addNote(db, { repo, kind: "command", text: "a command" });
  const dec = notes.addNote(db, { scope: "global", kind: "decision", text: "a decision" });
  const all = notes.contextNotes(db, repo);
  assert.deepEqual(all.ids, [dec, cmd, fact]);
  assert.equal(all.count, 3);
  assert.equal(all.shown, 3);
  assert.equal(all.lines[0], `- N${dec} [decision/general ★4 global] a decision`);
  assert.equal(all.lines[1], `- N${cmd} [command/general ★4] a command`);
  // The hits bump: every shown note, once per call.
  const hits = (id) => Number(db.prepare("SELECT hits FROM note WHERE id=?").get(id).hits);
  assert.equal(hits(dec), 1);
  assert.ok(db.prepare("SELECT last_used FROM note WHERE id=?").get(fact).last_used);
  // A small budget keeps the highest priority notes and bumps only those.
  const small = notes.contextNotes(db, repo, all.lines[0].length + 1 + all.lines[1].length);
  assert.deepEqual(small.ids, [dec, cmd]);
  assert.equal(small.count, 3);
  assert.equal(small.shown, 2);
  assert.equal(hits(dec), 2);
  assert.equal(hits(cmd), 2);
  assert.equal(hits(fact), 1);
  // touch:false leaves the counters alone.
  notes.contextNotes(db, repo, 1600, { touch: false });
  assert.equal(hits(dec), 2);
  // Nothing fits: no lines, no bump.
  const none = notes.contextNotes(db, repo, 5);
  assert.equal(none.shown, 0);
  assert.equal(none.count, 3);
  assert.equal(hits(dec), 2);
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
  assert.deepEqual(notes.contextNotes(db, a, 1600, { touch: false }).lines.map((l) => l.replace(/^- N\d+ /, "")).sort(), [
    "[fact/general ★4 global] everywhere",
    "[fact/general ★4] only in a",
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

  const add = cli(dir, ["add", "--cwd", repo, "--kind", "decision", "use", "pnpm", "not", "npm"]);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /^note N1 added \(repo, decision\/general\)$/m);
  const glob = cli(dir, ["add", "--cwd", repo, "--scope", "global", "--source", "lead", "--expires", "7d", "answer in Spanish"]);
  assert.match(glob.stdout, /^note N2 added \(global, fact\/general\)$/m);

  const secret = cli(dir, ["add", "--cwd", repo, "password=hunter2"]);
  assert.equal(secret.status, 1);
  assert.match(secret.stderr, /secret/);

  const list = cli(dir, ["list", "--cwd", repo]);
  assert.equal(list.status, 0);
  assert.match(list.stdout, /N1 \[decision\/general ★4\] use pnpm not npm  \(kw: pnpm, npm\)/);
  assert.match(list.stdout, /N2 \[fact\/general ★4\] answer in Spanish/);
  const json = JSON.parse(cli(dir, ["list", "--cwd", repo, "--json"]).stdout);
  assert.equal(json.length, 2);

  const edit = cli(dir, ["edit", "1", "use", "pnpm", "only"]);
  assert.equal(edit.status, 0, edit.stderr);
  assert.match(edit.stdout, /note N1 edited/);

  const rm = cli(dir, ["rm", "1"]);
  assert.equal(rm.status, 0);
  assert.match(rm.stdout, /note N1 removed/);
  const rm2 = cli(dir, ["rm", "1"]);
  assert.equal(rm2.status, 1);
  assert.match(rm2.stderr, /note N1 not found/);
  const prune = cli(dir, ["prune", "--cwd", repo]);
  assert.equal(prune.status, 0);
});

test("notes: session-start injects notes and the instruction line", { skip }, async () => {
  const logDir = tmp("notes-ss-");
  const repo = mkRepo();
  const other = mkRepo();
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--kind", "decision", "tests need Node 22"]).status, 0);
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--scope", "global", "--kind", "command", "answer in Spanish"]).status, 0);
  assert.equal(cli(logDir, ["add", "--cwd", other, "only in the other repo"]).status, 0);

  const r = runHook("session-start.mjs", { session_id: "n1", cwd: join(repo, "src") }, crewEnv(logDir));
  assert.equal(r.status, 0, r.stderr);
  const d = runHook("session-data.mjs", { session_id: "n1", cwd: join(repo, "src") }, crewEnv(logDir));
  assert.equal(d.status, 0, d.stderr);
  const ctx = [r, d].map((x) => x.json?.hookSpecificOutput?.additionalContext ?? "").join("\n");
  assert.match(ctx, /Context notes \(2 of 2\):/);
  assert.match(ctx, /^- N1 \[decision\/general ★4\] tests need Node 22$/m);
  assert.match(ctx, /^- N2 \[command\/general ★4 global\] answer in Spanish$/m);
  assert.doesNotMatch(ctx, /only in the other repo/);
  assert.match(ctx, /^Stores \(manage silently; mention only if asked or for approval; no secrets or chatter\):$/m);
  assert.match(ctx, /node "[^"\n]*crew-todo\.mjs" add --source lead "<text>"/);
  assert.match(ctx, /node "[^"\n]*crew-memory\.mjs" add --source lead "<when X, do\/avoid Y>" --why "<reason>"/);
  assert.match(ctx, /node "[^"\n]*crew-notes\.mjs" add --source lead --kind decision\|command\|fact/);
  assert.match(ctx, /--keywords a,b --category <slug> --importance 1-5/);
  assert.match(ctx, /Save only if ALL hold/);
  assert.match(ctx, /--kind preference\|complaint\|convention\|gotcha \(--session \| --always \| --topic a,b \| --path glob \| --role crew-ui\)/);
  assert.match(ctx, /^Categories here: general\(2\)$/m);
  assert.doesNotMatch(r.json.systemMessage, /Context notes/);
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

test("notes: migration v3 -> v7 creates the note table, idempotent", { skip }, async () => {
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
  assert.equal(Number(d.prepare("PRAGMA user_version").get().user_version), 10);
  const cols = d.prepare("PRAGMA table_info(note)").all().map((c) => c.name);
  for (const c of ["id", "scope", "repo", "kind", "text", "source", "created", "updated", "last_used", "hits", "expires", "keywords", "importance", "category"]) {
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
  assert.equal(Number(again.prepare("PRAGMA user_version").get().user_version), 10);
  assert.equal(notes.listNotes(again, { all: true }).length, 1);
  assert.ok(crewDb.DATA_TABLES.includes("note"));
});

// ---- schema v5, keywords, importance, categories, search ----

test("notes: migration v4 -> v7 adds columns and backfills keywords", { skip }, async () => {
  const dir = tmp("notes-mig5-");
  const file = join(dir, "v4.db");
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
    CREATE TABLE note (
      id INTEGER PRIMARY KEY,
      scope TEXT NOT NULL CHECK(scope IN ('repo','global')), repo TEXT, kind TEXT NOT NULL, text TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('lead','user')), created TEXT, updated TEXT, last_used TEXT,
      hits INTEGER DEFAULT 0, expires TEXT
    );
    INSERT INTO note(scope,repo,kind,text,source) VALUES ('repo','/r','decision','The deploy script lives in \`scripts/deploy.sh\` and needs the staging credentials','lead');
    INSERT INTO note(scope,repo,kind,text,source) VALUES ('global',NULL,'fact','de la para','user');
    PRAGMA user_version=4;
  `);
  raw.close();
  const d = await crewDb.openDb(file);
  open.push(d);
  assert.equal(Number(d.prepare("PRAGMA user_version").get().user_version), 10);
  const rows = d.prepare("SELECT id, keywords, importance, category, kind FROM note ORDER BY id").all();
  assert.equal(rows[0].category, "general");
  assert.equal(Number(rows[0].importance), 3);
  assert.equal(rows[0].kind, "decision");
  const kw = rows[0].keywords.split(",");
  assert.ok(kw.includes("scripts/deploy.sh"), rows[0].keywords);
  assert.ok(kw.includes("deploy") && kw.includes("staging"), rows[0].keywords);
  assert.ok(!kw.includes("the") && !kw.includes("and"));
  assert.ok(kw.length >= 1 && kw.length <= 8);
  assert.equal(rows[1].keywords, "misc"); // only stopwords
  d.close();
  const again = await crewDb.openDb(file); // idempotent
  open.push(again);
  assert.equal(Number(again.prepare("PRAGMA user_version").get().user_version), 10);
  assert.equal(again.prepare("SELECT keywords FROM note WHERE id=1").get().keywords, rows[0].keywords);
  // A DB forced back to v4 with the columns already present migrates without error.
  again.exec("PRAGMA user_version=4");
  again.close();
  const third = await crewDb.openDb(file);
  open.push(third);
  assert.equal(Number(third.prepare("PRAGMA user_version").get().user_version), 10);
});

test("notes: keywords, importance and category are validated", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const bad = (o, re) => assert.throws(() => notes.addNote(db, { repo, text: "validate me", ...o }), re ?? RangeError);
  bad({ keywords: "ok,Bad Word" }, /invalid keyword/);
  bad({ keywords: "a" }, /invalid keyword/); // 1 char
  bad({ keywords: "x".repeat(33) }, /invalid keyword/);
  bad({ keywords: "k1,k2,k3,k4,k5,k6,k7,k8,k9" }, /too many keywords/);
  bad({ importance: 0 }, /importance/);
  bad({ importance: 6 }, /importance/);
  bad({ importance: "high" }, /importance/);
  bad({ importance: 2.5 }, /importance/);
  bad({ category: "Has Space" }, /category/);
  bad({ category: "x" }, /category/);
  bad({ category: "a".repeat(25) }, /category/);
  bad({ kind: "mood" });
  assert.equal(notes.listNotes(db, { repo }).length, 0);
  // Good values; keywords are lowercased and de-duplicated, importance may be a digit string.
  const id = notes.addNote(db, { repo, text: "validate me", keywords: "Auth, auth ,db/migrate,v1.2", importance: "5", category: "Security" });
  const [r] = notes.listNotes(db, { repo });
  assert.equal(r.id, id);
  assert.deepEqual(r.keywords, ["auth", "db/migrate", "v1.2"]);
  assert.equal(r.importance, 5);
  assert.equal(r.category, "security");
  assert.throws(() => notes.updateNote(db, id, { importance: 9 }), RangeError);
  assert.throws(() => notes.updateNote(db, id, { keywords: "NO PE" }), RangeError);
  assert.throws(() => notes.updateNote(db, id, { category: "!!" }), RangeError);
  assert.deepEqual(notes.KINDS, ["decision", "command", "fact"]);
  for (const kind of notes.KINDS) assert.ok(notes.addNote(db, { repo, kind, text: `a ${kind} note` }) > 0);
  for (const kind of notes.MOVED_KINDS) {
    const hint = kind === "todo" ? /crew-todo\.mjs/ : /crew-memory\.mjs/;
    assert.throws(() => notes.addNote(db, { repo, kind, text: `a ${kind} note` }), /kind must be one of: decision, command, fact/, kind);
    assert.throws(() => notes.updateNote(db, id, { kind }), hint, kind);
    assert.throws(() => notes.listNotes(db, { repo, kind }), hint, kind);
  }
});

test("notes: keywords are extracted from the text when missing", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const kw = notes.extractKeywords("Always run `pnpm test:fast` before pushing; the validator lives in scripts/validate.mjs and checks manifests manifests");
  assert.ok(kw.includes("pnpm") && kw.includes("test-fast"), kw.join());
  assert.ok(kw.includes("scripts/validate.mjs"));
  assert.ok(kw.includes("manifests")); // most frequent word first
  assert.ok(!kw.includes("the") && !kw.includes("and") && !kw.includes("before"));
  assert.ok(kw.length <= 8 && kw.every((k) => /^[a-z0-9._/-]{2,32}$/.test(k)));
  assert.deepEqual(notes.extractKeywords("el que de la"), ["misc"]);
  assert.ok(notes.extractKeywords("Usa siempre migración incremental para la base").includes("migracion"));
  const id = notes.addNote(db, { repo, text: "Webhook retries use exponential backoff" });
  const [r] = notes.listNotes(db, { repo });
  assert.equal(r.id, id);
  assert.ok(r.keywords.includes("webhook") && r.keywords.includes("backoff"), r.keywords.join());
  assert.equal(r.importance, 3);
  assert.equal(r.category, "general");
});

test("notes: dedupe merges keywords and keeps the max importance", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const a = notes.addNoteResult(db, { repo, text: "deploy via staging first", keywords: "deploy,staging", importance: 4 });
  const b = notes.addNoteResult(db, { repo, text: "deploy via  staging first", keywords: "release,staging", importance: 2 });
  assert.equal(b.existed, true);
  assert.equal(b.id, a.id);
  let [r] = notes.listNotes(db, { repo });
  assert.deepEqual(r.keywords, ["deploy", "staging", "release"]);
  assert.equal(r.importance, 4); // lower value never lowers it
  notes.addNoteResult(db, { repo, text: "deploy via staging first", importance: 5 });
  [r] = notes.listNotes(db, { repo });
  assert.equal(r.importance, 5);
  assert.deepEqual(r.keywords, ["deploy", "staging", "release"]); // no keywords given: unchanged
  // The merge never exceeds 8 keywords.
  notes.addNoteResult(db, { repo, text: "deploy via staging first", keywords: "k1,k2,k3,k4,k5,k6,k7,k8" });
  [r] = notes.listNotes(db, { repo });
  assert.equal(r.keywords.length, 8);
});

test("notes: free categories map near-duplicates to the one in use", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const first = notes.addNoteResult(db, { repo, text: "n1", category: "test" });
  assert.equal(first.category, "test");
  assert.equal(first.categoryFrom, null);
  notes.addNoteResult(db, { repo, text: "n2", category: "test" });
  const plural = notes.addNoteResult(db, { repo, text: "n3", category: "tests" });
  assert.equal(plural.category, "test");
  assert.equal(plural.categoryFrom, "tests");
  notes.addNoteResult(db, { repo, text: "n4", category: "deployment" });
  const typo = notes.addNoteResult(db, { repo, text: "n5", category: "deployments" });
  assert.equal(typo.category, "deployment");
  const near = notes.addNoteResult(db, { repo, text: "n6", category: "deploymant" }); // edit distance 1
  assert.equal(near.category, "deployment");
  assert.equal(near.categoryFrom, "deploymant");
  // Unrelated and short slugs stay as they are; any slug is allowed (no fixed list).
  assert.equal(notes.addNoteResult(db, { repo, text: "n7", category: "billing-flow" }).category, "billing-flow");
  notes.addNoteResult(db, { repo, text: "n8", category: "api" });
  assert.equal(notes.addNoteResult(db, { repo, text: "n9", category: "app" }).category, "app");
  assert.deepEqual(
    notes.listCategories(db, repo).slice(0, 2),
    [{ category: "test", count: 3 }, { category: "deployment", count: 3 }].sort((x, y) => y.count - x.count || x.category.localeCompare(y.category)),
  );
  // Another repo does not see these categories.
  const other = mkRepo();
  assert.equal(notes.addNoteResult(db, { repo: other, text: "o1", category: "tests" }).category, "tests");
  // Edit maps too.
  const id = notes.addNote(db, { repo, text: "n10" });
  const up = notes.updateNoteResult(db, id, { category: "tests" });
  assert.equal(up.category, "test");
  assert.equal(up.categoryFrom, "tests");
  // Global categories count for every repo.
  notes.addNote(db, { scope: "global", text: "g1", category: "workflow" });
  assert.equal(notes.addNoteResult(db, { repo: other, text: "o2", category: "workflows" }).category, "workflow");
  assert.ok(notes.listCategories(db, other).some((c) => c.category === "workflow"));
});

test("notes: effective importance boosts recent use and decays idle notes", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const mk = (text, importance) => notes.addNote(db, { repo, text, importance });
  const fresh = mk("fresh note", 3);
  const idle = mk("idle note", 3);
  const used = mk("used note", 3);
  const low = mk("low idle note", 1);
  const top = mk("top note", 5);
  const set = (id, updated, last_used) => db.prepare("UPDATE note SET created=?, updated=?, last_used=? WHERE id=?").run(updated, updated, last_used, id);
  set(idle, ago(100), null);
  set(used, ago(100), ago(2)); // old, but used 2 days ago
  set(low, ago(100), null);
  const eff = Object.fromEntries(notes.listNotes(db, { repo }).map((r) => [r.id, r.effective_importance]));
  assert.equal(eff[fresh], 4); // updated just now
  assert.equal(eff[idle], 2); // 60+ days idle
  assert.equal(eff[used], 4);
  assert.equal(eff[low], 1); // clamped at 1
  assert.equal(eff[top], 5); // clamped at 5
  const row = notes.listNotes(db, { repo }).find((r) => r.id === idle);
  assert.equal(row.importance, 3); // stored value is unchanged
  // In between (7..60 days): no change.
  set(idle, ago(30), null);
  assert.equal(notes.listNotes(db, { repo }).find((r) => r.id === idle).effective_importance, 3);
  // Re-rating is just an edit.
  assert.equal(notes.updateNote(db, idle, { importance: 5 }), true);
  assert.equal(notes.listNotes(db, { repo }).find((r) => r.id === idle).importance, 5);
});

test("notes: contextNotes ranks by effective importance, caps at 12 by default", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const ids = [];
  for (let i = 0; i < 14; i++) ids.push(notes.addNote(db, { repo, kind: "fact", text: `plain fact ${i}`, importance: 3 }));
  const crit = notes.addNote(db, { repo, kind: "fact", text: "critical fact", importance: 5 });
  const minor = notes.addNote(db, { repo, kind: "decision", text: "minor decision", importance: 1 });
  const c = notes.contextNotes(db, repo, 2400, { touch: false });
  assert.equal(notes.DEFAULT_CONTEXT_NOTES, 12);
  assert.equal(c.shown, 12);
  assert.equal(c.count, 16);
  assert.equal(c.ids[0], crit); // importance beats kind priority
  assert.ok(!c.ids.includes(minor));
  assert.ok(c.lines[0].includes("★5"));
  assert.equal(notes.contextNotes(db, repo, 2400, { touch: false, maxNotes: 8 }).shown, 8);
  // Kind order at equal importance: decision, command, fact.
  const { db: db2 } = await mkDb();
  const f = notes.addNote(db2, { repo, kind: "fact", text: "f" });
  const d = notes.addNote(db2, { repo, kind: "decision", text: "d" });
  const cmd = notes.addNote(db2, { repo, kind: "command", text: "m" });
  assert.deepEqual(notes.contextNotes(db2, repo, 1200, { touch: false }).ids, [d, cmd, f]);
  // The character budget applies.
  const { db: db3 } = await mkDb();
  for (let i = 0; i < 12; i++) notes.addNote(db3, { repo, text: `${i} ` + "w".repeat(290) });
  assert.ok(notes.contextNotes(db3, repo, 1200, { touch: false, maxNotes: 20 }).shown <= 3);
  const wide = notes.contextNotes(db3, repo, undefined, { touch: false, maxNotes: 20 });
  assert.ok(wide.shown >= 8 && wide.shown <= 12, String(wide.shown));
  assert.ok(wide.lines.join("\n").length <= notes.DEFAULT_CONTEXT_CHARS);
});

test("notes: pruning protects effective importance 5, user notes go last", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const fives = [];
  for (let i = 0; i < notes.CAP; i++) fives.push(notes.addNote(db, { repo, text: `critical ${i}`, importance: 5, source: "lead" }));
  const weak = [];
  for (let i = 0; i < 3; i++) weak.push(notes.addNote(db, { repo, text: `weak ${i}`, importance: 1, kind: "decision", source: "user" }));
  const res = notes.pruneNotes(db, { repo });
  assert.equal(res.dropped, 3);
  const left = notes.listNotes(db, { repo }).map((r) => r.id);
  assert.ok(fives.every((id) => left.includes(id)));
  assert.ok(weak.every((id) => !left.includes(id)));
  // Over the cap with only protected notes: nothing can be dropped.
  const { db: db2 } = await mkDb();
  for (let i = 0; i < notes.CAP + 3; i++) notes.addNote(db2, { repo, text: `all critical ${i}`, importance: 5 });
  assert.equal(notes.pruneNotes(db2, { repo }).dropped, 0);
  assert.equal(notes.listNotes(db2, { repo }).length, notes.CAP + 3);
  // A stale stored 5 (idle 100 days) is effective 4: no longer protected, so it can be dropped.
  const { db: db3 } = await mkDb();
  const stale = notes.addNote(db3, { repo, text: "stale five", importance: 5, kind: "decision" });
  db3.prepare("UPDATE note SET created=?, updated=?, last_used=NULL WHERE id=?").run(ago(100), ago(100), stale);
  for (let i = 0; i < notes.CAP; i++) notes.addNote(db3, { repo, text: `fresh ${i}`, importance: 3, kind: "fact" });
  assert.equal(notes.pruneNotes(db3, { repo }).dropped, 1);
  // fresh 3 -> effective 4 ties with stale 5 -> 4; recency (3) outweighs the decision/fact gap (2).
  assert.ok(!notes.listNotes(db3, { repo }).some((r) => r.id === stale));
});

test("notes: searchNotes ranks keyword hits over text hits and returns nothing without hits", { skip }, async () => {
  const { db } = await mkDb();
  const repo = mkRepo();
  const other = mkRepo();
  const kwHit = notes.addNote(db, { repo, text: "Release steps are documented elsewhere", keywords: "deploy,staging", importance: 3 });
  const textHit = notes.addNote(db, { repo, text: "We deploy on fridays never", keywords: "calendar", importance: 3 });
  const both = notes.addNote(db, { repo, text: "Deploy needs staging first", keywords: "deploy,staging", importance: 3 });
  const strong = notes.addNote(db, { scope: "global", text: "Staging data resets nightly", keywords: "reset", importance: 5 });
  notes.addNote(db, { repo: other, text: "deploy in the other repo", keywords: "deploy" });
  notes.addNote(db, { repo, text: "unrelated note about colors", keywords: "css" });
  const hits = notes.searchNotes(db, { repo, query: "how do we deploy to staging?" });
  assert.deepEqual(hits.map((h) => h.id), [both, kwHit, strong, textHit]);
  assert.ok(hits.every((h) => h.matched >= 1 && typeof h.score === "number"));
  assert.ok(hits[0].score > hits[1].score);
  assert.deepEqual(notes.searchNotes(db, { repo, query: "deploy", limit: 1 }).map((h) => h.id), [both]);
  assert.deepEqual(notes.searchNotes(db, { repo, query: "quantum entanglement" }), []);
  assert.deepEqual(notes.searchNotes(db, { repo, query: "the and de la" }), []); // only stopwords
  assert.deepEqual(notes.searchNotes(db, { repo, query: "" }), []);
  // Plural/singular and repo isolation.
  assert.ok(notes.searchNotes(db, { repo, query: "deploys" }).some((h) => h.id === both));
  assert.ok(!notes.searchNotes(db, { repo, query: "deploy" }).some((h) => h.text.includes("other repo")));
  // Expired notes are not found.
  notes.addNote(db, { repo, text: "old deploy trick", expires: ago(1) });
  assert.ok(!notes.searchNotes(db, { repo, query: "trick" }).length);
  // Path-like tokens match.
  notes.addNote(db, { repo, text: "Edit scripts/hooks/lib.mjs for hooks" });
  assert.equal(notes.searchNotes(db, { repo, query: "look at scripts/hooks/lib.mjs please" }).length, 1);
});

test("notes: cli search, categories, list format and edit with flags only", { skip }, async () => {
  const dir = tmp("notes-cli5-");
  const repo = mkRepo();
  const add = cli(dir, ["add", "--cwd", repo, "--kind", "decision", "--keywords", "deploy,staging", "--category", "deploy", "--importance", "5", "--source", "lead", "Deploy needs staging first"]);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /note N1 added \(repo, decision\/deploy\)/);
  assert.equal(cli(dir, ["add", "--cwd", repo, "--category", "test", "run tests with pnpm test:fast"]).status, 0);

  const list = cli(dir, ["list", "--cwd", repo]);
  assert.match(list.stdout, /^N1 \[decision\/deploy ★5\] Deploy needs staging first  \(kw: deploy, staging\)/m);
  assert.match(list.stdout, /^N2 \[fact\/test ★4\] run tests with pnpm test:fast  \(kw: /m);
  assert.ok(list.stdout.indexOf("N1 ") >= 0 && list.stdout.indexOf("N1 ") < list.stdout.indexOf("N2 ")); // most important first
  const json = JSON.parse(cli(dir, ["list", "--cwd", repo, "--json"]).stdout);
  assert.equal(json[0].importance, 5);
  assert.equal(json[0].effective_importance, 5);
  assert.equal(json[1].importance, 3);
  assert.equal(json[1].effective_importance, 4);
  assert.deepEqual(json[0].keywords, ["deploy", "staging"]);

  const found = cli(dir, ["search", "--cwd", repo, "where", "is", "staging", "deploy"]);
  assert.equal(found.status, 0, found.stderr);
  assert.match(found.stdout, /^N1 \[decision\/deploy ★5\] Deploy needs staging first/m);
  assert.doesNotMatch(found.stdout, /N2 /);
  const sj = JSON.parse(cli(dir, ["search", "--cwd", repo, "--json", "pnpm"]).stdout);
  assert.deepEqual(sj.map((n) => n.id), [2]);
  assert.match(cli(dir, ["search", "--cwd", repo, "nothingmatches"]).stdout, /no matching notes/);
  assert.equal(cli(dir, ["search", "--cwd", repo]).status, 1);

  // Edit with flags only (no text), including a near-duplicate category.
  const ed = cli(dir, ["edit", "2", "--importance", "1", "--keywords", "pnpm,ci", "--category", "tests"]);
  assert.equal(ed.status, 0, ed.stderr);
  assert.match(ed.stdout, /category "tests" → "test"/);
  assert.match(ed.stdout, /note N2 edited/);
  const after = JSON.parse(cli(dir, ["list", "--cwd", repo, "--json"]).stdout).find((n) => n.id === 2);
  assert.equal(after.importance, 1);
  assert.deepEqual(after.keywords, ["pnpm", "ci"]);
  assert.equal(after.category, "test");
  assert.equal(after.text, "run tests with pnpm test:fast");
  assert.equal(cli(dir, ["edit", "2"]).status, 1);
  assert.equal(cli(dir, ["edit", "2", "--importance", "9"]).status, 1);

  // add maps a near-duplicate category and says so.
  const map = cli(dir, ["add", "--cwd", repo, "--category", "tests", "another testing fact"]);
  assert.match(map.stdout, /category "tests" → "test"/);
  assert.match(map.stdout, /note N3 added \(repo, fact\/test\)/);

  const cats = cli(dir, ["categories", "--cwd", repo]);
  assert.equal(cats.status, 0);
  assert.match(cats.stdout, /test\(2\)/);
  assert.match(cats.stdout, /deploy\(1\)/);
  assert.deepEqual(JSON.parse(cli(dir, ["categories", "--cwd", repo, "--json"]).stdout)[0], { category: "test", count: 2 });
  assert.equal(cli(dir, ["add", "--cwd", repo, "--keywords", "BAD WORD", "x note"]).status, 1);
  const help = cli(dir, ["--help"]).stdout;
  for (const w of ["--keywords", "--importance", "--category", "search", "categories"]) assert.match(help, new RegExp(w));
});

// ---- hooks: relevance retrieval and the maintenance nudge ----

function promptEnv(logDir, extra) {
  return crewEnv(logDir, extra);
}
const upCtx = (r) => r.json?.hookSpecificOutput?.additionalContext ?? "";

test("notes: user-prompt injects relevant notes once per session and stays quiet otherwise", { skip }, async () => {
  const logDir = tmp("notes-up-");
  const repo = mkRepo();
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--keywords", "deploy,staging", "--category", "deploy", "--importance", "4", "Deploys go through the staging branch first"]).status, 0);
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--keywords", "pnpm", "Use pnpm, never npm"]).status, 0);
  const prompt = (p, session = "up-a", extra) => runHook("user-prompt.mjs", { prompt: p, session_id: session, cwd: repo }, promptEnv(logDir, extra));

  const r1 = prompt("how do I run the deploy to staging now");
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.json.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.equal(r1.json.systemMessage, undefined); // never visible to the user
  const ctx = upCtx(r1);
  assert.match(ctx, /Relevant notes:\n- N1 \[deploy ★\d\] Deploys go through the staging branch first/);
  assert.doesNotMatch(ctx, /N2 /);
  assert.match(ctx, /crew-orchestrator/); // the nag is merged into the same object
  assert.equal(r1.stdout.trim().split("\n").length, 1);
  // Same session, same topic: not repeated. The nag stays.
  const r2 = prompt("run the deploy to staging again please");
  assert.doesNotMatch(upCtx(r2), /Relevant notes/);
  assert.match(upCtx(r2), /crew-orchestrator/);
  // Another session gets it again.
  assert.match(upCtx(prompt("how do I run the deploy to staging now", "up-b")), /N1 \[deploy/);
  // No match: nothing about notes.
  assert.doesNotMatch(upCtx(prompt("refactor the colour palette of the landing page")), /Relevant notes/);
  // Short prompts: no output at all (also no notes work).
  assert.equal(prompt("deploy now").stdout, "");
  assert.equal(prompt("/solo deploy to staging please").stdout, "");
  // Opt-out prompt: no notes either.
  assert.equal(prompt("no crew: deploy to staging please", "up-c").stdout, "");
  // Hits were counted for injected notes.
  const j = JSON.parse(cli(logDir, ["list", "--cwd", repo, "--json"]).stdout);
  assert.ok(j.find((n) => n.id === 1).hits >= 2);
  // AGENTS_CREW_NOTES=off: nag only.
  const off = prompt("how do I run the deploy to staging now", "up-d", { AGENTS_CREW_NOTES: "off" });
  assert.doesNotMatch(upCtx(off), /Relevant notes|Memory check/);
  assert.match(upCtx(off), /crew-orchestrator/);
  // Notes only (the nag does not apply to short questions) still produces one JSON object.
  const q = prompt("where is the staging deploy documented?", "up-e");
  assert.match(upCtx(q), /Relevant notes/);
  assert.doesNotMatch(upCtx(q), /crew-orchestrator/);
  // State file: sanitised id, in notes-state.
  const weird = prompt("how do I run the deploy to staging now", "../../evil id");
  assert.equal(weird.status, 0);
  const { readdirSync } = await import("node:fs");
  const files = readdirSync(join(logDir, "notes-state"));
  assert.ok(files.includes("up-a.json") && files.every((f) => /^[A-Za-z0-9_-]+\.json$/.test(f)), files.join());
});

test("notes: user-prompt does not repeat notes already shown at session start", { skip }, async () => {
  const logDir = tmp("notes-up-ss-");
  const repo = mkRepo();
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--keywords", "deploy,staging", "Deploys go through staging first"]).status, 0);
  const ss = runHook("session-data.mjs", { session_id: "ss-1", cwd: repo }, crewEnv(logDir));
  assert.match(ss.json.hookSpecificOutput.additionalContext, /N1 \[fact\/general/);
  const r = runHook("user-prompt.mjs", { prompt: "how do I run the deploy to staging now", session_id: "ss-1", cwd: repo }, crewEnv(logDir));
  assert.doesNotMatch(upCtx(r), /Relevant notes/);
});

test("notes: user-prompt creates no notes state without a notes db", { skip }, async () => {
  const logDir = tmp("notes-up-nodb-");
  const repo = mkRepo();
  const r = runHook("user-prompt.mjs", { prompt: "how do I run the deploy to staging now", session_id: "x", cwd: repo }, crewEnv(logDir));
  assert.equal(r.status, 0);
  assert.doesNotMatch(upCtx(r), /Relevant notes|Memory check/);
  const { existsSync } = await import("node:fs");
  assert.ok(!existsSync(join(logDir, "notes-state")));
  assert.ok(!existsSync(join(logDir, "crew.db")));
});

test("notes: maintenance nudge is rare, silent and needs dispatches or 15 quiet prompts", { skip }, async () => {
  const { readFileSync, writeFileSync, appendFileSync } = await import("node:fs");
  const logDir = tmp("notes-nudge-");
  const repo = mkRepo();
  assert.equal(cli(logDir, ["add", "--cwd", repo, "--keywords", "zebra", "A note about zebras"]).status, 0);
  const prompt = (session = "nz") => runHook("user-prompt.mjs", { prompt: "please tidy up the colour palette", session_id: session, cwd: repo }, crewEnv(logDir, { AGENTS_CREW_LOG: "on" }));
  const nudged = (r) => upCtx(r).includes("Memory check: unfinished work -> todo (mark finished ones done); a user correction or a verified costly mistake -> memory (edit an existing one first, usually add none); decision, command or fact -> note (with keywords/category/importance). Remove wrong or stale ones. Silent, max 3 changes.");
  const stateFile = join(logDir, "notes-state", "nz.json");
  const state = () => JSON.parse(readFileSync(stateFile, "utf8"));
  const patch = (o) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...o }));
  const dispatch = (session) =>
    appendFileSync(join(logDir, "log.jsonl"), JSON.stringify({ ts: new Date(Date.now() + 60_000).toISOString(), event: "dispatch", session_id: session, role: "crew-scout" }) + "\n");

  assert.ok(!nudged(prompt())); // 1st prompt: nothing happened
  assert.ok(!nudged(prompt()));
  assert.equal(state().prompts, 2);
  // A crew dispatch in this session triggers it once.
  dispatch("nz");
  dispatch("other-session");
  const n1 = prompt();
  assert.ok(nudged(n1));
  assert.equal(n1.json.systemMessage, undefined);
  // At most once every 15 prompts, even with more dispatches.
  dispatch("nz");
  assert.ok(!nudged(prompt()));
  patch({ prompts: 3 + 13 }); // next prompt is #17, 14 after the nudge at #3
  assert.ok(!nudged(prompt()));
  patch({ prompts: 17 }); // next is #18, 15 after the nudge
  assert.ok(nudged(prompt()));
  // Another session's dispatches do not count; without dispatches it needs 15 prompts without a note change.
  assert.ok(!nudged(prompt("nq")));
  const nq = join(logDir, "notes-state", "nq.json");
  const nqState = JSON.parse(readFileSync(nq, "utf8"));
  writeFileSync(nq, JSON.stringify({ ...nqState, prompts: 13 }));
  assert.ok(!nudged(prompt("nq"))); // #14, 13 since the change
  writeFileSync(nq, JSON.stringify({ ...JSON.parse(readFileSync(nq, "utf8")), prompts: 15 }));
  assert.ok(nudged(prompt("nq"))); // #16, 15 after the first prompt
  // A note change resets the quiet counter.
  const nr = join(logDir, "notes-state", "nr.json");
  prompt("nr");
  writeFileSync(nr, JSON.stringify({ ...JSON.parse(readFileSync(nr, "utf8")), prompts: 40 }));
  assert.equal(cli(logDir, ["add", "--cwd", repo, "a brand new fact"]).status, 0);
  assert.ok(!nudged(prompt("nr")));
  // AGENTS_CREW_NOTES=off: never.
  dispatch("nz");
  patch({ prompts: 60, nudgeAt: 0 });
  const off = runHook("user-prompt.mjs", { prompt: "please tidy up the colour palette", session_id: "nz", cwd: repo }, crewEnv(logDir, { AGENTS_CREW_NOTES: "off" }));
  assert.ok(!nudged(off));
  // Short prompts never nudge or count.
  const before = state().prompts;
  runHook("user-prompt.mjs", { prompt: "ok", session_id: "nz", cwd: repo }, crewEnv(logDir));
  assert.equal(state().prompts, before);
});

test("notes: old state files are pruned", { skip }, async () => {
  const { readdirSync, utimesSync, writeFileSync, existsSync } = await import("node:fs");
  const logDir = tmp("notes-state-old-");
  const repo = mkRepo();
  assert.equal(cli(logDir, ["add", "--cwd", repo, "a fact"]).status, 0);
  runHook("user-prompt.mjs", { prompt: "please tidy up the colour palette", session_id: "first", cwd: repo }, crewEnv(logDir));
  const dir = join(logDir, "notes-state");
  const old = join(dir, "ancient.json");
  writeFileSync(old, "{}");
  const t = new Date(Date.now() - 9 * 86_400_000);
  utimesSync(old, t, t);
  runHook("user-prompt.mjs", { prompt: "please tidy up the colour palette", session_id: "second", cwd: repo }, crewEnv(logDir));
  assert.ok(!existsSync(old));
  assert.deepEqual(readdirSync(dir).sort(), ["first.json", "second.json"]);
});

// ---- context-pressure reminder ----

const PRESSURE = /Context large \(~(\d+)k tokens\), compaction may come soon/;
function fakeTranscript(dir, tokens, name = "t.jsonl") {
  const file = join(dir, name);
  const usage = { input_tokens: 10, cache_read_input_tokens: tokens - 30, cache_creation_input_tokens: 20, output_tokens: 5 };
  const lines = [
    JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", usage: { input_tokens: 1, cache_read_input_tokens: 1 } } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", usage } }),
    JSON.stringify({ type: "user", message: { role: "user", content: "next" } }),
  ];
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

test("notes: pressure nudge fires above the threshold, once per step, and is silent otherwise", { skip }, () => {
  const logDir = tmp("notes-pr-");
  const run = (tp, session = "pr-a", extra) =>
    runHook("user-prompt.mjs", { prompt: "ok", session_id: session, cwd: tmp("notes-pr-chat-"), ...(tp ? { transcript_path: tp } : {}) }, crewEnv(logDir, extra));
  const small = fakeTranscript(logDir, 100000, "small.jsonl");
  assert.equal(run(small).stdout, "");
  const big = fakeTranscript(logDir, 160000, "big.jsonl");
  const r1 = run(big);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(upCtx(r1), PRESSURE);
  assert.equal(r1.json.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.equal(r1.json.systemMessage, undefined);
  assert.equal(run(big).stdout, ""); // same size: not again
  assert.equal(run(fakeTranscript(logDir, 300000, "mid.jsonl")).stdout, ""); // below 160k + 150k
  assert.match(upCtx(run(fakeTranscript(logDir, 320000, "huge.jsonl"))), /~320k tokens/); // past the step
  assert.match(upCtx(run(big, "pr-b")), PRESSURE); // another session
  // Merged with the nag in one object.
  const merged = runHook("user-prompt.mjs", { prompt: "please refactor the whole module carefully", session_id: "pr-c", cwd: tmp("notes-pr-chat-"), transcript_path: big }, crewEnv(logDir));
  assert.equal(merged.stdout.trim().split("\n").length, 1);
  assert.match(upCtx(merged), /crew-orchestrator[\s\S]*Context large/);
  // Off.
  assert.equal(run(big, "pr-d", { AGENTS_CREW_NOTES: "off" }).stdout, "");
});

test("notes: pressure nudge is silent without or with a bad transcript", { skip }, () => {
  const logDir = tmp("notes-pr-bad-");
  const run = (tp) => runHook("user-prompt.mjs", { prompt: "ok", session_id: "pr-bad", cwd: tmp("notes-pr-chat-"), ...(tp ? { transcript_path: tp } : {}) }, crewEnv(logDir));
  assert.equal(run(null).stdout, "");
  assert.equal(run(join(logDir, "missing.jsonl")).stdout, "");
  writeFileSync(join(logDir, "junk.jsonl"), 'not json "usage"\n{"usage":\n\u0000\u0001garbage');
  assert.equal(run(join(logDir, "junk.jsonl")).stdout, "");
  writeFileSync(join(logDir, "empty.jsonl"), "");
  assert.equal(run(join(logDir, "empty.jsonl")).stdout, "");
});

test("notes: pressure config sets threshold and step, invalid values warn", { skip }, async () => {
  const logDir = tmp("notes-pr-cfg-");
  writeFileSync(join(logDir, "config.json"), JSON.stringify({ notes: { compact_threshold_tokens: 20000, compact_step_tokens: 10000 } }));
  const run = (tp) => runHook("user-prompt.mjs", { prompt: "ok", session_id: "pr-cfg", cwd: tmp("notes-pr-chat-"), transcript_path: tp }, crewEnv(logDir));
  assert.match(upCtx(run(fakeTranscript(logDir, 25000, "a.jsonl"))), /~25k tokens/);
  assert.equal(run(fakeTranscript(logDir, 30000, "b.jsonl")).stdout, ""); // below 25k + 10k
  assert.match(upCtx(run(fakeTranscript(logDir, 36000, "c.jsonl"))), /~36k tokens/);
  // Validation, through loadConfig with a scratch config dir.
  const bad = tmp("notes-pr-cfg-bad-");
  writeFileSync(join(bad, "config.json"), JSON.stringify({ notes: { compact_threshold_tokens: 5000, compact_step_tokens: "x", other: 1 } }));
  const code = `import(${JSON.stringify(repoUrl("scripts/hooks/lib.mjs"))}).then((m)=>console.log(JSON.stringify(m.loadConfig(process.argv[1]))))`;
  const r = spawnSync(process.execPath, ["-e", code, bad], { env: crewEnv(bad), encoding: "utf8" });
  const cfg = JSON.parse(r.stdout);
  assert.deepEqual(cfg.notes, {});
  assert.equal(cfg.warnings.length, 3, cfg.warnings.join("\n"));
  assert.match(cfg.warnings.join("\n"), /compact_threshold_tokens 5000 must be an integer >= 10000/);
});

test("notes: session start after compaction adds the line and resets the pressure mark", { skip }, () => {
  const logDir = tmp("notes-pr-ss-");
  const big = fakeTranscript(logDir, 200000, "big.jsonl");
  const up = (extra) => runHook("user-prompt.mjs", { prompt: "ok", session_id: "pr-ss", cwd: tmp("notes-pr-chat-"), transcript_path: big }, crewEnv(logDir, extra));
  assert.match(upCtx(up()), PRESSURE);
  assert.equal(up().stdout, "");
  const start = (source, extra) => runHook("session-start.mjs", { source, session_id: "pr-ss", cwd: tmp("notes-pr-chat-") }, crewEnv(logDir, extra));
  const normal = start("startup");
  assert.doesNotMatch(upCtx(normal), /Context was just compacted/);
  assert.equal(up().stdout, ""); // startup does not reset
  const c = start("compact");
  assert.equal(c.status, 0, c.stderr);
  // The data hook of the same start resets the mark.
  assert.equal(runHook("session-data.mjs", { source: "compact", session_id: "pr-ss", cwd: tmp("notes-pr-chat-") }, crewEnv(logDir)).status, 0);
  assert.match(upCtx(c), /Context was just compacted\. Before continuing, save from the summary above: unfinished work into todos, user corrections and preferences into memories \(max 2 new, in doubt none\), durable facts and decisions into notes \(silent, max 5 changes in all\)\./);
  assert.match(upCtx(up()), PRESSURE); // mark reset: fires again
  assert.doesNotMatch(upCtx(start("compact", { AGENTS_CREW_NOTES: "off" })), /Context was just compacted/);
});

test("notes CLI without a terminal: a preference waits for approval, a plain note does not", { skip }, async () => {
  const dir = tmp("notes-notty-");
  const at = ["--cwd", mkRepo()];
  const pref = cli(dir, ["add", "--kind", "preference", "answer in Spanish", ...at]);
  assert.match(pref.stdout, /memory M1 added \(repo, preference\), waiting for your approval/, pref.stderr);
  assert.match(cli(dir, ["add", "--kind", "gotcha", "--source", "user", "squash before merging", ...at]).stdout, /memory M2 added \(repo, gotcha\)\r?\n/);
  assert.equal(cli(dir, ["add", "the build uses pnpm", ...at]).status, 0);
  assert.equal(cli(dir, ["add", "--kind", "todo", "write the docs", ...at]).status, 0);
  const tty = spawnSync(process.execPath, ["--import", "data:text/javascript,process.stdin.isTTY=true", CLI, "add", "--kind", "convention", "name files in kebab case", ...at], { env: crewEnv(dir), encoding: "utf8", timeout: 20000 });
  assert.match(tty.stdout, /memory M3 added \(repo, convention\)\r?\n/, tty.stderr);
  const db = await crewDb.openDb(join(dir, "crew.db"));
  open.push(db);
  const sources = (t) => db.prepare(`SELECT source FROM ${t} ORDER BY id`).all().map((r) => r.source);
  assert.deepEqual(sources("memory"), ["lead", "user", "user"]);
  assert.deepEqual([sources("note"), sources("todo")], [["user"], ["user"]]);
});

test("cleanText is idempotent with unseen characters beside spaces and at both ends", async () => {
  const { cleanText } = await import(repoUrl("scripts/lib/notes.mjs"));
  const unseen = ["\u2800", "\u200B", "\u200D", "\u202E", "\u061C", "\uFE0F", "\uFEFF"];
  for (const c of unseen) {
    for (const text of [`a ${c} b`, `a ${c}`, `${c} a`, ` ${c}a${c} `, `a ${c}${c} ${c} b`]) {
      const once = cleanText(text);
      assert.equal(cleanText(once), once, JSON.stringify(text));
      assert.equal(once, once.replace(/\s+/g, " ").trim(), JSON.stringify(text));
    }
  }
  assert.equal(cleanText("trailing blank \u2800"), "trailing blank");
  // Kept in one pass only while what they lean on is there.
  for (const text of ["\uFE0F\u200D\u{1F600}", "\u061C\u200D"]) assert.equal(cleanText(cleanText(text)), cleanText(text), JSON.stringify(text));
});
