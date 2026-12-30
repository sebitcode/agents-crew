// Tests for `crew init` (scripts/lib/repo-init.mjs). Every tool is a fake, every repo and HOME is a
// temporary folder: nothing on this machine is set up and nothing uses the network.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { after, describe, test } from "node:test";
import { crewEnv, repoUrl, rmTemp, runNode, tempDir, REPO } from "./helpers.mjs";

const base = tempDir("crew-init-");
const temps = [base];
after(() => temps.forEach(rmTemp));
// The index record and the launcher are read from this process: keep them in a temp folder.
Object.assign(process.env, { HOME: base, USERPROFILE: base, AGENTS_CREW_LOG_DIR: join(base, "log") });

const { runInit } = await import(repoUrl("scripts/lib/repo-init.mjs"));
const { codegraphAuto, createdByHook, initInProgress, markPending, pendingIndex, recordPid, throttled, THROTTLE_MS } = await import(repoUrl("scripts/lib/codegraph-auto.mjs"));
const { toolkit, toolkitLines, statusSummary, loadConfig, shellWord, unsafeRoot } = await import(repoUrl("scripts/hooks/lib.mjs"));

const win = process.platform === "win32";

// One script plays both tools. FAKE holds comma separated modes.
const FAKE = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [name, ...args] = process.argv.slice(2);
const modes = String(process.env.FAKE ?? "").split(",");
appendFileSync(join(process.env.FAKE_ROOT, "calls.log"), [name, ...args].join(" ") + " | " + process.cwd() + "\\n");
if (modes.includes(name + "fail")) { console.error(name + " broke"); process.exit(1); }
if (modes.includes(name + "empty")) process.exit(0);
if (modes.includes(name + "partial")) {
  const file = name === "codegraph" ? ".codegraph/codegraph.db" : ".blocks/config.toml";
  mkdirSync(file.split("/")[0], { recursive: true });
  writeFileSync(file, "half");
  console.error(name + " broke");
  process.exit(1);
}
if (name === "codegraph") { mkdirSync(".codegraph", { recursive: true }); writeFileSync(".codegraph/codegraph.db", "x"); }
else {
  mkdirSync(".blocks", { recursive: true });
  writeFileSync(".blocks/config.toml", "x");
  writeFileSync(".blocks/INDEX.md", "x");
  appendFileSync("AGENTS.md", "blocks\\n");
}
`;

function sandbox({ tools = ["codegraph", "caveman-blocks"], modes = "" } = {}) {
  const root = tempDir("crew-init-box-");
  temps.push(root);
  const bin = join(root, "bin");
  const home = join(root, "home");
  const repo = join(root, "repo");
  for (const dir of [bin, home, repo, join(repo, ".git")]) mkdirSync(dir);
  const script = join(root, "fake.mjs");
  writeFileSync(script, FAKE);
  for (const tool of tools) {
    const file = join(bin, win ? `${tool}.cmd` : tool);
    writeFileSync(file, win ? `@"${process.execPath}" "${script}" ${tool} %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" ${tool} "$@"\n`);
    chmodSync(file, 0o755);
  }
  const env = crewEnv(join(root, "log"), { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(root, "local"), FAKE_ROOT: root, FAKE: modes });
  for (const key of Object.keys(env)) if (/^(path|codegraph_.*)$/i.test(key)) delete env[key];
  env.PATH = bin;
  const calls = () => (existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8").trim().split("\n") : []);
  const init = async (opts = {}) => {
    let text = "";
    const code = await runInit({ env, cwd: repo, log: (line) => (text += `${line}\n`), write: (chunk) => (text += chunk), ...opts });
    return { code, text };
  };
  return { root, bin, home, repo, env, calls, init };
}

const has = (box, file) => existsSync(join(box.repo, file));
const row = (text, step) => text.split("\n").filter((l) => l.startsWith(`${step} `)).at(-1) ?? "";
const commands = (box) => box.calls().map((l) => l.split(" | ")[0]);

describe("crew init", () => {
  test("all missing: runs both in the root, records the index, lists files to commit", async () => {
    const box = sandbox();
    let question = "";
    const r = await box.init({ isTTY: true, confirm: async (q) => ((question = q), true) });
    assert.equal(r.code, 0, r.text);
    assert.equal(question, "Run codegraph, blocks in this repo?");
    assert.deepEqual(commands(box), ["codegraph init --yes --local-only", "caveman-blocks init"]);
    for (const line of box.calls()) assert.ok(line.toLowerCase().endsWith("repo"), line);
    assert.match(row(r.text, "codegraph"), /done .*local, not in git/);
    assert.match(r.text, /created {2}AGENTS\.md/);
    assert.match(r.text, /created {2}\.blocks\/config\.toml/);
    assert.match(r.text, /created {2}\.blocks\/INDEX\.md/);
    assert.ok(createdByHook(box.repo));
    assert.ok(!has(box, ".agents-crew.json"));
  });

  test("an existing AGENTS.md is reported as changed", async () => {
    const box = sandbox();
    writeFileSync(join(box.repo, "AGENTS.md"), "mine\n");
    const r = await box.init({ yes: true, only: ["blocks"] });
    assert.match(r.text, /changed {2}AGENTS\.md/);
  });

  test("all ready: nothing to do, no question", async () => {
    const box = sandbox();
    await box.init({ yes: true });
    const r = await box.init({ isTTY: true, confirm: async () => assert.fail("must not ask") });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Nothing to do\./);
    assert.equal(box.calls().length, 2);
  });

  test("from a subfolder, and in a worktree where .git is a file", async () => {
    const box = sandbox();
    const sub = join(box.repo, "a", "b");
    mkdirSync(sub, { recursive: true });
    const r = await box.init({ yes: true, cwd: sub });
    assert.equal(r.code, 0, r.text);
    assert.ok(has(box, ".blocks/config.toml") && has(box, ".codegraph/codegraph.db"));
    const tree = join(box.root, "tree");
    mkdirSync(tree);
    writeFileSync(join(tree, ".git"), "gitdir: elsewhere\n");
    assert.equal((await box.init({ yes: true, cwd: tree })).code, 0);
    assert.ok(existsSync(join(tree, ".blocks", "config.toml")));
  });

  test("not a repo, home folder and filesystem root: nothing runs", async () => {
    const box = sandbox();
    const plain = join(box.root, "plain");
    mkdirSync(plain);
    const outside = await box.init({ yes: true, cwd: plain });
    assert.equal(outside.code, 1);
    assert.match(outside.text, /Not in a git repository/);
    mkdirSync(join(box.home, ".git"));
    const home = await box.init({ yes: true, cwd: box.home });
    assert.equal(home.code, 1);
    assert.match(home.text, /Refused/);
    const top = await box.init({ yes: true, cwd: parse(box.root).root });
    assert.equal(top.code, 1);
    assert.deepEqual(box.calls(), []);
  });

  for (const [label, opts, code, message] of [
    ["declined", { isTTY: true, confirm: async () => false }, 1, /Nothing changed/],
    ["no terminal and no --yes", {}, 1, /Run again with --yes/],
    ["--check", { check: true, yes: true }, 0, /blocks +missing/],
    ["--dry-run", { dryRun: true, yes: true, withConfig: true }, 0, /codegraph(\.cmd)?"? init --yes --local-only\n +\S.*caveman-blocks(\.cmd)?"? init\n +create \.agents-crew\.json/i],
  ]) {
    test(`${label}: nothing changes`, async () => {
      const box = sandbox();
      const r = await box.init(opts);
      assert.equal(r.code, code, r.text);
      assert.match(r.text, message);
      assert.deepEqual(box.calls(), []);
      for (const file of [".codegraph", ".blocks", "AGENTS.md", ".agents-crew.json"]) assert.ok(!has(box, file), file);
      assert.ok(!createdByHook(box.repo));
    });
  }

  test("a missing tool is skipped; naming it in --only is a failure", async () => {
    const box = sandbox({ tools: ["codegraph"] });
    const all = await box.init({ yes: true });
    assert.equal(all.code, 0, all.text);
    assert.match(row(all.text, "blocks"), /skipped .*crew setup/);
    const none = sandbox({ tools: ["codegraph"] });
    for (const opts of [{ yes: true }, { check: true }, { dryRun: true }]) {
      assert.equal((await none.init({ ...opts, only: ["blocks"] })).code, 1);
    }
    const mixed = await none.init({ yes: true, only: ["codegraph", "blocks"] });
    assert.equal(mixed.code, 1);
    assert.ok(has(none, ".codegraph/codegraph.db"));
  });

  test("no tool installed: says so and fails, but --check stays 0", async () => {
    const box = sandbox({ tools: [] });
    const r = await box.init({ yes: true });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /Nothing was set up: codegraph and caveman-blocks not installed\. Run `crew setup`/);
    assert.doesNotMatch(r.text, /Nothing to do/);
    assert.equal((await box.init({ check: true })).code, 0);
  });

  test("ready and skipped: the skipped tool is named, and unchanged rows show no changes", async () => {
    const box = sandbox({ tools: ["codegraph"] });
    await box.init({ yes: true });
    const r = await box.init({ yes: true });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Nothing else to do\. Skipped, not installed: caveman-blocks/);
    assert.match(row(r.text, "codegraph"), /ready +-$/);
    assert.match(row(r.text, "blocks"), /skipped +not installed: crew setup installs it$/);
  });

  test("the commands are shown before the question, with the AGENTS.md note", async () => {
    const box = sandbox();
    writeFileSync(join(box.repo, "AGENTS.md"), "mine\n");
    let shown = "";
    let text = "";
    const r = await box.init({ isTTY: true, log: (line) => (text += `${line}\n`), confirm: async () => ((shown = text), false) });
    assert.equal(r.code, 1);
    assert.match(shown, /codegraph(\.cmd)?"? init --yes --local-only\n +\S.*caveman-blocks(\.cmd)?"? init\n/i);
    assert.match(shown, /edits your existing AGENTS\.md/);
  });

  test("an unsafe CLAUDE.md or GEMINI.md is refused; existing ones are noted", async () => {
    for (const name of ["CLAUDE.md", "GEMINI.md"]) {
      const box = sandbox();
      mkdirSync(join(box.repo, name));
      const r = await box.init({ yes: true, only: ["blocks"] });
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, new RegExp(`refused +${name.replace(".", "\\.")} is not a file`));
      assert.deepEqual(box.calls(), []);
      rmSync(join(box.repo, name), { recursive: true });
      writeFileSync(join(box.repo, name), "mine\n");
      assert.match((await box.init({ dryRun: true, only: ["blocks"] })).text, new RegExp(`edits your existing ${name.replace(".", "\\.")}`));
    }
  });

  test("files of a failed step are not listed under To commit", async () => {
    const box = sandbox({ modes: "caveman-blockspartial" });
    const r = await box.init({ yes: true, withConfig: true });
    assert.equal(r.code, 1);
    const [good, bad] = r.text.split("The blocks step failed");
    assert.match(good, /To commit[\s\S]*created {2}\.agents-crew\.json/);
    assert.doesNotMatch(good, /\.blocks\/config\.toml\n/);
    assert.match(bad, /Check these files before you commit them:\n +created {2}\.blocks\/config\.toml/);
    assert.match(r.text, /crew config set <key> <value> --repo/);
  });

  test("caveman-blocks only in ~/.caveman/bin is found", async () => {
    const box = sandbox({ tools: [] });
    const dir = join(box.home, ".caveman", "bin");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, win ? "caveman-blocks.cmd" : "caveman-blocks");
    const script = join(box.root, "fake.mjs");
    writeFileSync(file, win ? `@"${process.execPath}" "${script}" caveman-blocks %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" caveman-blocks "$@"\n`);
    chmodSync(file, 0o755);
    const r = await box.init({ yes: true, only: ["blocks"] });
    assert.equal(r.code, 0, r.text);
    assert.ok(has(box, ".blocks/config.toml"));
  });

  test("one failing step does not stop the others", async () => {
    const box = sandbox({ modes: "codegraphfail" });
    const r = await box.init({ yes: true });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "codegraph"), /failed .*codegraph broke/);
    assert.match(row(r.text, "blocks"), /done/);
    assert.deepEqual(pendingIndex(box.repo), { running: false });
  });

  test("exit 0 without the expected file is a failure", async () => {
    const box = sandbox({ modes: "codegraphempty,caveman-blocksempty" });
    const r = await box.init({ yes: true });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "codegraph"), /failed .*codegraph\.db is missing/);
    assert.match(row(r.text, "blocks"), /failed .*config\.toml is missing/);
    assert.deepEqual(pendingIndex(box.repo), { running: false });
  });

  test("config only on request, valid, and an existing one is kept", async () => {
    const box = sandbox();
    const r = await box.init({ yes: true, only: ["config"] });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /created {2}\.agents-crew\.json/);
    assert.deepEqual(box.calls(), []);
    const config = loadConfig(box.repo);
    assert.deepEqual(config.warnings, []);
    assert.ok(config.sources.some((p) => p.startsWith(box.repo)));
    const mine = '{"budget":{"daily_usd":5}}';
    writeFileSync(join(box.repo, ".agents-crew.json"), mine);
    const again = await box.init({ yes: true, withConfig: true });
    assert.equal(again.code, 0, again.text);
    assert.match(row(again.text, "config"), /config +/);
    assert.equal(readFileSync(join(box.repo, ".agents-crew.json"), "utf8"), mine);
  });

  test("the hook is indexing this repo: in progress, no second index", async () => {
    const box = sandbox();
    throttled(box.repo, Date.now(), { created: true });
    recordPid(box.repo, process.pid);
    const r = await box.init({ yes: true, only: ["codegraph"] });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "codegraph"), /in progress/);
    assert.match(r.text, /Nothing to do\./);
    assert.deepEqual(box.calls(), []);
  });

  test("a record without a running child does not block", async () => {
    const box = sandbox();
    throttled(box.repo, Date.now(), { created: true });
    recordPid(box.repo, 2 ** 30);
    const r = await box.init({ yes: true, only: ["codegraph"] });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(commands(box), ["codegraph init --yes --local-only"]);
  });

  // The session start hook, without spawning anything.
  const hook = (box, indexed) => {
    let spawned = 0;
    const r = codegraphAuto({ t: { codegraph: true, codegraphIndex: indexed }, cwd: box.repo, source: "startup", bin: join(box.bin, "codegraph"), starter: () => void spawned++ });
    return { ...r, spawned };
  };

  test("a chat that starts while crew init indexes does not start a second init", async () => {
    const box = sandbox();
    let during;
    let again;
    const r = await box.init({
      yes: true,
      only: ["codegraph"],
      write: () => {
        during ??= hook(box, false);
        again ??= box.init({ check: true, only: ["codegraph"] });
      },
      env: { ...box.env, FAKE: "codegraphfail" },
    });
    assert.equal(r.code, 1, r.text);
    assert.equal(during.spawned, 0);
    assert.equal(during.indexing, true);
    assert.match((await again).text, /codegraph +in progress/);
  });

  test("an index left by a failed run is incomplete: not synced, and built again", async () => {
    const box = sandbox({ modes: "codegraphpartial" });
    assert.equal((await box.init({ yes: true, only: ["codegraph"] })).code, 1);
    assert.ok(has(box, ".codegraph/codegraph.db"));
    assert.equal(hook(box, true).spawned, 0);
    throttled(box.repo, Date.now() + THROTTLE_MS + 10);
    assert.deepEqual(pendingIndex(box.repo), { running: false });
    const dry = await box.init({ dryRun: true, only: ["codegraph"] });
    assert.match(dry.text, /codegraph +incomplete/);
    assert.match(dry.text, /codegraph(\.cmd)?"? init --yes --local-only\n +\S.*codegraph(\.cmd)?"? index\n/i);
    box.env.FAKE = "";
    const r = await box.init({ yes: true, only: ["codegraph"] });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(commands(box).slice(1), ["codegraph init --yes --local-only", "codegraph index"]);
    assert.equal(pendingIndex(box.repo), null);
    assert.ok(createdByHook(box.repo));
  });

  test("a run stopped before it could report stays incomplete", async () => {
    const box = sandbox();
    mkdirSync(join(box.repo, ".codegraph"));
    writeFileSync(join(box.repo, ".codegraph", "codegraph.db"), "half");
    markPending(box.repo, 2 ** 30);
    assert.match((await box.init({ check: true })).text, /codegraph +incomplete/);
  });

  test("an index that came with the repo is never recorded as ours", async () => {
    const box = sandbox();
    mkdirSync(join(box.repo, ".codegraph"));
    writeFileSync(join(box.repo, ".codegraph", "codegraph.db"), "theirs");
    assert.equal((await box.init({ yes: true })).code, 0);
    assert.ok(!createdByHook(box.repo));
  });

  test("a deleted index is built again right after a successful run", async () => {
    const box = sandbox();
    await box.init({ yes: true, only: ["codegraph"] });
    rmSync(join(box.repo, ".codegraph"), { recursive: true });
    assert.equal(initInProgress(box.repo), false);
    const r = await box.init({ yes: true, only: ["codegraph"] });
    assert.ok(has(box, ".codegraph/codegraph.db"), r.text);
    assert.equal(box.calls().length, 2);
  });

  test("blocks without INDEX.md is not ready", async () => {
    const box = sandbox({ modes: "caveman-blockspartial" });
    assert.equal((await box.init({ yes: true, only: ["blocks"] })).code, 1);
    box.env.FAKE = "";
    const r = await box.init({ yes: true, only: ["blocks"] });
    assert.match(row(r.text, "blocks"), /done/);
    assert.ok(has(box, ".blocks/INDEX.md"));
  });

  test("a home reached through a link is still refused", () => {
    const box = sandbox();
    const link = join(box.root, "link");
    symlinkSync(box.home, link, win ? "junction" : "dir");
    assert.ok(unsafeRoot(link, box.home));
    assert.ok(unsafeRoot(box.home, link));
    assert.ok(!unsafeRoot(box.repo, link));
  });

  test("CLI: --help, unknown step and not a repo", async () => {
    const box = sandbox();
    const plain = join(box.root, "plain");
    mkdirSync(plain);
    const cli = (args) => runNode([join(REPO, "scripts", "crew.mjs"), "init", ...args], { env: box.env });
    assert.match((await cli(["--help"])).stdout, /Usage: crew init/);
    assert.equal((await cli(["--only", "nope"])).code, 2);
  });
});

describe("crew init hints", () => {
  const t = { codegraph: true, codegraphIndex: false, caveman: true, blocks: true, blocksRepo: false, blocksBin: "~/.caveman/bin/caveman-blocks", crewBin: false };
  const summary = (tk) => statusSummary({ version: "1", roles: 1, mode: "strict", t: tk });

  test("with the launcher: one `crew init` hint, still never run by the agent", () => {
    const lines = toolkitLines({ ...t, initCmd: "crew init" }, "lead").filter((l) => l.includes("crew init"));
    assert.equal(lines.length, 2);
    for (const l of lines) assert.match(l, /never run it yourself/);
    const s = summary({ ...t, initCmd: "crew init" });
    assert.match(s, /^Enable:.*`crew init` \(set up this repo: CodeGraph index, Caveman Blocks\)/m);
    assert.doesNotMatch(s, /codegraph init|caveman-blocks init/);
    assert.match(s, /add ~\/\.caveman\/bin to PATH/);
  });

  test("without the launcher: the separate commands", () => {
    assert.match(summary({ ...t, initCmd: null }), /`codegraph init`.*caveman-blocks init`/);
    assert.match(toolkitLines(t, "lead")[0], /codegraph init/);
  });

  test("the launcher path can be pasted, with a space in the user folder", () => {
    assert.equal(shellWord("C:\\Users\\John Doe\\.agents-crew\\bin\\crew.cmd", "C:\\Users\\John Doe", "win32"), "~/.agents-crew/bin/crew.cmd");
    assert.equal(shellWord("/home/john doe/.agents-crew/bin/crew", "/home/john doe", "linux"), "~/.agents-crew/bin/crew");
    assert.equal(shellWord("D:\\my logs\\bin\\crew.cmd", "C:\\Users\\a", "win32"), "& 'D:\\my logs\\bin\\crew.cmd'");
    assert.equal(shellWord("/srv/my logs/crew", "/home/a", "linux"), "'/srv/my logs/crew'");
  });

  test("toolkit: the command needs the launcher and a git repo", () => {
    const box = sandbox();
    const launcher = join(base, "log", "bin", win ? "crew.cmd" : "crew");
    assert.equal(toolkit(box.repo).initCmd, null);
    mkdirSync(join(base, "log", "bin"), { recursive: true });
    writeFileSync(launcher, "");
    const prev = process.env.PATH;
    try {
      assert.equal(toolkit(box.repo).initCmd, `${shellWord(launcher)} init`);
      chmodSync(launcher, 0o755);
      process.env.PATH = join(base, "log", "bin");
      assert.equal(toolkit(box.repo).initCmd, "crew init");
      assert.equal(toolkit(box.home).initCmd, null);
    } finally {
      process.env.PATH = prev;
    }
  });
});
