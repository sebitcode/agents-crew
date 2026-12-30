// Ideas (lib/ideas.mjs, scripts/crew-ideas.mjs): the store, the file import and the terminal guard.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { REPO, crewEnv, repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const skip = (await sqliteAvailable()) ? false : "node:sqlite missing";

// Nothing here may reach the real ~/.agents-crew.
for (const k of Object.keys(process.env)) if (k.startsWith("AGENTS_CREW_")) delete process.env[k];
const dirs = [];
const open = [];
const tmp = (p) => {
  const d = tempDir(p);
  dirs.push(d);
  return d;
};
process.env.AGENTS_CREW_LOG_DIR = tmp("id-log-");
after(() => {
  for (const db of open) {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  }
  for (const d of dirs) rmTemp(d);
});

const ideas = await import(repoUrl("scripts/lib/ideas.mjs"));
const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));
const notes = await import(repoUrl("scripts/lib/notes.mjs"));

const mkRepo = () => {
  const d = tmp("id-repo-");
  mkdirSync(join(d, ".git"));
  return d;
};
const openAt = async (file = join(tmp("id-db-"), "crew.db")) => {
  const db = await crewDb.openDb(file);
  open.push(db);
  return db;
};
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const counts = (db) => ["idea_round", "idea", "opinion"].map((t) => count(db, t));

const idea = (n, extra = {}) => ({
  name: `Idea número ${n}`,
  level: "awake",
  scene: `El builder abre la puerta ${n} y dice: "aquí ya me quemé".`,
  breaks: "Los agentes no tienen memoria.",
  seed: null,
  ...extra,
});
const round = (items, extra = {}) => ({ topic: "Qué podría ser la tripulación", wish: "No volver a programar a solas.", ideas: items, ...extra });
const opinion = (id, agent = "crew-pedant", extra = {}) => ({ idea: `I${id}`, agent, verdict: "doubts", reason: "¿Y si la cicatriz miente?", ...extra });
const file = (content) => {
  const f = join(tmp("id-file-"), "ideas.json");
  writeFileSync(f, content);
  return f;
};

test("import keeps the Spanish text, ignores and reports other keys, and stores the repo", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const data = round([idea(1, { user_likes: true }), idea(2, { level: "delirium", seed: "Una fecha y un nombre — “cicatriz” 🩹." })], {
    agent: "crew-dreamer",
    favourite_why: "Porque sí.",
  });
  const r = ideas.saveIdeas(db, ideas.readJsonFile(file(JSON.stringify(data, null, 2))), { repo });
  assert.deepEqual(r.saved.map((i) => i.name), ["Idea número 1", "Idea número 2"]);
  assert.deepEqual(r.ignored, ["agent", "favourite_why", "ideas[].user_likes"]);
  assert.equal(r.repo, notes.canonRepo(repo));
  const got = ideas.listIdeas(db, { repo });
  assert.deepEqual([got.rounds[0].topic, got.rounds[0].wish, got.rounds[0].repo], [data.topic, data.wish, r.repo]);
  assert.equal(got.ideas[0].scene, data.ideas[0].scene);
  assert.deepEqual([got.ideas[1].seed, got.ideas[1].level, got.ideas[1].status, got.ideas[0].seed], [data.ideas[1].seed, "delirium", "new", null]);
  assert.deepEqual(ideas.listIdeas(db, { repo: mkRepo() }).ideas, [], "another project");
  assert.equal(ideas.listIdeas(db, { all: true }).ideas.length, 2);
  ideas.saveIdeas(db, round([idea(3)]), { scope: "global" });
  assert.deepEqual(ideas.listIdeas(db, { repo: mkRepo() }).ideas.map((i) => i.name), ["Idea número 3"]);
});

test("the file: BOM accepted; UTF-16, invalid UTF-8, size and folders refused without echoing", { skip }, () => {
  const text = JSON.stringify(round([idea(1)]));
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
  assert.equal(ideas.readJsonFile(file(bom)).ideas[0].name, "Idea número 1");
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  assert.throws(() => ideas.readJsonFile(file(utf16)), /not valid UTF-8/);
  assert.throws(() => ideas.readJsonFile(file(Buffer.from(text, "latin1"))), /not valid UTF-8/);
  assert.throws(() => ideas.readJsonFile(file("zanahoria {")), (e) => /not valid JSON/.test(e.message) && !e.message.includes("zanahoria"));
  assert.throws(() => ideas.readJsonFile(file(" ".repeat(ideas.MAX_FILE_BYTES + 1))), /larger than/);
  assert.throws(() => ideas.readJsonFile(tmp("id-dir-")), /regular file/);
  assert.throws(() => ideas.readJsonFile(join(tmp("id-none-"), "no.json")), /cannot read the file \(ENOENT\)/);
});

test("one bad item refuses the whole file and names the field, without echoing it", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const secret = `ghp_${"a1B2".repeat(6)}`;
  const bad = [
    [{ scene: "x".repeat(601) }, /ideas\[1\]\.scene text is 601 chars; max 600/],
    [{ scene: `token ${secret}` }, /ideas\[1\]\.scene looks like a secret/],
    [{ name: "zanahoria‮oculta" }, /ideas\[1\]\.name has control or invisible characters/],
    [{ breaks: "zanahoria\u001b[2J" }, /ideas\[1\]\.breaks has control or invisible/],
    [{ level: "zanahoria" }, /ideas\[1\]\.level must be one of: awake, dream, delirium/],
    [{ breaks: undefined }, /ideas\[1\]\.breaks must be a string/],
    [{ seed: 7 }, /ideas\[1\]\.seed must be a string/],
    [{ name: "  " }, /ideas\[1\]\.name text is empty/],
  ];
  for (const [change, message] of bad) {
    assert.throws(
      () => ideas.saveIdeas(db, round([idea(1), idea(2, change)]), { repo }),
      (e) => message.test(e.message) && !e.message.includes("zanahoria") && !e.message.includes(secret),
      String(message),
    );
  }
  assert.throws(() => ideas.saveIdeas(db, round([idea(1)], { topic: "t".repeat(201) }), { repo }), /topic text is 201/);
  assert.throws(() => ideas.saveIdeas(db, round(Array.from({ length: 21 }, (_, i) => idea(i))), { repo }), /max 20/);
  for (const data of [null, [], round([]), round([null])]) assert.throws(() => ideas.saveIdeas(db, data, { repo }), RangeError);
  assert.deepEqual(counts(db), [0, 0, 0]);
  // A key that looks like a secret is not repeated either.
  assert.deepEqual(ideas.saveIdeas(db, round([idea(1)], { [secret]: 1 }), { repo }).ignored, ["?"]);
});

test("a retry skips what is saved and makes no empty round", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const [first] = ideas.saveIdeas(db, round([idea(1)]), { repo }).saved;
  const again = ideas.saveIdeas(db, round([idea(1)]), { repo });
  assert.deepEqual([again.saved, again.skipped, again.round], [[], [{ id: first.id, name: first.name }], null]);
  const more = ideas.saveIdeas(db, round([idea(1), idea(2), idea(2)]), { repo });
  assert.deepEqual([more.saved.length, more.skipped.length], [1, 2]);
  assert.deepEqual(counts(db), [2, 2, 0]);
  assert.equal(ideas.saveIdeas(db, round([idea(1)]), { repo: mkRepo() }).saved.length, 1, "another project");
});

test("opinions: replaced per agent, checked, and all or none", { skip }, async () => {
  const db = await openAt();
  const [{ id }] = ideas.saveIdeas(db, round([idea(1)]), { repo: mkRepo() }).saved;
  const r = ideas.saveOpinions(db, { opinions: [opinion(id, "agents-crew:crew-pedant"), opinion(id, "user", { verdict: "for", extra: 1 })] });
  assert.deepEqual(r.saved.map((o) => o.agent), ["crew-pedant", "user"]);
  assert.deepEqual(r.ignored, ["opinions[].extra"]);
  ideas.saveOpinions(db, { opinions: [opinion(id, "crew-pedant", { verdict: "against", reason: "Ahora sí “no”." })] });
  const mine = ideas.getIdea(db, id).opinions.filter((o) => o.agent === "crew-pedant");
  assert.deepEqual(mine.map((o) => [o.verdict, o.reason]), [["against", "Ahora sí “no”."]]);
  const bad = [
    [opinion(id, "zanahoria"), /opinions\[1\]\.agent must be one of: user, /],
    [opinion(id, "crew-legend", { verdict: "zanahoria" }), /opinions\[1\]\.verdict must be one of/],
    [opinion(id, "crew-legend", { reason: "r".repeat(401) }), /opinions\[1\]\.reason text is 401/],
    [opinion("zanahoria"), /opinions\[1\]\.idea must be an idea id/],
    [opinion(999), /opinions\[1\]\.idea: no such idea/],
  ];
  for (const [item, message] of bad) {
    assert.throws(
      () => ideas.saveOpinions(db, { opinions: [opinion(id, "crew-architect"), item] }),
      (e) => message.test(e.message) && !e.message.includes("zanahoria"),
      String(message),
    );
  }
  assert.deepEqual(ideas.getIdea(db, id).opinions.map((o) => o.agent).sort(), ["crew-pedant", "user"]);
  assert.throws(() => ideas.saveOpinions(db, { opinions: Array.from({ length: 61 }, () => opinion(id)) }), /max 60/);
});

test("removing an idea takes its opinions; the last one takes the round; ids are not reused", { skip }, async () => {
  const db = await openAt();
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  const repo = mkRepo();
  const [a, b] = ideas.saveIdeas(db, round([idea(1), idea(2)]), { repo }).saved;
  ideas.saveOpinions(db, { opinions: [opinion(a.id), opinion(b.id)] });
  ideas.removeIdea(db, a.id);
  assert.deepEqual(counts(db), [1, 1, 1]);
  ideas.removeIdea(db, b.id);
  assert.deepEqual(counts(db), [0, 0, 0]);
  assert.throws(() => ideas.removeIdea(db, b.id), { code: "NOT_FOUND" });
  assert.ok(ideas.saveIdeas(db, round([idea(1)]), { repo }).saved[0].id > b.id);
});

test("command line: files only, names and brief carry no status or opinion, rm needs a terminal", { skip }, async () => {
  const log = tmp("id-cli-log-");
  const repo = mkRepo();
  const run = (...args) => spawnSync(process.execPath, [join(REPO, "scripts", "crew.mjs"), "ideas", ...args], { env: crewEnv(log), cwd: repo, encoding: "utf8", timeout: 20000 });
  const ok = (...args) => {
    const r = run(...args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const saved = ok("save", "--file", file(JSON.stringify(round([idea(1), idea(2)], { agent: "crew-dreamer" }))));
  assert.match(saved, /saved 2 ideas/);
  assert.match(saved, /I1 \[awake\] Idea número 1/);
  assert.match(saved, /ignored unknown keys: agent/);
  ok("opine", "--file", file(JSON.stringify({ opinions: [opinion(1, "crew-legend", { reason: "Solo la fecha." })] })));
  ok("status", "I1", "liked");
  assert.match(ok(), /I1 \[liked awake\] Idea número 1/);
  assert.match(ok("list", "--status", "new"), /Ideas \(1\)/);
  assert.match(ok("list", "--level", "dream"), /no ideas/);
  assert.equal(JSON.parse(ok("list", "--json")).ideas[0].opinions[0].agent, "crew-legend");
  assert.match(ok("show", "1"), /crew-legend: doubts\. Solo la fecha\./);
  assert.equal(ok("names"), `${ideas.BRIEF_HEADER}\nIdea número 2\nIdea número 1\n`);
  assert.ok(ok("show", "1").startsWith(`${ideas.BRIEF_HEADER}\n`));
  assert.doesNotThrow(() => JSON.parse(ok("list", "--json")));
  const brief = ok("brief", "I1", "I2");
  assert.ok(brief.startsWith(`${ideas.BRIEF_HEADER}\n`));
  assert.match(brief, /Scene: El builder abre la puerta 1/);
  assert.doesNotMatch(brief, /liked|status|doubts|crew-legend|Solo la fecha/i);

  for (const args of [["save", "a sneaky idea"], ["save"], ["status", "1", "loved"], ["show", "9"], ["list", "--scope", "global"], ["save", "--text", "x"]]) {
    assert.equal(run(...args).status, 1, args.join(" "));
  }
  const refused = run("rm", "1");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /needs a terminal/);
  assert.match(ok("show", "1"), /Idea número 1/);
  const out = [];
  process.env.AGENTS_CREW_LOG_DIR = log;
  try {
    assert.equal(await ideas.runIdeas(["rm", "1", "2"], { isTTY: true, out: (l) => out.push(l), err: (l) => out.push(l) }), 0, out.join("\n"));
  } finally {
    process.env.AGENTS_CREW_LOG_DIR = dirs[0];
  }
  assert.match(ok("list"), /no ideas/);
  assert.equal(ok("names"), "no ideas\n");
  assert.match(ok("--help"), /--file/);
});

test("names gives the newest 100", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  for (let r = 0; r < 6; r++) ideas.saveIdeas(db, round(Array.from({ length: 20 }, (_, i) => idea(r * 20 + i))), { repo });
  const names = ideas.ideaNames(db, { repo });
  assert.deepEqual([names.length, names[0], names[99]], [ideas.NAMES_MAX, "Idea número 119", "Idea número 20"]);
});

const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", timeout: 20000 });
const noGit = git(REPO, "--version").status === 0 ? skip : "git missing";

test("a linked worktree is the same project", { skip: noGit }, async () => {
  const main = tmp("id-main-");
  const wt = join(tmp("id-wt-"), "wt");
  assert.equal(git(main, "init", "-q").status, 0);
  assert.equal(git(main, "commit", "-q", "--allow-empty", "-m", "x").status, 0);
  assert.equal(git(main, "worktree", "add", "-q", wt).status, 0);
  const db = await openAt();
  ideas.saveIdeas(db, round([idea(1)]), { repo: notes.repoRoot(wt) });
  const real = (p) => notes.canonRepo(realpathSync.native(p));
  assert.equal(real(ideas.listIdeas(db, { all: true }).rounds[0].repo), real(main), "stored as the main repo");
  for (const cwd of [main, wt]) assert.equal(ideas.listIdeas(db, { repo: notes.repoRoot(cwd) }).ideas.length, 1, cwd);
});

test("v8 -> the latest schema adds the tables, keeps the rows, and opening again changes nothing", { skip }, async () => {
  const path = join(tmp("id-v8-"), "crew.db");
  const old = await openAt(path);
  const repo = mkRepo();
  notes.addNoteResult(old, { repo, kind: "fact", text: "An old note", category: "ui", force: true });
  old.exec("DROP TABLE opinion; DROP TABLE idea; DROP TABLE idea_round; PRAGMA user_version=8");
  old.close();
  const db = await openAt(path);
  const version = (d) => Number(d.prepare("PRAGMA user_version").get().user_version);
  const schema = (d) => d.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all().map((r) => ({ ...r }));
  assert.equal(version(db), 10);
  assert.equal(db.prepare("SELECT text FROM note").get().text, "An old note");
  assert.deepEqual(counts(db), [0, 0, 0]);
  ideas.saveIdeas(db, round([idea(1)]), { repo });
  const before = schema(db);
  db.close();
  const again = await openAt(path);
  assert.equal(version(again), 10);
  assert.deepEqual(schema(again), before);
  assert.deepEqual(counts(again), [1, 1, 0]);
});

test("reset keeps ideas unless asked to delete notes", { skip }, async () => {
  const dir = tmp("id-reset-");
  const db = await openAt(join(dir, "crew.db"));
  const [{ id }] = ideas.saveIdeas(db, round([idea(1)]), { repo: mkRepo() }).saved;
  ideas.saveOpinions(db, { opinions: [opinion(id)] });
  const log = join(dir, "log.jsonl");
  crewDb.resetDb(db, { file: log });
  assert.deepEqual(counts(db), [1, 1, 1]);
  const { cleared } = crewDb.resetDb(db, { file: log, includeNotes: true });
  for (const t of ["opinion", "idea", "idea_round"]) assert.ok(cleared.includes(t), t);
  assert.deepEqual(counts(db), [0, 0, 0]);
});
