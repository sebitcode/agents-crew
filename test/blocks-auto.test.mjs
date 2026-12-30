import "./account-home.mjs"; // first: a temp home folder for this run and its children
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { crewEnv, runHook } = await import("./helpers.mjs");
const tmp = mkdtempSync(join(tmpdir(), "bl-auto-"));
process.env.AGENTS_CREW_LOG_DIR = join(tmp, "log");
const { blocksAuto, blocksAutoOn } = await import("../scripts/lib/blocks-auto.mjs");
const { blocksAutoLine, statusSummary, toolkitLines } = await import("../scripts/hooks/lib.mjs");
after(() => rmSync(tmp, { recursive: true, force: true }));

const home = join(tmp, "home");
mkdirSync(home);
const win = process.platform === "win32";
const BIN = join(tmp, "tools", win ? "caveman-blocks.exe" : "caveman-blocks");
let n = 0;
const mk = () => {
  const repo = join(tmp, `repo${++n}`);
  mkdirSync(join(repo, ".git"), { recursive: true });
  return repo;
};
// A runner that writes what the tool writes.
const fake = (calls) => (bin, root, env) => {
  calls.push({ bin, root, env });
  mkdirSync(join(root, ".blocks"), { recursive: true });
  for (const f of ["config.toml", "INDEX.md"]) writeFileSync(join(root, ".blocks", f), "x");
  for (const f of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) writeFileSync(join(root, f), "blocks\n");
  return { status: 0 };
};
const run = (cwd, extra = {}) => {
  const calls = [];
  const res = blocksAuto({ cwd, source: "startup", env: {}, home, bin: BIN, runner: fake(calls), ...extra });
  return { ...res, calls };
};

test("off switch, any case", () => {
  assert.equal(blocksAutoOn({}), true);
  assert.equal(blocksAutoOn({ AGENTS_CREW_BLOCKS_AUTO: "OFF" }), false);
  const r = run(mk(), { env: { AGENTS_CREW_BLOCKS_AUTO: "Off" } });
  assert.equal(r.action, "off");
  assert.equal(r.calls.length, 0);
});

test("runs at the repo root from a subfolder and lists created and changed files", () => {
  const repo = mk();
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "CLAUDE.md"), "mine\n");
  writeFileSync(join(repo, "GEMINI.md"), "mine\n");
  const r = run(join(repo, "src"));
  assert.equal(r.action, "done");
  assert.equal(r.calls[0].root, repo);
  assert.deepEqual(r.files, [
    { file: ".blocks/config.toml", created: true },
    { file: ".blocks/INDEX.md", created: true },
    { file: "AGENTS.md", created: true },
    { file: "CLAUDE.md", created: false },
    { file: "GEMINI.md", created: false },
  ]);
  const line = blocksAutoLine(r);
  assert.match(line, /created \.blocks\/config\.toml, \.blocks\/INDEX\.md, AGENTS\.md; changed CLAUDE\.md, GEMINI\.md\. Nothing committed/);
  assert.match(line, /AGENTS_CREW_BLOCKS_AUTO=off/);
  const t = { blocks: true, blocksRepo: join(repo, ".blocks"), blocksAuto: r };
  assert.match(toolkitLines(t, "lead").join("\n"), /do not mix them into unrelated commits/);
  assert.doesNotMatch(toolkitLines(t, "crew").join("\n"), /unrelated commits/);
  assert.ok(statusSummary({ version: "1", roles: 1, mode: "on", t }).includes(line));
});

test("skipped: compact, no git, home, .git file, .blocks of any kind, CI", () => {
  const skipped = (cwd, extra) => {
    const r = run(cwd, extra);
    assert.equal(r.action, "none");
    assert.equal(r.calls.length, 0);
  };
  skipped(mk(), { source: "compact" });
  skipped(join(tmp, "home"));
  const h = mk();
  skipped(h, { home: h });
  const worktree = join(tmp, "worktree");
  mkdirSync(worktree);
  writeFileSync(join(worktree, ".git"), "gitdir: ../x\n");
  skipped(worktree);
  const file = mk();
  writeFileSync(join(file, ".blocks"), "");
  skipped(file);
  const dir = mk();
  mkdirSync(join(dir, ".blocks"));
  skipped(dir);
  const dangling = mk();
  // A junction needs no rights on Windows.
  symlinkSync(join(tmp, "nowhere"), join(dangling, ".blocks"), win ? "junction" : "dir");
  skipped(dangling);
  for (const CI of ["true", "1"]) skipped(mk(), { env: { CI } });
  assert.equal(run(mk(), { env: { CI: "false" } }).action, "done");
});

test("unsafe AGENTS.md or CLAUDE.md is refused", () => {
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const repo = mk();
    mkdirSync(join(repo, name));
    const r = run(repo);
    assert.equal(r.action, "refused");
    assert.equal(r.reason, `${name} is not a file`);
    assert.equal(r.calls.length, 0);
    assert.match(blocksAutoLine(r), /skipped: \S+ is not a file\./);
  }
});

test("binary: missing, relative, in the repo, a script", () => {
  const repo = mk();
  for (const bin of [undefined, "caveman-blocks", join(repo, "caveman-blocks.exe")]) {
    const r = run(repo, { bin });
    assert.equal(r.action, "none");
    assert.equal(r.calls.length, 0);
  }
  assert.equal(run(repo, { bin: join(tmp, "tools", "caveman-blocks.cmd") }).action, "none");
  // None of these used up the one attempt.
  assert.equal(run(repo).action, "done");
});

test("binary lookup: not from the repo or a relative PATH entry, else ~/.caveman/bin", () => {
  const name = win ? "caveman-blocks.exe" : "caveman-blocks";
  const put = (dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), "", { mode: 0o755 });
    return join(dir, name);
  };
  const h = join(tmp, "home2");
  const fallback = put(join(h, ".caveman", "bin"));
  const repo = mk();
  put(join(repo, "bin"));
  const env = { PATH: [join(repo, "bin"), "bin"].join(win ? ";" : ":") };
  const r = run(repo, { bin: undefined, env, home: h });
  assert.equal(r.calls[0].bin, fallback);
  assert.doesNotMatch(r.calls[0].env.PATH ?? "", /repo/);
});

test("mode off", () => {
  const r = run(mk(), { env: { AGENTS_CREW_MODE: "OFF" } });
  assert.equal(r.action, "off");
  assert.equal(r.calls.length, 0);
});

test("a .cmd or .bat on PATH does not hide ~/.caveman/bin", { skip: !win }, () => {
  const h = join(tmp, "home4");
  const exe = join(h, ".caveman", "bin", "caveman-blocks.exe");
  const shims = join(tmp, "shims");
  for (const dir of [join(h, ".caveman", "bin"), shims]) mkdirSync(dir, { recursive: true });
  for (const file of [exe, join(shims, "caveman-blocks.cmd"), join(shims, "caveman-blocks.bat")]) writeFileSync(file, "");
  const r = run(mk(), { bin: undefined, home: h, env: { PATH: shims, PATHEXT: ".CMD;.BAT;.EXE" } });
  assert.equal(r.calls[0].bin, exe);
});

test("once per checkout: not after .blocks is deleted, again after a new clone", () => {
  const repo = mk();
  assert.equal(run(repo).action, "done");
  rmSync(join(repo, ".blocks"), { recursive: true });
  assert.equal(run(repo).action, "none");
  rmSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".git"));
  assert.equal(run(repo).action, "done");
});

test("the record is written before the run: a second chat during it does not run", () => {
  const repo = mk();
  let second;
  run(repo, { runner: () => ((second = run(repo)), { status: 0 }) });
  assert.equal(second.action, "none");
  assert.equal(second.calls.length, 0);
});

test("a record that cannot be written means no run", () => {
  const prev = process.env.AGENTS_CREW_LOG_DIR;
  const log = join(tmp, "bad-log");
  mkdirSync(log);
  writeFileSync(join(log, "blocks-auto"), ""); // a file where the folder belongs
  process.env.AGENTS_CREW_LOG_DIR = log;
  try {
    const r = run(mk());
    assert.equal(r.action, "refused");
    assert.equal(r.calls.length, 0);
  } finally {
    process.env.AGENTS_CREW_LOG_DIR = prev;
  }
});

test("failure and timeout are reported and not retried", () => {
  const cases = [
    [{ status: 2 }, "exit code 2"],
    [{ status: null, error: Object.assign(new Error("t"), { code: "ETIMEDOUT" }) }, "timed out"],
  ];
  for (const [result, reason] of cases) {
    const repo = mk();
    const r = run(repo, { runner: () => (writeFileSync(join(repo, "AGENTS.md"), "half"), result) });
    assert.equal(r.action, "failed");
    assert.equal(r.reason, reason);
    assert.match(blocksAutoLine(r), /failed: .*Check these files \(created AGENTS\.md\)/);
    assert.equal(run(repo).action, "none");
  }
});

test("a runner that throws does not reach the hook", () => {
  const repo = mk();
  assert.equal(run(repo, { runner: () => { throw new Error("boom"); } }).action, "none");
  assert.equal(existsSync(join(repo, ".blocks")), false);
});

// The hook itself, with a stand-in binary: a copy of node, which runs the file `init` in the repo.
// One copy for all tests, started once here: the first start of a new program can take seconds on a busy
// Windows machine (virus scan), which is more than the hook waits.
const hookHome = join(tmp, "hook-home");
function standIn() {
  const bin = join(hookHome, ".caveman", "bin", win ? "caveman-blocks.exe" : "caveman-blocks");
  if (existsSync(bin)) return;
  mkdirSync(join(hookHome, ".caveman", "bin"), { recursive: true });
  copyFileSync(process.execPath, bin);
  assert.equal(spawnSync(bin, ["--version"]).status, 0);
}

function hook(source) {
  standIn();
  const repo = mk();
  writeFileSync(join(repo, "init"), 'const fs = require("fs"); fs.mkdirSync(".blocks"); fs.writeFileSync("CLAUDE.md", "x");');
  const env = crewEnv(join(tmp, "hook-log"), {
    HOME: hookHome,
    USERPROFILE: hookHome,
    CREW_TEST_HOME: hookHome,
    CLAUDE_CONFIG_DIR: join(tmp, "claude"),
    PATH: "",
    Path: "",
    CI: "",
    AGENTS_CREW_BLOCKS_AUTO: "on",
    AGENTS_CREW_CODEGRAPH_AUTO: "off",
    AGENTS_CREW_BACKUP: "off",
    AGENTS_CREW_UI: "off",
  });
  const r = runHook("session-start.mjs", { cwd: repo, session_id: "bl", source }, env);
  assert.equal(r.status, 0, r.stderr);
  return r;
}

test("session-start runs it and reports the files", () => {
  const r = hook("startup");
  assert.match(r.json.systemMessage, /Blocks: {2}ran `caveman-blocks init`: created CLAUDE\.md\. Nothing committed/);
  assert.doesNotMatch(r.json.systemMessage, /repo not initialised/);
  assert.match(r.json.hookSpecificOutput.additionalContext, /Caveman Blocks in .*check \.blocks\/INDEX\.md/);
  assert.match(r.json.hookSpecificOutput.additionalContext, /do not mix them into unrelated commits/);
});

test("on /clear the user still hears of it, without the status block", () => {
  const r = hook("clear");
  assert.match(r.json.systemMessage, /^Blocks: {2}ran `caveman-blocks init`[^\n]*$/);
});
