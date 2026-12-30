import "./account-home.mjs"; // first: a temp home folder for this run and its children
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "cg-auto-"));
process.env.AGENTS_CREW_LOG_DIR = join(tmp, "log");
const { codegraphPlan, codegraphAutoOn, throttled, THROTTLE_MS, spawnPlan, codegraphAuto, createdByHook, initInProgress, childRunning, recordPid } = await import("../scripts/lib/codegraph-auto.mjs");
const { toolkit } = await import("../scripts/hooks/lib.mjs");

const repo = join(tmp, "repo");
const sub = join(repo, "src", "deep");
const home = join(tmp, "home");

before(() => {
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  mkdirSync(join(home, ".codegraph"), { recursive: true }); // CodeGraph's settings folder, no db
});
after(() => rmSync(tmp, { recursive: true, force: true }));

describe("codegraphPlan", () => {
  const t = { codegraph: true, codegraphIndex: false };
  test("off switch", () => {
    assert.equal(codegraphAutoOn({ AGENTS_CREW_CODEGRAPH_AUTO: "OFF" }), false);
    assert.equal(codegraphAutoOn({}), true);
    assert.equal(codegraphPlan({ t, cwd: sub, env: { AGENTS_CREW_CODEGRAPH_AUTO: "off" }, home }).action, "off");
  });
  test("no codegraph on PATH: nothing", () => {
    assert.equal(codegraphPlan({ t: { codegraph: false }, cwd: sub, env: {}, home }).action, "none");
  });
  test("unindexed git repo: init at repo root, from a subfolder", () => {
    assert.deepEqual(codegraphPlan({ t, cwd: sub, source: "startup", env: {}, home }), { action: "init", root: repo });
  });
  test("indexed repo: sync at index root", () => {
    const p = codegraphPlan({ t: { codegraph: true, codegraphIndex: join(repo, ".codegraph") }, cwd: sub, env: {}, home });
    assert.deepEqual(p, { action: "sync", root: repo });
  });
  test("compaction: nothing", () => {
    assert.equal(codegraphPlan({ t, cwd: sub, source: "compact", env: {}, home }).action, "none");
  });
  test("outside git: nothing", () => {
    assert.equal(codegraphPlan({ t, cwd: home, env: {}, home }).action, "none");
  });
  test("repo at home folder: nothing", () => {
    assert.equal(codegraphPlan({ t, cwd: sub, env: {}, home: repo }).action, "none");
  });
});

describe("throttle", () => {
  test("second call within window is throttled, later one is not", () => {
    const now = 1_000_000_000_000;
    assert.equal(throttled(repo, now), false);
    assert.equal(throttled(repo, now + 1000), true);
    assert.equal(throttled(repo, now + THROTTLE_MS + 1), false);
  });
});

describe("toolkit index detection", () => {
  test("~/.codegraph without a db is not a repo index", () => {
    assert.equal(toolkit(join(home, "proj")).codegraphIndex, false);
  });
  test(".codegraph with codegraph.db is the index", () => {
    mkdirSync(join(repo, ".codegraph"), { recursive: true });
    writeFileSync(join(repo, ".codegraph", "codegraph.db"), "");
    assert.equal(toolkit(sub).codegraphIndex, join(repo, ".codegraph"));
  });
});

describe("spawn plan", () => {
  const home2 = join(tmp, "home2");
  before(() => mkdirSync(home2, { recursive: true }));
  const cmdBin = "C:\\Program Files\\nodejs\\codegraph.cmd";

  test("plain binary: repo is the last arg, cwd is not the repo", () => {
    const p = spawnPlan("/usr/bin/codegraph", ["init", "--yes", "--local-only"], repo, { platform: "linux", home: home2 });
    assert.equal(p.cmd, "/usr/bin/codegraph");
    assert.deepEqual(p.argv, ["init", "--yes", "--local-only", repo]);
    assert.equal(p.opts.cwd, home2);
    assert.notEqual(p.opts.cwd, repo);
  });
  test(".cmd shim: one extra quote pair, repo quoted, neutral cwd, no cwd exe lookup", () => {
    const p = spawnPlan(cmdBin, ["sync", "--quiet"], repo, { platform: "win32", env: { ComSpec: "cmd.exe" }, home: home2 });
    assert.equal(p.cmd, "cmd.exe");
    assert.deepEqual(p.argv.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(p.argv[3], `""${cmdBin}" sync --quiet "${repo}""`);
    assert.ok(p.argv[3].includes(repo));
    assert.equal(p.opts.cwd, home2);
    assert.notEqual(p.opts.cwd, repo);
    assert.equal(p.opts.windowsVerbatimArguments, true);
    assert.equal(p.opts.env.NoDefaultCurrentDirectoryInExePath, "1");
  });
  test(".cmd shim: unsafe repo path is refused", () => {
    for (const ch of ['"', "%", "!", "^", "&", "|", "<", ">", "\r", "\n"]) {
      assert.equal(spawnPlan(cmdBin, ["init"], repo + ch + "x", { platform: "win32", home: home2 }), null, JSON.stringify(ch));
    }
  });
  test("non-.cmd binary accepts a path that cmd.exe would refuse", () => {
    assert.ok(spawnPlan("/usr/bin/codegraph", ["init"], repo + "&x", { platform: "linux", home: home2 }));
  });
});

describe("codegraphAuto", () => {
  const mk = (name, withIndex) => {
    const r = join(tmp, name);
    mkdirSync(join(r, ".git"), { recursive: true });
    if (withIndex) {
      mkdirSync(join(r, ".codegraph"), { recursive: true });
      writeFileSync(join(r, ".codegraph", "codegraph.db"), "");
    }
    return r;
  };
  const tk = (r) => ({ codegraph: true, codegraphIndex: existsSync(join(r, ".codegraph", "codegraph.db")) ? join(r, ".codegraph") : false });

  test("init runs with the repo as argument, outside the repo, and records created:true", () => {
    const r = mk("auto-a", false);
    const seen = [];
    const res = codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: (p) => seen.push(p) });
    assert.equal(res.started, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].argv.at(-1), r);
    assert.notEqual(seen[0].opts.cwd, r);
    assert.equal(createdByHook(r), true);
  });
  test("repo-supplied index is not synced", () => {
    const r = mk("auto-b", true);
    const seen = [];
    const res = codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: (p) => seen.push(p) });
    assert.equal(res.action, "sync");
    assert.equal(res.started, false);
    assert.equal(seen.length, 0);
    assert.equal(createdByHook(r), false);
  });
  test("index created by the hook is synced later, and the flag survives", () => {
    const r = mk("auto-c", false);
    codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: () => {} });
    mkdirSync(join(r, ".codegraph"), { recursive: true });
    writeFileSync(join(r, ".codegraph", "codegraph.db"), "");
    // Inside the throttle window nothing runs; rewrite the stamp to simulate time passing.
    const seen = [];
    assert.equal(codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: (p) => seen.push(p) }).started, false);
    assert.equal(throttled(r, Date.now() + THROTTLE_MS + 10, {}), false); // stamp rewritten, created kept
    assert.equal(createdByHook(r), true);
    const later = codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: (p) => seen.push(p) });
    assert.equal(later.action, "sync");
    assert.equal(later.started, true);
    assert.deepEqual(seen.at(-1).argv.slice(0, 2), ["sync", "--quiet"]);
  });
  test("records the child pid; a live child blocks init/sync even after the throttle", () => {
    const r = mk("auto-e", false);
    const seen = [];
    const first = codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: (p) => (seen.push(p), process.pid) });
    assert.equal(first.started, true);
    assert.equal(childRunning(r), true);
    assert.equal(throttled(r, Date.now() + THROTTLE_MS + 10, {}), false); // throttle expired (pid dropped by rewrite)
    recordPid(r, process.pid);
    const second = codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: (p) => seen.push(p) });
    assert.equal(second.started, false);
    assert.equal(second.indexing, true);
    assert.equal(seen.length, 1);
  });
  test("indexing flag: only while an init stamp is fresh and no db exists", () => {
    const r = mk("auto-f", false);
    assert.equal(initInProgress(r), false);
    codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: () => {} });
    const again = codegraphAuto({ t: tk(r), cwd: r, bin: "/usr/bin/codegraph", starter: () => {} });
    assert.equal(again.started, false);
    assert.equal(again.indexing, true); // throttled, but an init started moments ago
    assert.equal(initInProgress(r, Date.now() + THROTTLE_MS + 10), false);
    mkdirSync(join(r, ".codegraph"), { recursive: true });
    writeFileSync(join(r, ".codegraph", "codegraph.db"), "");
    assert.equal(initInProgress(r), false);
  });
  test("nothing started (no bin): no indexing flag", () => {
    const r = mk("auto-g", false);
    const prev = process.env.PATH;
    process.env.PATH = "";
    let res;
    try {
      res = codegraphAuto({ t: tk(r), cwd: r, bin: null, starter: () => {} });
    } finally {
      process.env.PATH = prev;
    }
    assert.equal(res.started, false);
    assert.ok(!res.indexing);
  });
  test("a stamp without created:true or for another root does not count", () => {
    const r = mk("auto-d", true);
    throttled(r, 1_000, {}); // plain stamp, no created flag
    assert.equal(createdByHook(r), false);
  });
});

test("a failed background run is recorded and reported by the next start", async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { childArgs } = await import("../scripts/lib/codegraph-auto.mjs");
  const r = join(tmp, "auto-failed");
  mkdirSync(r, { recursive: true });
  execFileSync("git", ["init", "-q", r]);
  const t = { codegraph: true, codegraphIndex: false };
  const run = () => codegraphAuto({ t, cwd: r, bin: process.execPath, starter: () => {} });
  const child = (code) => {
    const args = childArgs({ cmd: process.execPath, argv: ["-e", `process.exit(${code})`], opts: {}, root: r, action: "init" });
    assert.equal(spawnSync(process.execPath, args, { env: process.env }).status, 0);
  };
  assert.equal(run().failed, undefined);
  child(0);
  assert.equal(run().failed, undefined);
  child(3);
  const next = run();
  assert.equal(next.failed, 3);
  assert.equal(next.indexing, false); // not "indexing requested" after a failure
});
