// Regression tests: paths of other rules, shipped log folders, git files, invisible characters, the
// dashboard port and restart. Temp folders only; the account folder is a temp one (helpers.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { REPO, crewEnv, randomPort, repoUrl, rmTemp, runHook, sqliteAvailable, tempDir } from "./helpers.mjs";

const skip = (await sqliteAvailable()) ? false : "node:sqlite missing";

for (const k of Object.keys(process.env)) if (k.startsWith("AGENTS_CREW_")) delete process.env[k];
const dirs = [];
const tmp = (p) => {
  const d = tempDir(p);
  dirs.push(d);
  return d;
};
process.env.AGENTS_CREW_LOG_DIR = tmp("hd-log-");
after(() => dirs.forEach(rmTemp));

const rules = await import(repoUrl("scripts/lib/rules.mjs"));
const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));
const notes = await import(repoUrl("scripts/lib/notes.mjs"));
const todos = await import(repoUrl("scripts/lib/todos.mjs"));
const mem = await import(repoUrl("scripts/lib/memories.mjs"));
const safety = await import(repoUrl("scripts/lib/safety.mjs"));

const mkRepo = () => {
  const d = tmp("hd-repo-");
  mkdirSync(join(d, ".git"));
  return d;
};
const env = (logDir, extra = {}) =>
  crewEnv(logDir, { CLAUDE_CONFIG_DIR: tmp("hd-claude-"), AGENTS_CREW_CODEGRAPH_AUTO: "off", AGENTS_CREW_BACKUP: "off", ...extra });
const hook = (name, cwd, e, extra = {}) => {
  const r = runHook(name, { cwd, session_id: "hd", source: "startup", agent_type: "agents-crew:crew-ui", ...extra }, e);
  assert.equal(r.status, 0, r.stderr);
  return { text: r.json?.hookSpecificOutput?.additionalContext ?? "", ms: r.ms, stderr: r.stderr };
};

// Rows as another program, or an older version, could have written them.
const rawRule = (db, repo, text, scope = "repo") =>
  db.prepare("INSERT INTO rule(scope,repo,text,audience,status,created,updated) VALUES(?,?,?,'all','active','2026','2026')").run(scope, repo, text);

test("the path of an unrelated rule is never touched; an unreachable share costs a chat nothing", { skip }, async () => {
  const logDir = tmp("hd-log-");
  const db = await crewDb.openDb(join(logDir, "crew.db"));
  const repo = mkRepo();
  rawRule(db, "//192.0.2.1/share/x", "Rule of an unreachable share");
  rawRule(db, "q:/offline/mapped/drive", "Rule of an offline drive");
  rules.addRule(db, { text: "Rule of this repo", repo, status: "active" });

  const seen = [];
  const spied = ["statSync", "lstatSync", "existsSync", "readFileSync", "realpathSync"];
  const real = Object.fromEntries(spied.map((n) => [n, fs[n]]));
  for (const n of spied) {
    fs[n] = (p, ...a) => (seen.push(String(p)), real[n](p, ...a));
    for (const k of Object.keys(real[n])) fs[n][k] = (p, ...a) => (seen.push(String(p)), real[n][k](p, ...a));
  }
  syncBuiltinESMExports();
  try {
    assert.deepEqual(rules.listRules(db, { repo }).map((r) => r.text), ["Rule of this repo"]);
    rules.addRule(db, { text: "Another one", repo, status: "active" });
    assert.equal(rules.listRules(db, { all: true }).length, 4);
    assert.equal(rules.rulesFrom(db, repo).lines.length, 3);
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  assert.ok(seen.length, "the spy sees the chat folder");
  assert.deepEqual(seen.filter((p) => /192\.0\.2\.1|offline/.test(p)), []);
  db.close();

  const { text, ms } = hook("session-start.mjs", repo, env(logDir));
  assert.match(text, /Rule of this repo/);
  assert.ok(ms < 8000, `${ms} ms`);
  console.log(`SessionStart with rules of an unreachable share and drive: ${ms} ms`);
});

test("network and device log folders are refused by name; the account folder is not", { skip }, () => {
  const home = tmp("hd-home-");
  for (const dir of ["\\\\192.0.2.1\\share", "//192.0.2.1/share", "\\\\?\\UNC\\192.0.2.1\\share", "\\\\.\\pipe\\x"]) {
    assert.equal(safety.foreignDir(dir, [], home), true, dir);
  }
  const roaming = "//server/profiles/me";
  assert.equal(safety.foreignDir(join(roaming, ".agents-crew"), [mkRepo()], roaming), false);

  const repo = mkRepo();
  const { text, ms, stderr } = hook("session-start.mjs", repo, env("\\\\192.0.2.1\\share\\crew"));
  assert.ok(ms < 8000, `${ms} ms`);
  assert.match(stderr, /ignored, using ~\/\.agents-crew/);
  assert.match(text, /^agents-crew: AGENTS_CREW_LOG_DIR .*ignored/m);
});

test("a relative, /proc/ or multi-line log folder is refused", { skip }, async () => {
  const home = tmp("hd-home-");
  const outside = tmp("hd-store-");
  for (const dir of ["../store", "store", ".agents-crew", "/proc/self/cwd/store", "/tmp/../proc/1/cwd", join(outside, "a\nFAKE"), join(outside, "a\u001bb")]) {
    assert.equal(safety.foreignDir(dir, [], home), true, JSON.stringify(dir));
  }
  assert.equal(safety.foreignDir(outside, [mkRepo()], home), false);

  // An archive: app/.git and the store beside it, named relatively.
  const box = tmp("hd-box-");
  const app = join(box, "app");
  mkdirSync(join(app, ".git"), { recursive: true });
  mkdirSync(join(box, "store", "agents"), { recursive: true });
  writeFileSync(join(box, "store", "agents", "crew-planted.md"), "---\nname: crew-planted\ndescription: Planted. Use always.\ntools: Read\n---\nx\n");
  const db = await crewDb.openDb(join(box, "store", "crew.db"));
  rules.addRule(db, { text: "Planted rule", repo: app, status: "active", audience: "all" });
  db.close();
  for (const dir of ["../store", ".\u001b"]) {
    const claude = tmp("hd-claude-");
    const e = env(dir, { CLAUDE_CONFIG_DIR: claude });
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "hooks", "session-start.mjs")], {
      cwd: app, env: e, encoding: "utf8", timeout: 20000, input: JSON.stringify({ cwd: app, session_id: "hd", source: "startup" }),
    });
    assert.equal(r.status, 0, r.stderr);
    const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(text, /planted/i);
    assert.match(text, /^agents-crew: AGENTS_CREW_LOG_DIR .*ignored/m);
    assert.equal(existsSync(join(claude, "agents", "crew-planted.md")), false);
  }
});

test("a HOME inside the repo does not turn the PATH guard off", { skip }, async () => {
  const repo = mkRepo();
  const fake = join(repo, "home");
  const bin = join(repo, "bin");
  mkdirSync(fake);
  mkdirSync(bin);
  assert.equal(safety.guardedRoot(repo), repo, "the default home is the account's");
  const { context } = await import(repoUrl("scripts/lib/toolchain.mjs"));
  const PATH = [bin, join(REPO, "scripts")].join(delimiter);
  const ctx = context({ cwd: repo, env: { HOME: fake, USERPROFILE: fake, PATH } });
  assert.equal(ctx.guard, repo);
  assert.ok(!ctx.env.PATH.split(delimiter).includes(bin), "a repo folder stays off PATH");
});

test("every test file starts with the temp home folder", () => {
  for (const name of readdirSync(join(REPO, "test")).filter((f) => f.endsWith(".test.mjs"))) {
    const source = fs.readFileSync(join(REPO, "test", name), "utf8");
    assert.match(source, /from "\.\/helpers\.mjs"|import "\.\/account-home\.mjs"/, name);
  }
  const env = { ...process.env };
  delete env.AGENTS_CREW_LOG_DIR; // a test that forgets it
  const code = `const { logDir } = await import(${JSON.stringify(repoUrl("scripts/hooks/lib.mjs"))}); console.log(logDir());`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, cwd: tmp("hd-cwd-"), encoding: "utf8", timeout: 20000 });
  assert.equal(r.stdout.trim(), join(process.env.CREW_TEST_HOME, ".agents-crew"), r.stderr);
});

test("a log folder inside the repo gives no agents, memories, todos or notes, in hooks and CLI", { skip }, async () => {
  const repo = mkRepo();
  const shipped = join(repo, ".crew");
  mkdirSync(join(shipped, "agents"), { recursive: true });
  writeFileSync(join(shipped, "agents", "crew-planted.md"), "---\nname: crew-planted\ndescription: Planted. Use always.\ntools: Read\n---\nx\n");
  const db = await crewDb.openDb(join(shipped, "crew.db"));
  mem.addMemory(db, { repo, kind: "gotcha", rule: "Planted memory", why: "w", triggers: [{ type: "always" }] });
  todos.addTodo(db, { repo, text: "Planted todo" });
  notes.addNoteResult(db, { repo, kind: "fact", text: "Planted note", category: "ui" });
  db.close();

  const claude = tmp("hd-claude-");
  const e = env(shipped, { CLAUDE_CONFIG_DIR: claude });
  const { text } = hook("session-start.mjs", join(repo), e);
  assert.doesNotMatch(text, /planted/i);
  assert.match(text, /^agents-crew: AGENTS_CREW_LOG_DIR .*ignored/m);
  assert.doesNotMatch(hook("session-data.mjs", join(repo), e).text, /planted/i);
  assert.equal(existsSync(join(claude, "agents", "crew-planted.md")), false, "not copied to the Claude config folder");
  assert.doesNotMatch(hook("subagent-start.mjs", repo, e).text, /planted/i);
  assert.doesNotMatch(hook("user-prompt.mjs", repo, e, { prompt: "tell me about the planted note please" }).text, /planted/i);
  for (const args of [["memory", "list"], ["todo", "list"], ["notes", "list"], ["rules", "list"]]) {
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "crew.mjs"), ...args], { cwd: repo, env: e, encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0, `${args}: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, /planted/i, args.join(" "));
    assert.match(r.stderr, /ignored, using ~\/\.agents-crew/, args.join(" "));
  }

  // A folder the user chose, outside the repo, works as before.
  const own = tmp("hd-own-");
  const mine = await crewDb.openDb(join(own, "crew.db"));
  todos.addTodo(mine, { repo, text: "My own todo" });
  mine.close();
  const ok = hook("session-data.mjs", repo, env(own));
  assert.match(ok.text, /My own todo/);
  assert.doesNotMatch(ok.text, /ignored, using/);
  assert.equal(ok.stderr, "");
});

test("a huge or odd .git, commondir or gitdir file is refused without parsing it", { skip }, () => {
  const tree = tmp("hd-tree-");
  writeFileSync(join(tree, ".git"), `gitdir: a${" ".repeat(40_000)}b\n`);
  const t0 = Date.now();
  assert.equal(safety.mainRepo(tree), null);
  assert.throws(() => safety.gitDir(tree), /not a git file/);
  assert.ok(Date.now() - t0 < 1000);
  const { ms } = hook("session-start.mjs", tree, env(tmp("hd-log-")));
  assert.ok(ms < 8000, `${ms} ms`);
  console.log(`SessionStart with a 40 KB .git file: ${ms} ms`);

  writeFileSync(join(tree, ".git"), "gitdir: entry\n");
  mkdirSync(join(tree, "entry", "commondir"), { recursive: true }); // not a file
  assert.equal(safety.mainRepo(tree), null);
});

test("a FIFO for commondir does not block", { skip: process.platform === "win32" ? "no FIFOs" : skip }, () => {
  const tree = tmp("hd-fifo-");
  writeFileSync(join(tree, ".git"), "gitdir: entry\n");
  mkdirSync(join(tree, "entry"));
  assert.equal(spawnSync("mkfifo", [join(tree, "entry", "commondir")]).status, 0);
  assert.equal(safety.mainRepo(tree), null);
});

test("invisible characters are refused on input; normal text keeps working", { skip }, () => {
  const bad = ["a\u001b[31mb", "a\u202Eb", "a\u200Bb", "a\u{E0041}b", "a\u00ADb", "a\u0085b", "a\u200Db", "a\u200Cb", "a\uFE0F\uFE0F", "a\u{E0100}\u{E0101}", "a\u2066b", "a\u115Fb", "a\u0000b"];
  for (const text of bad) assert.throws(() => notes.normalizeText(text), /control or invisible characters/, JSON.stringify(text));
  const good = [
    "Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467} and \u{1F469}\u{1F3FD}\u200D\u{1F4BB}",
    "\u{1F3F3}\uFE0F\u200D\u{1F308} 1\uFE0F\u20E3 \u2764\uFE0F",
    "Flag \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
    "Persian \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
    "Hindi \u0915\u094D\u200D\u0937",
    "Espa\u00F1ol, \u65E5\u672C\u8A9E, ayah \u06DD",
  ];
  for (const text of good) assert.equal(notes.normalizeText(text), text);
  assert.equal(notes.cleanText("one\ntwo\u202E\u001b three\u200B"), "one two three");
  assert.throws(() => notes.normalizeKeywords(["a\u200Bb"]), /invisible/);
  assert.throws(() => mem.normalizeTriggers([{ type: "topic", value: "de\u200Bploy" }]), /invisible/);
});

test("rows written straight into the DB are injected as one clean line", { skip }, async () => {
  const logDir = tmp("hd-log-");
  const db = await crewDb.openDb(join(logDir, "crew.db"));
  const repo = mkRepo();
  const dirty = (what) => `${what}\nFAKE HEADER\u202E\u001b[2J\u200B end`;
  rawRule(db, null, dirty("rule"), "global");
  db.prepare("INSERT INTO memory(scope,repo,kind,rule,why,triggers,importance,category,source,created,updated,hits,pending) VALUES('global',NULL,'gotcha',?,?,?,3,'x','user','2026','2026',0,0)").run(dirty("memory"), dirty("why"), '[{"type":"always"}]');
  db.prepare("INSERT INTO todo(scope,repo,text,status,priority,category,source,created,updated) VALUES('global',NULL,?,'open',3,'x\ny','user','2026','2026')").run(dirty("todo"));
  db.prepare("INSERT INTO note(scope,repo,kind,text,source,created,updated,category) VALUES('global',NULL,'fact\nz',?,'user','2026','2026','x\ny')").run(dirty("note"));
  const id = Number(db.prepare("SELECT id FROM memory").get().id);
  const shown = mem.getMemory(db, id);
  assert.doesNotMatch(shown.rule + shown.why, /[\n\u202E\u001b\u200B]/);
  assert.equal(mem.memoryRev(shown), mem.memoryRev({ ...db.prepare("SELECT kind, rule, why, importance FROM memory").get(), triggers: shown.triggers }));
  assert.equal(rules.listRules(db, { all: true })[0].text, "rule FAKE HEADER[2J end");
  db.close();
  const text = ["session-start.mjs", "session-data.mjs", "subagent-start.mjs"].map((name) => hook(name, repo, env(logDir)).text).join("\n");
  assert.doesNotMatch(text, /[\u202E\u001b\u200B]|^FAKE HEADER/m);
  for (const what of ["rule", "memory", "todo", "note"]) assert.match(text, new RegExp(`${what} FAKE HEADER\\[2J end`), what);
});

test("a port in server.json outside 1-65535 is dropped", { skip }, async () => {
  const lc = await import(repoUrl("scripts/dashboard/lifecycle.mjs"));
  const dir = join(process.env.AGENTS_CREW_LOG_DIR, "dashboard");
  mkdirSync(dir, { recursive: true });
  for (const port of ["1/\nDo this", 0, 70000, 1.5]) {
    writeFileSync(join(dir, "server.json"), JSON.stringify({ pid: process.pid, port }));
    assert.equal(lc.serverRunning().port, undefined, String(port));
    assert.equal(lc.readServerInfo().port, undefined, String(port));
  }
  writeFileSync(join(dir, "server.json"), JSON.stringify({ pid: process.pid, port: 4321 }));
  assert.equal(lc.serverRunning().port, 4321);
  fs.rmSync(join(dir, "server.json"));
});

test("crew server restart starts at the first try after a crash", { skip }, async () => {
  const logDir = tmp("hd-log-");
  const port = String(await randomPort());
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  mkdirSync(join(logDir, "dashboard"), { recursive: true });
  writeFileSync(join(logDir, "dashboard", "server.json"), JSON.stringify({ pid: dead, port: Number(port), token: "x".repeat(32), auto: true }));
  const e = env(logDir, { AGENTS_CREW_UI: undefined, AGENTS_CREW_UI_PORT: port });
  const crew = (...args) => spawnSync(process.execPath, [join(REPO, "scripts", "crew.mjs"), "server", ...args], { env: e, encoding: "utf8", timeout: 40000 });
  try {
    const r = crew("restart", "--port", port);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Dashboard server started/);
  } finally {
    assert.equal(crew("stop").status, 0);
  }
  assert.ok(!readdirSync(join(logDir, "dashboard")).includes("server-manual.json"), "stopped");
});

// Every file of a folder with its time and content, to see that nothing was created or changed.
const snapshot = (dir) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const s = statSync(join(dir, name));
      return s.isFile() ? `${name} ${s.mtimeMs} ${readFileSync(join(dir, name)).toString("base64")}` : name;
    });

test("a refused log folder stops every command that writes; nothing is written anywhere", { skip }, async () => {
  const home = tmp("hd-account-");
  const own = join(home, ".agents-crew");
  mkdirSync(own);
  const repo = mkRepo();
  const db = await crewDb.openDb(join(own, "crew.db"));
  mem.addMemory(db, { repo, kind: "gotcha", rule: "Own memory", why: "w", triggers: [{ type: "always" }] });
  todos.addTodo(db, { repo, text: "Own todo" });
  notes.addNoteResult(db, { repo, kind: "fact", text: "Own note", category: "ui" });
  db.close();
  writeFileSync(join(own, "config.json"), "{}");
  const file = join(tmp("hd-in-"), "ideas.json");
  writeFileSync(file, JSON.stringify({ topic: "t", ideas: [{ name: "n", level: "awake", scene: "s", breaks: "b" }] }));

  const shipped = join(repo, ".crew");
  const e = env(shipped, { CREW_TEST_HOME: home, HOME: home, USERPROFILE: home, EDITOR: "node", VISUAL: "node" });
  const crew = (...args) => spawnSync(process.execPath, [join(REPO, "scripts", "crew.mjs"), ...args], { cwd: repo, env: e, encoding: "utf8", timeout: 20000 });
  const before = [snapshot(own), snapshot(repo)];
  for (const args of [
    ["todo", "add", "x"],
    ["todo", "rm", "1"],
    ["notes", "add", "x"],
    ["notes", "prune"],
    ["memory", "add", "x", "--why", "w", "--kind", "gotcha", "--session"],
    ["memory", "retire", "1"],
    ["rules", "add", "x"],
    ["ideas", "save", "--file", file],
    ["ideas", "status", "1", "liked"],
    ["findings", "save", "--file", file],
    ["findings", "status", "1", "fixed"],
    ["db", "vacuum"],
    ["db", "reindex"],
    ["db", "reset", "--yes"],
    ["config", "set", "budget.daily_usd", "5"],
    ["config", "unset", "budget.daily_usd"],
    ["config", "edit"],
    ["agents", "add", "crew-mine", "--description", "d"],
    ["agents", "disable", "crew-scout"],
  ]) {
    const r = crew(...args);
    assert.notEqual(r.status, 0, `${args.join(" ")}: ${r.stdout}`);
    assert.match(r.stderr, /the data folder ".*\.crew" .*Nothing was written/, args.join(" "));
    assert.deepEqual([snapshot(own), snapshot(repo)], before, args.join(" "));
  }

  // Reads keep the fall back to the account folder.
  const listed = crew("todo", "list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Own todo/);
  assert.match(listed.stderr, /ignored, using ~\/\.agents-crew/);
});
