// Dashboard reads by project: /api/projects, /api/chats, /api/notes, project= and counts=1. Temp folders only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS_SQLITE = await sqliteAvailable();
const skip = HAS_SQLITE ? false : "node:sqlite unavailable (needs Node 22.13+)";
const WIN = process.platform === "win32";

// The long name: the temp folder of Windows can come as an 8.3 one.
const base = realpathSync.native(tempDir("crew-dash-projects-"));
// Set before any import so nothing touches the real log. No user or system git config either.
Object.assign(process.env, { AGENTS_CREW_LOG_DIR: join(base, "log"), GIT_CONFIG_GLOBAL: join(base, "nogit"), GIT_CONFIG_NOSYSTEM: "1" });
delete process.env.GIT_CONFIG_COUNT;
const servers = [];
after(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  rmTemp(base);
});

const { createProjects } = await import(repoUrl("scripts/dashboard/projects.mjs"));
const { canonRepo } = await import(repoUrl("scripts/lib/notes.mjs"));

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
function folder(...parts) {
  const dir = join(base, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function gitRepo(name) {
  const dir = folder(name);
  git(dir, "init", "-q");
  return dir;
}
function worktree(main, name) {
  git(main, "commit", "-q", "--allow-empty", "-m", "first");
  const dir = join(base, name);
  git(main, "worktree", "add", "-q", dir);
  return dir;
}

// Links to a share. A junction cannot name one, so on Windows this needs the right to make symlinks.
const SHARE = WIN ? "\\\\127.0.0.1\\crew-no-such-share\\x" : "//127.0.0.1/crew-no-such-share/x";
const link = (target, path) => (symlinkSync(target, path, "dir"), path);
const noLinks = (() => {
  try {
    link(SHARE, join(base, "probe"));
    return false;
  } catch (e) {
    return `no link here: ${e.code}`;
  }
})();

// The paths that fn asks the disk for, as fs is called. lstat and readlink of a link itself do not follow it.
async function touched(fn) {
  const paths = [];
  const names = ["accessSync", "existsSync", "lstatSync", "openSync", "readFileSync", "readdirSync", "readlinkSync", "realpathSync", "statSync"];
  const real = Object.fromEntries(names.map((n) => [n, fs[n]]));
  const native = fs.realpathSync.native;
  const spy = (name, call) => (path, ...rest) => {
    if (typeof path === "string") paths.push([name, resolve(path)]);
    return call(path, ...rest);
  };
  for (const n of names) fs[n] = spy(n, real[n]);
  fs.realpathSync.native = spy("realpath", native);
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
  return paths;
}
async function staysBefore(away, fn) {
  const at = resolve(away).toLowerCase();
  const past = (await touched(fn)).filter(([name, path]) => {
    const p = path.toLowerCase();
    return p.startsWith(at + (WIN ? "\\" : "/")) || (p === at && !["lstatSync", "readlinkSync"].includes(name));
  });
  assert.deepEqual(past, [], "nothing at or past the link is asked for");
}

describe("project of a folder", () => {
  test("a subfolder and a linked worktree go by the main repo; a nested repo is its own", () => {
    const { keyOf, find } = createProjects();
    const main = gitRepo("fold");
    const tree = worktree(main, "fold-tree");
    const nested = gitRepo(join("fold", "nested"));
    const key = canonRepo(main);
    assert.equal(keyOf(main), key);
    assert.equal(keyOf(folder("fold", "src", "deep")), key);
    assert.equal(keyOf(tree), key);
    assert.equal(keyOf(folder("fold-tree", "src")), key);
    assert.equal(find(tree).root, tree, "the worktree's own top, not a folder nobody listed");
    assert.equal(keyOf(nested), canonRepo(nested));
    assert.equal(keyOf(folder("plain", "sub")), canonRepo(join(base, "plain", "sub")), "no git: the folder");
  });

  test("a worktree that its main repo does not name is its own", () => {
    const main = gitRepo("claimed");
    git(main, "commit", "-q", "--allow-empty", "-m", "first");
    const fake = folder("claims");
    const entry = folder("claimed", ".git", "worktrees", "claims");
    writeFileSync(join(entry, "commondir"), "../..\n");
    writeFileSync(join(entry, "gitdir"), join(base, "someone-else", ".git") + "\n");
    writeFileSync(join(fake, ".git"), `gitdir: ${entry}\n`);
    assert.equal(createProjects().keyOf(fake), canonRepo(fake));
  });

  test("a deleted folder keeps its own entry, also inside a repo", () => {
    const main = gitRepo("alive");
    const { keyOf } = createProjects();
    assert.equal(keyOf(join(main, "gone")), canonRepo(join(main, "gone")));
    assert.equal(keyOf(join(base, "never-was")), canonRepo(join(base, "never-was")));
  });

  test("a home folder that is a repo does not take the folders in it", () => {
    const home = homedir();
    assert.equal(home, process.env.CREW_TEST_HOME, "a temp home, never the real one");
    mkdirSync(join(home, ".git"), { recursive: true });
    mkdirSync(join(home, "a", "b"), { recursive: true });
    try {
      const { keyOf } = createProjects();
      const real = realpathSync.native(home);
      assert.equal(keyOf(home), canonRepo(real));
      assert.equal(keyOf(join(home, "a")), canonRepo(join(real, "a")));
      assert.equal(keyOf(join(home, "a", "b")), canonRepo(join(real, "a", "b")));
    } finally {
      rmSync(join(home, ".git"), { recursive: true });
    }
  });

  test("network, device and relative paths have no project", () => {
    const { keyOf } = createProjects();
    for (const path of ["\\\\host\\share\\x", "//host/share/x", "\\\\?\\C:\\x", "\\??\\C:\\x", "\\\\.\\pipe\\x", "x/y", "", null, undefined, 7]) assert.equal(keyOf(path), null, String(path));
  });

  test("spellings of one folder are one project: a link, and another case on Windows", (t) => {
    const main = gitRepo("Spelled");
    const { keyOf } = createProjects();
    if (WIN) {
      assert.equal(keyOf(main.toUpperCase()), canonRepo(main));
      assert.equal(keyOf(main.replace(/\\/g, "/").toLowerCase()), canonRepo(main));
    }
    try {
      symlinkSync(main, join(base, "alias"), "junction");
    } catch (e) {
      return t.diagnostic(`no link here: ${e.code}`);
    }
    assert.equal(keyOf(join(base, "alias")), canonRepo(main));
  });

  test("a link that leads to a share is not followed: the stored name is the project", { skip: noLinks }, async () => {
    const away = link(SHARE, join(base, "away"));
    link("away", join(base, "away-relative"));
    link(join(base, "away-relative"), join(base, "away-twice"));
    for (const name of ["away", "away-relative", "away-twice"]) {
      for (const folder of [join(base, name), join(base, name, "app", "src")]) {
        await staysBefore(away, () => {
          const { find, keyOf } = createProjects();
          assert.equal(keyOf(folder), canonRepo(folder));
          assert.equal(find(folder).away, true);
        });
      }
    }
  });

  test("a .git file that leads to a share through a link is not followed", { skip: noLinks }, async () => {
    const away = link(SHARE, join(base, "away-git"));
    const tree = folder("claims-away");
    writeFileSync(join(tree, ".git"), `gitdir: ${join(away, ".git", "worktrees", "x")}\n`);
    await staysBefore(away, () => assert.equal(createProjects().keyOf(tree), canonRepo(tree)));
  });

  test("a drive root has a key that is a path", { skip: !WIN }, () => {
    const { keyOf, list } = createProjects();
    const drive = parse(base).root;
    const key = drive.toLowerCase().replace("\\", "/");
    for (const stored of [drive, drive[0] + ":", drive[0].toLowerCase() + ":/"]) assert.equal(keyOf(stored), key, stored);
    assert.deepEqual(list(new Map([[drive, 0]])).map((p) => p.key), [key]);
  });

  test("a deleted worktree of a listed repo goes by that repo, in the usual form only", () => {
    const main = gitRepo("has-trees");
    folder("has-trees", "pkg");
    const unlisted = gitRepo("unlisted-trees");
    const wt = (repo, name) => join(repo, ".claude", "worktrees", name);
    const { keyOf, find } = createProjects({ listed: () => [main, join(main, "pkg"), homedir()] });
    const key = canonRepo(main);
    const own = (path) => assert.equal(keyOf(path), canonRepo(path), path);
    assert.equal(keyOf(wt(main, "gone")), key);
    assert.equal(find(wt(main, "gone")).root, main, "never the folder that is gone");
    assert.equal(keyOf(wt(wt(main, "gone"), "inner")), key, "nested: the outermost repo");
    own(join(wt(main, "gone"), "src"));
    own(join(main, "worktrees", "gone"));
    own(wt(join(main, "pkg"), "gone")); // listed, but not a repo of its own
    own(wt(unlisted, "gone"));
    own(wt(join(base, "never-was"), "gone"));
    own(wt(homedir(), "gone"));
  });

  test("disk answers are kept for a minute", () => {
    let time = 0;
    const { keyOf } = createProjects({ now: () => time });
    const top = folder("later");
    const sub = folder("later", "sub");
    assert.equal(keyOf(sub), canonRepo(sub));
    git(top, "init", "-q");
    time = 59_999;
    assert.equal(keyOf(sub), canonRepo(sub));
    time = 60_000;
    assert.equal(keyOf(sub), canonRepo(top));
  });

  test("each answer has its own time, from when it came; a slow one is kept longer", async () => {
    let time = 0;
    const slow = createProjects({ now: () => (time += 20_000) }); // each lookup takes 20 s
    const folders = [1, 2, 3, 4, 5].map((n) => folder("slow", String(n)));
    for (const f of folders) slow.keyOf(f);
    const again = await touched(() => folders.forEach((f) => slow.keyOf(f)));
    assert.deepEqual(again, [], "the pass is over: nothing is asked again");
    time += 3_600_000;
    assert.notDeepEqual(await touched(() => slow.keyOf(folders[0])), []);
  });
});

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const at = (minute) => new Date(T0 + minute * 60_000).toISOString();

function writeBackups(entries) {
  mkdirSync(join(base, "log", "backups"), { recursive: true });
  const index = Object.fromEntries(
    entries.map(({ id, minute, ...e }) => [
      id,
      { file: `2026-01/${id}.jsonl.br`, source: "SECRETSOURCE", source_mtime: T0, bytes_raw: 10, bytes_br: 5, first_ts: at(minute - 1), last_ts: at(minute), title: id, messages: 2, images: 1, ...e },
    ]),
  );
  writeFileSync(join(base, "log", "backups", "index.json"), JSON.stringify(index));
}

async function serve(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  servers.push(server);
  return (path, { method = "GET", body, headers = {}, key = false } = {}) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        { host: "127.0.0.1", port, path, method, agent: false, headers: { ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}), ...(key ? { "X-Crew-Token": server.token } : {}), ...headers } },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text, json: text ? JSON.parse(text) : null }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
}
const q = (params) => "?" + new URLSearchParams(params);
const ids = (r) => r.json.items.map((c) => c.id);

test("/api/chats without a db: the saved chats, and it says that the db is not open", async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const main = gitRepo("nodb");
  writeBackups([{ id: "S1", minute: 1, cwd: folder("nodb", "sub") }, { id: "S2", minute: 2, cwd: folder("other-nodb") }]);
  const call = await serve(createDashboardServer({}));
  const all = await call("/api/chats");
  assert.equal(all.status, 200, all.text);
  assert.deepEqual([all.json.total, all.json.starting, ids(all)], [2, true, ["S2", "S1"]]);
  assert.deepEqual(ids(await call("/api/chats" + q({ project: canonRepo(main) }))), ["S1"]);
  assert.equal((await call("/api/projects")).status, 503);
  assert.equal((await call("/api/notes")).status, 503);
  rmSync(join(base, "log", "backups"), { recursive: true });
});

describe("dashboard reads by project", { skip }, () => {
  if (skip) return;
  let call, db, main, tree, sub, other, gone, foundOnly, key, otherKey, lib;

  before(async () => {
    const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
    const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));
    lib = Object.assign({}, ...(await Promise.all(["todos", "memories", "rules", "ideas", "findings", "notes"].map((n) => import(repoUrl(`scripts/lib/${n}.mjs`))))));
    main = gitRepo("Main");
    tree = worktree(main, "main-tree");
    sub = folder("Main", "src");
    other = gitRepo("other");
    gone = join(base, "deleted");
    foundOnly = gitRepo("found-only");
    [key, otherKey] = [canonRepo(main), canonRepo(other)];

    // Crew work: C1 in the subfolder, C2 in the worktree, C3 in another repo, C4 in a deleted folder.
    // B1 is saved and has crew work; B2 and B3 are only saved. N1 has a network folder.
    const events = [];
    const run = (id, minute, session, cwd, task, tokens = 100) => {
      events.push({ ts: at(minute), event: "dispatch", session_id: session, cwd, tool_use_id: id, role: "crew-scout", model: "sonnet", effort: "low", task });
      events.push({ ts: at(minute + 1), event: "done", session_id: session, tool_use_id: id, resolved_model: "claude-sonnet-5-5", duration_ms: 1000, tokens, input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_5m_tokens: 0, cache_write_1h_tokens: 0 });
    };
    run("d1", 10, "C1", sub, "First Task of c1");
    run("d2", 12, "C1", sub, "second task");
    run("d3", 20, "C2", tree, "in the worktree");
    run("d4", 30, "C3", other, "elsewhere");
    run("d5", 40, "C4", gone, "in a deleted folder");
    run("d6", 50, "B1", sub, "hidden task of b1");
    run("d7", 60, "N1", "//host/share/x", "on a share");
    mkdirSync(join(base, "log"), { recursive: true });
    writeFileSync(join(base, "log", "log.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    writeBackups([
      { id: "B1", minute: 45, cwd: main, title: "Saved with crew" },
      { id: "B2", minute: 55, cwd: WIN ? main.toUpperCase() : main, title: "Saved alone" },
      { id: "B3", minute: 5, cwd: other, title: "Old one" },
    ]);
    db = await crewDb.openDb();
    crewDb.ingest(db);

    const always = [{ type: "always" }];
    for (const [repo, n] of [[main, 1], [tree, 2], [other, 3]]) {
      lib.addTodo(db, { repo, text: `todo ${n}` });
      lib.addNote(db, { repo, kind: "fact", text: `note number ${n}` });
      lib.addMemory(db, { repo, kind: "gotcha", rule: `waiting memory ${n}`, why: "w", triggers: always, source: "lead", force: true });
      lib.addRule(db, { repo, text: `waiting rule ${n}` });
      lib.saveIdeas(db, { topic: `topic ${n}`, ideas: [{ name: `idea ${n}`, level: "awake", scene: `scene ${n}`, breaks: "b" }] }, { repo });
    }
    lib.addTodo(db, { scope: "global", text: "todo for all" });
    lib.addNote(db, { scope: "global", kind: "fact", text: "note for all" });
    lib.addRule(db, { scope: "global", text: "waiting rule for all" });
    lib.setTodoStatus(db, lib.addTodo(db, { repo: tree, text: "finished" }).id, "done");
    const item = (path, severity) => ({ title: "SECRETTITLE", severity, path, scenario: "s", reproduced: true, reproduction: ["r"] });
    const save = (repo, findings) => lib.saveFindings(db, { found_by: "crew-hacker", findings }, { repo });
    save(main, [item("a.mjs", "high"), item("b.mjs", "low")]);
    save(tree, [item("c.mjs", "critical")]);
    save(other, [item("d.mjs", "critical"), item("e.mjs", "low")]);
    save(foundOnly, [item("f.mjs", "high")]);
    call = await serve(createDashboardServer({ db }));
  });
  after(() => db?.close());

  const get = async (path, params, opts) => {
    const r = await call(path + (params ? q(params) : ""), opts);
    assert.equal(r.status, 200, `${path}: ${r.text}`);
    return r.json;
  };

  test("/api/projects: one entry per repo, members as stored, last chat first", async () => {
    const list = await get("/api/projects");
    assert.deepEqual(list.map((p) => [p.key, p.last]), [[key, at(55)], [canonRepo(gone), at(41)], [otherKey, at(31)]]);
    const stored = [sub, tree, main, canonRepo(main), canonRepo(tree), ...(WIN ? [main.toUpperCase()] : [])];
    assert.deepEqual(list[0].members, [...new Set(stored)].sort());
    assert.doesNotMatch(JSON.stringify(list), /host/);
    assert.deepEqual(list[0].worktrees, [tree, canonRepo(tree)].sort((a, b) => (a < b ? -1 : 1)).filter((r, i, all) => all.indexOf(r) === i), "not the subfolder");
    assert.ok(list.every((p) => p.notesOnly === undefined && p.noted === undefined));
  });

  test("/api/projects: only a real linked worktree is one; repos and folders with only notes are marked", async () => {
    const real = gitRepo("mark-real");
    const linked = worktree(real, "mark-tree");
    const lone = gitRepo("mark-notes");
    const deep = folder("mark-tree", "deep");
    const { list } = createProjects();
    const alias = join(base, "mark-alias");
    const members = [real, linked, deep];
    try {
      symlinkSync(linked, alias, "junction");
      members.push(alias);
    } catch { /* no link here */ }
    const [found] = list(new Map(members.map((r) => [r, 0])));
    assert.deepEqual(found.worktrees, [linked]);
    try {
      lib.addNote(db, { repo: lone, kind: "fact", text: "mark" });
      lib.addNote(db, { repo: real, kind: "fact", text: "mark" });
      const at = async (repo) => (await get("/api/projects")).find((p) => p.key === canonRepo(repo));
      assert.equal((await at(lone)).notesOnly, true);
      assert.equal((await at(real)).notesOnly, true);
      lib.addTodo(db, { repo: linked, text: "mark" });
      const mixed = await at(real);
      assert.deepEqual([mixed.notesOnly, mixed.noted], [undefined, [canonRepo(real)]]);
      assert.equal((await at(lone)).noted, undefined);
    } finally {
      db.exec("DELETE FROM note WHERE text='mark'; DELETE FROM todo WHERE text='mark'");
    }
  });

  test("/api/chats: saved and not saved in one list, by last activity", async () => {
    const r = await call("/api/chats");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.deepEqual(ids(r), ["N1", "B2", "B1", "C4", "C3", "C2", "C1", "B3"]);
    assert.deepEqual([r.json.total, r.json.limit, r.json.offset, r.json.starting], [8, 200, 0, undefined]);
    assert.doesNotMatch(r.text, /SECRETSOURCE|jsonl\.br/);
    const chat = Object.fromEntries(r.json.items.map((c) => [c.id, c]));
    assert.deepEqual(chat.B1, {
      id: "B1", saved: true, title: "Saved with crew", cwd: main, project: key, first_ts: at(44), last_ts: at(45), last: at(51), messages: 2, images: 1, bytes_raw: 10, bytes_br: 5,
      runs: 1, tokens: 100, duration_ms: 1000, cost_usd: 2, first_task: "hidden task of b1",
    });
    assert.deepEqual(chat.C1, {
      id: "C1", saved: false, title: null, cwd: sub, project: key, first_ts: at(10), last_ts: null, last: at(13), messages: null, images: null, bytes_raw: null, bytes_br: null,
      runs: 2, tokens: 200, duration_ms: 2000, cost_usd: 4, first_task: "First Task of c1",
    });
    assert.deepEqual([chat.B2.saved, chat.B2.runs, chat.B2.cost_usd, chat.B2.first_task, chat.B2.project], [true, 0, null, null, key]);
    assert.deepEqual([chat.N1.project, chat.C4.project], [null, canonRepo(gone)]);
  });

  test("/api/chats: project, paging across both kinds and search", async () => {
    const pages = [];
    for (let offset = 0; offset < 4; offset += 3) {
      const page = await call("/api/chats" + q({ project: key, limit: 3, offset }));
      assert.equal(page.json.total, 4);
      pages.push(ids(page));
    }
    assert.deepEqual(pages, [["B2", "B1", "C2"], ["C1"]]);
    assert.deepEqual(ids(await call("/api/chats?offset=99")), []);
    const search = async (text, more) => ids(await call("/api/chats" + q({ q: text, ...more })));
    assert.deepEqual(await search("saved"), ["B2", "B1"]);
    assert.deepEqual(await search("FIRST task"), ["C1"]);
    assert.deepEqual(await search("second task"), [], "only the first task names a chat");
    assert.deepEqual(await search("hidden task"), [], "a saved chat goes by its title");
    assert.deepEqual(await search("main-tree"), ["C2"], "the folder");
    assert.deepEqual(await search("elsewhere", { project: key }), []);
    for (const bad of ["offset=-1", "offset=x", "limit=0", "limit=1001", "q=" + "a".repeat(201)]) assert.equal((await call("/api/chats?" + bad)).status, 400, bad);
  });

  test("/api/chats without any backup: the crew's chats", async () => {
    const saved = process.env.AGENTS_CREW_LOG_DIR;
    process.env.AGENTS_CREW_LOG_DIR = folder("log-empty");
    try {
      const r = await get("/api/chats");
      assert.deepEqual(r.items.map((c) => [c.id, c.saved]), ["N1", "B1", "C4", "C3", "C2", "C1"].map((id) => [id, false]));
    } finally {
      process.env.AGENTS_CREW_LOG_DIR = saved;
    }
  });

  test("project= on the crew log covers every spelling; repo= is still one", async () => {
    const runs = async (params) => (await get("/api/summary", params)).dispatches;
    assert.deepEqual([await runs(), await runs({ project: key }), await runs({ repo: sub }), await runs({ repo: main })], [7, 4, 3, 0]);
    const p = { project: key };
    assert.deepEqual((await get("/api/dispatches", p)).map((d) => d.id), ["d6", "d3", "d2", "d1"]);
    assert.deepEqual((await get("/api/sessions", p)).map((s) => [s.id, s.first_task]), [["B1", "hidden task of b1"], ["C2", "in the worktree"], ["C1", "First Task of c1"]]);
    assert.deepEqual((await get("/api/roles", p)).map((r) => [r.runs, r.cost_usd]), [[4, 8]]);
    assert.deepEqual((await get("/api/models", p)).map((r) => r.runs), [4]);
    assert.equal((await get("/api/daily", { ...p, since: at(0) })).reduce((n, d) => n + d.dispatches, 0), 4);
    assert.deepEqual((await get("/api/repos", p)).map((r) => r.repo).sort(), [sub, tree].sort());
    assert.deepEqual(await get("/api/chains", p), []);
  });

  test("project= on the stores: every spelling plus global; the default shapes stay", async () => {
    const texts = (list, k) => list.map((x) => x[k]).sort();
    const p = await get("/api/project", { project: key });
    assert.deepEqual(Object.keys(p), ["repos", "todos", "memories", "pending", "rules"]);
    assert.deepEqual(texts(p.todos, "text"), ["finished", "todo 1", "todo 2", "todo for all"]);
    assert.deepEqual(texts(p.pending, "rule"), ["waiting memory 1", "waiting memory 2"]);
    assert.deepEqual(texts(p.rules, "text"), ["waiting rule 1", "waiting rule 2", "waiting rule for all"]);
    assert.deepEqual(texts((await get("/api/project", { repo: main })).todos, "text"), ["todo 1", "todo for all"]);
    const ideas = await get("/api/ideas", { project: key });
    assert.deepEqual([ideas.ideas.map((i) => i.name), ideas.rounds.map((r) => r.topic)], [["idea 1", "idea 2"], ["topic 1", "topic 2"]]);
  });

  test("/api/notes: project plus global, newest first, read only", async () => {
    const texts = async (params) => (await get("/api/notes", params)).notes.map((n) => n.text);
    assert.deepEqual(await texts({ project: key }), ["note for all", "note number 2", "note number 1"]);
    assert.deepEqual(await texts({ repo: main }), ["note for all", "note number 1"]);
    assert.equal((await texts()).length, 4);
    const [note] = (await get("/api/notes", { project: otherKey })).notes.filter((n) => n.scope === "repo");
    assert.deepEqual(Object.keys(note), ["id", "scope", "repo", "kind", "text", "category", "importance", "keywords", "created", "updated", "last_used", "hits", "expires"]);
    for (const path of ["/api/notes", "/api/chats", "/api/projects"]) {
      const r = await call(path, { method: "POST", body: {}, key: true });
      assert.deepEqual([r.status, r.headers.allow], [405, "GET"], path);
    }
  });

  test("counts=1: what the project has and what waits elsewhere", async () => {
    const some = async (params) => {
      const { counts, elsewhere } = await get("/api/project", { counts: 1, ...params });
      return { counts, elsewhere };
    };
    const ideas = (n) => ({ new: n, liked: 0, building: 0, done: 0, discarded: 0 });
    assert.deepEqual(await some({ project: key }), { counts: { ideas: ideas(2), notes: 3, done_todos: 1 }, elsewhere: { rules: 1, memories: 1, todos: 1 } });
    assert.deepEqual(await some({ project: otherKey }), { counts: { ideas: ideas(1), notes: 2, done_todos: 0 }, elsewhere: { rules: 2, memories: 2, todos: 2 } });
    assert.deepEqual(await some({}), { counts: { ideas: ideas(3), notes: 4, done_todos: 1 }, elsewhere: { rules: 0, memories: 0, todos: 0 } });
  });

  test("/api/findings: project= and, with counts=1, the serious open ones elsewhere", async () => {
    const f = await get("/api/findings", { project: key }, { key: true });
    assert.deepEqual(Object.keys(f), ["repos", "counts", "findings"]);
    assert.deepEqual([f.findings.map((x) => x.path), f.counts.open], [["c.mjs", "a.mjs", "b.mjs"], 3]);
    assert.deepEqual((await get("/api/findings", { project: key, counts: 1 }, { key: true })).elsewhere, { findings: 2 });
    assert.deepEqual((await get("/api/findings", { counts: 1 }, { key: true })).elsewhere, { findings: 0 });
    assert.equal((await get("/api/findings", { project: canonRepo(foundOnly) }, { key: true })).findings.length, 1);
  });

  test("a drive root: its key works on chats, summary, project and notes", { skip: !WIN }, async () => {
    const drive = parse(base).root;
    const removed = [..."QXYWVUTS"].map((c) => c + ":\\").find((d) => !fs.existsSync(d));
    const add = db.prepare("INSERT INTO dispatch(id,session_id,repo,status,ts,task) VALUES(?,?,?,'done',?,'at the drive')");
    add.run("r1", "R1", drive, at(2));
    add.run("r2", "R2", removed, at(2));
    lib.addTodo(db, { repo: drive, text: "todo of the drive" });
    lib.addNote(db, { repo: drive, kind: "fact", text: "note of the drive" });
    try {
      for (const [folder, session] of [[drive, "R1"], [removed, "R2"]]) {
        const key = folder.toLowerCase().replace("\\", "/");
        const p = { project: key };
        assert.ok((await get("/api/projects")).some((x) => x.key === key), key);
        const chats = await get("/api/chats", p);
        assert.deepEqual(chats.items.map((c) => [c.id, c.project]), [[session, key]]);
        assert.equal((await get("/api/summary", p)).dispatches, 1);
      }
      const p = { project: drive.toLowerCase().replace("\\", "/") };
      assert.deepEqual((await get("/api/project", p)).todos.map((t) => t.text).sort(), ["todo for all", "todo of the drive"]);
      assert.deepEqual((await get("/api/notes", p)).notes.map((n) => n.text).sort(), ["note for all", "note of the drive"]);
    } finally {
      db.exec("DELETE FROM dispatch WHERE id IN ('r1','r2'); DELETE FROM todo WHERE text='todo of the drive'; DELETE FROM note WHERE text='note of the drive'");
    }
  });

  test("the newest chat of /api/projects is the one of /api/chats", async () => {
    // C1 went on after its last dispatch.
    const { ended } = db.prepare("SELECT ended FROM session WHERE id='C3'").get();
    db.prepare("UPDATE session SET ended=? WHERE id='C3'").run(at(90));
    try {
      const [chat] = (await get("/api/chats")).items;
      const [newest] = await get("/api/projects");
      assert.deepEqual([chat.id, newest.key, newest.last], ["C3", otherKey, at(90)]);
      assert.equal(chat.last, newest.last);
    } finally {
      db.prepare("UPDATE session SET ended=? WHERE id='C3'").run(ended);
    }
  });

  test("a time outside the range of dates counts as none", async () => {
    const file = join(base, "log", "backups", "index.json");
    const before = fs.readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(before), BAD: { cwd: main, title: "odd time", source_mtime: 1e300 } }));
    try {
      const { items } = await get("/api/chats", { q: "odd time" });
      assert.deepEqual(items.map((c) => [c.id, c.last]), [["BAD", null]]);
      assert.equal((await get("/api/projects"))[0].key, key);
    } finally {
      writeFileSync(file, before);
    }
  });

  test("a folder behind a link to a share: listed, but never read, whatever asks for it", { skip: noLinks }, async () => {
    const away = link(SHARE, join(base, "away-listed"));
    const app = join(away, "app");
    db.prepare("INSERT INTO dispatch(id,session_id,repo,status,ts) VALUES('w1','W1',?,'done',?)").run(app, at(1));
    try {
      await staysBefore(away, async () => {
        const key = canonRepo(app);
        assert.ok((await get("/api/projects")).some((p) => p.key === key));
        assert.deepEqual((await get("/api/chats", { project: key })).items.map((c) => c.id), ["W1"]);
        for (const repo of [app, key]) {
          assert.equal((await call("/api/context" + q({ repo }))).status, 400);
          assert.equal((await call("/api/rules", { method: "POST", key: true, body: { text: "x", audience: "lead", scope: "repo", repo } })).status, 400);
          assert.equal((await call("/api/assets" + q({ repo }), { key: true })).status, 404);
          for (const path of ["/api/summary", "/api/project", "/api/ideas", "/api/notes", "/api/findings"]) await get(path, { repo, counts: 1 }, { key: true });
        }
        for (const path of ["/api/summary", "/api/project", "/api/ideas", "/api/notes", "/api/findings"]) await get(path, { project: key, counts: 1 }, { key: true });
      });
    } finally {
      db.exec("DELETE FROM dispatch WHERE id='w1'");
    }
  });

  test("a rule for a project whose listed folder has another name loads in that project", async (t) => {
    const real = gitRepo("rule-real");
    const alias = join(base, "rule-alias");
    try {
      symlinkSync(real, alias, "junction");
    } catch (e) {
      return t.skip(`no link here: ${e.code}`);
    }
    db.prepare("INSERT INTO dispatch(id,session_id,repo,status,ts) VALUES('a1','A1',?,'done',?)").run(alias, at(1));
    try {
      for (const [n, repo] of [canonRepo(real), alias].entries()) {
        const text = `rule by name ${n}`;
        const r = await call("/api/rules", { method: "POST", key: true, body: { text, audience: "lead", scope: "repo", repo } });
        assert.equal(r.status, 201, r.text);
        for (const cwd of [real, alias]) assert.ok(lib.rulesFrom(db, cwd).shown.some((x) => x.text === text), `${repo} in ${cwd}`);
      }
    } finally {
      db.exec("DELETE FROM dispatch WHERE id='a1'; DELETE FROM rule WHERE text LIKE 'rule by name%'");
    }
  });

  test("a deleted folder: no rule, no budget of a parent; its context says that it is gone", async () => {
    const top = gitRepo("shrunk");
    writeFileSync(join(top, ".agents-crew.json"), JSON.stringify({ budget: { daily_usd: 77 } }));
    const lost = join(top, "lost");
    const wt = join(top, ".claude", "worktrees", "w");
    const add = db.prepare("INSERT INTO dispatch(id,session_id,repo,status,ts) VALUES(?,?,?,'done',?)");
    add.run("g1", "G1", lost, at(1));
    add.run("g2", "G2", wt, at(1));
    const daily = async (params) => (await get("/api/summary", params)).budget?.daily_usd;
    const rule = (repo) => call("/api/rules", { method: "POST", key: true, body: { text: "rule for the gone", audience: "lead", scope: "repo", repo } });
    try {
      for (const folder of [lost, wt]) {
        assert.equal((await rule(folder)).status, 400, folder);
        assert.equal(await daily({ repo: folder }), undefined, folder);
        assert.equal((await call("/api/context" + q({ repo: folder }))).json.off, "the folder of this repo no longer exists");
      }
      assert.equal(await daily({ project: canonRepo(lost) }), undefined);
      assert.equal((await call("/api/context" + q({ repo: canonRepo(top) }))).status, 400, "a gone worktree does not list its repo");
    } finally {
      db.exec("DELETE FROM dispatch WHERE id IN ('g1','g2')");
    }
  });

  test("without the key nothing names or counts a finding, nor a repo that has only findings", async () => {
    const refused = await call("/api/findings" + q({ project: key, counts: 1 }));
    assert.deepEqual([refused.status, refused.json], [403, { error: "missing token" }]);
    const only = canonRepo(foundOnly);
    for (const path of ["/api/projects", "/api/chats", "/api/notes", "/api/project?counts=1", "/api/project" + q({ counts: 1, project: only }), "/api/ideas" + q({ project: only }), "/api/context" + q({ repo: only })]) {
      const { text } = await call(path);
      assert.doesNotMatch(text, /SECRET|found-only|finding/i, path);
    }
    assert.equal((await call("/api/context" + q({ repo: only }))).status, 400);
  });

  test("an unknown project is empty, a bad one is refused", async () => {
    const none = { project: canonRepo(join(base, "nobody")) };
    assert.equal((await get("/api/chats", none)).total, 0);
    assert.equal((await get("/api/summary", none)).dispatches, 0);
    assert.deepEqual((await get("/api/project", none)).todos.map((t) => t.text), ["todo for all"]);
    assert.deepEqual((await get("/api/findings", none, { key: true })).findings, []);
    assert.equal((await get("/api/summary", { project: "" })).dispatches, 7, "empty: no filter, as repo=");
    for (const path of ["/api/summary", "/api/project", "/api/chats", "/api/notes", "/api/findings"]) {
      for (const params of [{ project: "//host/share" }, { project: "\\\\host\\share" }, { project: "relative" }, { project: key, repo: main }]) {
        const r = await call(path + q(params), { key: true });
        assert.deepEqual([r.status, r.json.code], [400, "BAD_INPUT"], path + JSON.stringify(params));
      }
    }
  });

  test("other sites and hosts are refused, as on every route", async () => {
    for (const path of ["/api/projects", "/api/chats", "/api/notes"]) {
      assert.equal((await call(path, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403, path);
      assert.equal((await call(path, { headers: { Host: "evil.example" } })).status, 403, path);
    }
  });

  test("a project key names a listed repo for budget, context and a new rule; other folders do not", async () => {
    // Only a subfolder is listed, and only a worktree is.
    const top = gitRepo("only-sub");
    const kept = gitRepo("only-tree");
    const keptTree = worktree(kept, "only-tree-w");
    lib.addNote(db, { repo: gitRepo("only-note"), kind: "fact", text: "not a listed repo" });
    db.prepare("INSERT INTO dispatch(id,session_id,repo,status,ts) VALUES('x1','X1',?,'done',?),('x2','X2',?,'done',?)").run(folder("only-sub", "a", "b"), at(1), keptTree, at(1));
    writeFileSync(join(top, ".agents-crew.json"), JSON.stringify({ budget: { daily_usd: 3 } }));
    writeFileSync(join(keptTree, ".agents-crew.json"), JSON.stringify({ budget: { daily_usd: 4 } }));
    writeFileSync(join(foundOnly, ".agents-crew.json"), JSON.stringify({ budget: { daily_usd: 99 } }));
    const daily = async (params) => (await get("/api/summary", params)).budget?.daily_usd;
    assert.equal(await daily({ project: canonRepo(top) }), 3);
    assert.equal(await daily({ repo: canonRepo(top) }), 3);
    assert.equal(await daily({ project: canonRepo(kept) }), 4, "the listed worktree answers for its repo");
    assert.equal(await daily({ project: canonRepo(foundOnly) }), undefined);

    const context = (repo) => call("/api/context" + q({ repo }));
    assert.equal(canonRepo((await context(canonRepo(top))).json.repo), canonRepo(top));
    assert.equal((await context(canonRepo(kept))).json.repo, keptTree);
    const rule = (repo) => call("/api/rules", { method: "POST", key: true, body: { text: `rule for ${repo.length} ${Math.random()}`, audience: "lead", scope: "repo", repo } });
    const saved = await rule(canonRepo(kept));
    assert.deepEqual([saved.status, saved.json.repo], [201, canonRepo(kept)]);

    // Listed for its notes, and still no repo to read or write.
    assert.ok((await get("/api/projects")).some((p) => p.key === canonRepo(join(base, "only-note"))));
    folder("only-sub", "c");
    const strangers = [base, dirname(base), join(top, "a"), join(top, "c"), foundOnly, join(base, "only-note"), join(top, ".."), "//host/share"];
    for (const path of strangers) {
      assert.equal((await context(path)).status, 400, path);
      assert.equal((await rule(path)).status, 400, path);
    }
  });
});
