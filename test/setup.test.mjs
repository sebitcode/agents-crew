// Tests for `crew setup` (scripts/lib/toolchain.mjs). Every tool here is a fake: nothing is installed
// on this machine and nothing uses the network.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { REPO, crewEnv, repoUrl, rmTemp, tempDir } from "./helpers.mjs";

const { runSetup, CODEGRAPH_SHA256 } = await import(repoUrl("scripts/lib/toolchain.mjs"));
const { checkPython, planPython, fixPython, unsafeFolder } = await import(repoUrl("scripts/lib/python.mjs"));

const win = process.platform === "win32";
const temps = [];
after(() => temps.forEach(rmTemp));

// One script plays every tool. FAKE holds comma separated failure modes.
const FAKE = `
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
const root = process.env.FAKE_ROOT;
const win = process.platform === "win32";
const [name, ...args] = process.argv.slice(2);
const modes = String(process.env.FAKE ?? "").split(",");
const has = (m) => modes.includes(m);
appendFileSync(join(root, "calls.log"), JSON.stringify({ name, args, cwd: process.cwd(), version: process.env.CODEGRAPH_VERSION, ps: process.env.PSModulePath ?? process.env.PSMODULEPATH, git: process.env.GIT_DIR ?? process.env.GIT_WORK_TREE, venv: process.env.VIRTUAL_ENV, auto: process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL }) + "\\n");
const make = (dir, tool) => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, win ? tool + ".cmd" : tool);
  const script = join(root, "fake.mjs");
  writeFileSync(file, win ? '@"' + process.execPath + '" "' + script + '" ' + tool + " %*\\r\\n" : '#!/bin/sh\\nexec "' + process.execPath + '" "' + script + '" ' + tool + ' "$@"\\n');
  chmodSync(file, 0o755);
};
const fail = (text) => { console.error(text); process.exit(1); };
const [cmd] = args;
if (name === "python3") console.log("Python 3.14.0");
else if (name === "py-old") console.log("Python 3.9.1");
else if (name === "py-broken") fail("Python was not found");
else if (name === "winget") make(join(root, "bin"), "pymanager");
else if (name === "pymanager" || name === "brew") {
  if (has("instfail")) fail("no network");
  if (!has("noinstall")) make(has("managed") ? join(process.env.LOCALAPPDATA, "Python", "bin") : join(root, "bin"), "python3");
} else if (name === "git") {
  if (!has("nogitdir")) mkdirSync(".git", { recursive: true });
} else if (name === "pnpm") {
  if (cmd === "bin") console.log(join(root, "pnpm-bin"));
  else if (has("noglobal")) fail(" ERR_PNPM_NO_GLOBAL_BIN_DIR  Unable to find the global bin directory");
  else make(join(root, "pnpm-bin"), "caveman");
} else if (name === "caveman") {
  const saved = join(root, "saved");
  if (cmd === "--version") console.log(JSON.stringify({ version: has("oldcaveman") ? "5.0.0" : "5.1.0" }, null, 2));
  else if (cmd === "doctor") {
    const set = () => existsSync(join(root, "home", ".caveman", "cloud.json"));
    if (has("tree")) {
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeFileSync(join(root, "grandchild"), String(grandchild.pid));
    }
    if (has("hang") || has("tree")) setInterval(() => {}, 1000);
    else if (has("unset") && !set()) fail("\\u2717 not set up");
    else if (has("unhealthy")) console.log("\\u2717 not healthy");
    else if (has("long")) fail("\\u001b[32m\\u2713 config\\u001b[0m\\n\\u001b[31m\\u2717 proxy down\\u001b[0m\\n  fix: caveman proxy start\\n\\u2713 mcp");
    else if (has("sick")) fail("proxy is not running");
    else console.log("\\u2713 healthy");
  } else if (cmd === "shrink") {
    writeFileSync(saved, execFileSync(args[2], args.slice(3)));
    console.log("short\\nrecover: caveman retrieve ccr_abc123>");
  } else if (cmd === "retrieve") process.stdout.write(has("lossy") ? "other" : readFileSync(saved));
  else if (cmd === "setup" && args.includes("--dry-run")) console.log("Dry run: nothing was written.");
  else if (cmd === "setup") {
    mkdirSync(join(root, "home", ".caveman"), { recursive: true });
    writeFileSync(join(root, "home", ".caveman", "cloud.json"), "{}");
    if (!has("noblocks")) make(join(root, "home", ".caveman", "bin"), "caveman-blocks");
  }
} else if (name === "caveman-blocks") {
  if (cmd === "--version") console.log("caveman-blocks version 0.1.0");
  if (cmd === "add" && has("nopython")) fail("fail json-peek: blocks need Python 3.10 or later");
  if (cmd === "add" && has("badblocks")) fail("registry unreachable");
} else if (name === "codegraph") {
  if (cmd === "--version") has("badcodegraph") ? fail("cannot load bundle") : console.log("1.6.7");
  if (cmd === "query") console.log('[{"node":{"name":"crewSmokeProbe"}}]');
} else if (name === "shell") {
  const home = join(root, "home");
  make(win ? join(root, "local", "codegraph", "current", "bin") : join(home, ".local", "bin"), "codegraph");
}
`;

function make(box, tool, dir = box.bin, as = tool) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, win ? `${as}.cmd` : as);
  const script = join(box.root, "fake.mjs");
  writeFileSync(file, win ? `@"${process.execPath}" "${script}" ${tool} %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" ${tool} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

const SCRIPT = Buffer.from("fake installer");
const HASH = createHash("sha256").update(SCRIPT).digest("hex");

// tools: what is on PATH. Besides these only fake git and the platform shell exist.
function sandbox(tools = [], modes = "") {
  const root = tempDir("crew-setup-test-");
  temps.push(root);
  const box = { root, home: join(root, "home"), bin: join(root, "bin") };
  for (const dir of [box.home, box.bin]) mkdirSync(dir);
  // A caveman that was set up before, unless the test says otherwise.
  if (tools.includes("caveman") && !modes.includes("unset")) {
    mkdirSync(join(box.home, ".caveman"));
    writeFileSync(join(box.home, ".caveman", "cloud.json"), "{}");
  }
  writeFileSync(join(root, "fake.mjs"), FAKE);
  for (const tool of ["git", ...tools]) make(box, tool);
  if (!modes.includes("nopy3")) make(box, "python3");
  const powershell = make(box, "shell", box.bin, win ? "powershell" : "sh");
  box.env = crewEnv(join(root, "log"), {
    HOME: box.home,
    USERPROFILE: box.home,
    LOCALAPPDATA: join(root, "local"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    PSModulePath: "from-pwsh",
    FAKE_ROOT: root,
    FAKE: modes,
  });
  for (const key of Object.keys(box.env)) if (key.toUpperCase() === "PATH") delete box.env[key];
  box.env.PATH = box.bin;
  box.calls = () =>
    existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8").trim().split("\n").map(JSON.parse) : [];
  box.lines = () => box.calls().map((c) => [c.name, ...c.args].join(" "));
  box.setup = async (opts = {}) => {
    let text = "";
    const downloads = [];
    const code = await runSetup({
      env: box.env,
      powershell,
      log: (line) => (text += `${line}\n`),
      write: (chunk) => (text += chunk),
      download: async (url) => (downloads.push(url), SCRIPT),
      hashes: { "install.sh": HASH, "install.ps1": HASH },
      nodeVersion: "22.13.0",
      ...opts,
    });
    return { code, text, downloads };
  };
  return box;
}

const ALL = ["pnpm", "caveman", "caveman-blocks", "codegraph"];
const row = (text, tool) => text.split("\n").filter((l) => l.startsWith(`${tool} `)).at(-1) ?? "";
const installs = (box) => box.lines().filter((l) => /^pnpm add|^caveman setup(?!.*--dry-run)|^shell|^codegraph install/.test(l));

function assertSafe(box) {
  const temp = realpathSync(tmpdir()).toLowerCase();
  for (const c of box.calls()) {
    if (c.name === "caveman" && c.args[0] === "setup") assert.ok(!c.args.includes("--only"), "caveman setup --only");
    if (c.args[0] === "init") {
      assert.ok(realpathSync(join(c.cwd, "..")).toLowerCase() === temp, `init outside a temp folder: ${c.cwd}`);
      assert.ok(!existsSync(c.cwd), "temp repo not deleted");
    }
  }
}

describe("crew setup: states", () => {
  test("all healthy: nothing installed", async () => {
    const box = sandbox(ALL);
    const r = await box.setup({ yes: true });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "caveman"), /ok +5\.1\.0/);
    assert.match(row(r.text, "caveman-blocks"), /ok +0\.1\.0/);
    assert.match(row(r.text, "codegraph"), /ok +1\.6\.7/);
    assert.match(r.text, /Nothing to install/);
    assert.match(r.text, /Next: run `crew init` inside a repo/);
    assert.doesNotMatch((await box.setup({ check: true })).text, /crew init/);
    assert.deepEqual(installs(box), []);
    assert.deepEqual(r.downloads, []);
    assertSafe(box);
  });

  test("another version is shown, not changed", async () => {
    const box = sandbox(ALL, "oldcaveman");
    const r = await box.setup({ yes: true });
    assert.match(row(r.text, "caveman"), /ok +5\.0\.0 +pinned is 5\.1\.0, not changed/);
    assert.deepEqual(installs(box), []);
  });

  test("blocks without Python is limited", async () => {
    const r = await sandbox(ALL, "nopython").setup({ check: true });
    assert.equal(r.code, 0);
    assert.match(row(r.text, "caveman-blocks"), /limited .*needs Python 3\.10\+/);
  });

  test("the caveman-blocks smoke test never sees a venv and never installs a Python", async () => {
    const box = sandbox(ALL);
    box.env.VIRTUAL_ENV = join(box.root, "repo", ".venv");
    await box.setup({ check: true });
    const smoke = box.calls().filter((c) => c.name === "caveman-blocks" && c.args[0] !== "--version");
    assert.equal(smoke.length, 2);
    for (const c of smoke) assert.deepEqual([c.venv, c.auto], [undefined, "false"]);
  });

  test("broken tools are reported with their error and never reinstalled", async () => {
    const box = sandbox(ALL, "sick,badblocks,badcodegraph");
    const r = await box.setup({ yes: true });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "caveman"), /broken .*proxy is not running.*Fix: caveman doctor/);
    assert.match(row(r.text, "caveman-blocks"), /broken .*registry unreachable/);
    assert.match(row(r.text, "codegraph"), /broken .*cannot load bundle/);
    assert.deepEqual(installs(box), []);
  });

  test("retrieve that changes bytes is broken", async () => {
    const r = await sandbox(ALL, "lossy").setup({ check: true });
    assert.match(row(r.text, "caveman"), /broken .*original bytes/);
  });

  test("a hanging check times out", async () => {
    const r = await sandbox(ALL, "hang").setup({ check: true, only: ["caveman"], timeouts: { check: 4000 } });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "caveman"), /broken .*timed out after 4 s/);
  });

  test("Node too old: caveman skipped", async () => {
    const box = sandbox(["pnpm"]);
    const r = await box.setup({ yes: true, only: ["caveman"], nodeVersion: "22.12.0" });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "caveman"), /skipped .*needs Node 22\.13\+/);
    assert.deepEqual(installs(box), []);
  });

  test("off PATH is limited", async () => {
    const box = sandbox(["pnpm"]);
    make(box, "caveman", join(box.root, "pnpm-bin"));
    const r = await box.setup({ check: true, only: ["caveman"] });
    assert.equal(r.code, 0);
    assert.match(row(r.text, "caveman"), /limited .*not on PATH/);
  });
});

describe("crew setup: consent", () => {
  for (const [label, opts, code, message] of [
    ["--check", { check: true }, 1, /missing/],
    ["--dry-run", { dryRun: true, yes: true }, 0, /Dry run: nothing changed/],
    ["no terminal and no --yes", {}, 1, /Run again with --yes/],
    ["answer no", { isTTY: true, confirm: async () => false }, 1, /Nothing changed/],
  ]) {
    test(`${label}: nothing changes`, async () => {
      const box = sandbox(["pnpm"]);
      const r = await box.setup(opts);
      assert.equal(r.code, code, r.text);
      assert.match(r.text, message);
      assert.doesNotMatch(r.text, /run `crew init`/);
      assert.deepEqual(installs(box), []);
      assert.deepEqual(r.downloads, []);
    });
  }

  test("the plan names versions, sources, hash and the warning", async () => {
    const r = await sandbox(["pnpm"]).setup({ dryRun: true, hashes: CODEGRAPH_SHA256 });
    assert.match(r.text, /pnpm add -g @caveman-ai\/cli@5\.1\.0/);
    assert.match(r.text, /codegraph\/v1\.6\.7\/install\.(sh|ps1)/);
    assert.match(r.text, /[0-9a-f]{64}/);
    assert.match(r.text, /hooks, MCP servers, permissions/);
  });
});

describe("crew setup: install", () => {
  test("fresh machine with --yes: installs everything and checks again", async () => {
    const box = sandbox(["pnpm"]);
    const r = await box.setup({ yes: true });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(
      installs(box).map((l) => l.replace(/^shell .*/, "shell")),
      ["pnpm add -g @caveman-ai/cli@5.1.0", "caveman setup --yes", "shell", "codegraph install --yes"],
    );
    assert.match(r.text, /Dry run: nothing was written/);
    // Found outside PATH, as on a machine before a new terminal.
    assert.match(row(r.text, "caveman"), /limited .*not on PATH/);
    assert.match(row(r.text, "caveman-blocks"), /ok /);
    assert.match(row(r.text, "codegraph"), /limited .*not on PATH/);
    const shell = box.calls().find((c) => c.name === "shell");
    assert.equal(shell.version, "v1.6.7");
    if (win) assert.equal(shell.ps, undefined);
    assertSafe(box);
  });

  test("hash mismatch: the script is not run, other tools continue", async () => {
    const box = sandbox(["pnpm"]);
    const r = await box.setup({ yes: true, hashes: CODEGRAPH_SHA256 });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "codegraph"), /missing .*refused install\.(sh|ps1)/);
    assert.ok(!box.lines().some((l) => l.startsWith("shell")));
    assert.ok(installs(box).includes("caveman setup --yes"));
  });

  test("download error is reported", async () => {
    const r = await sandbox(["pnpm", "caveman", "caveman-blocks"]).setup({
      yes: true,
      download: async () => {
        throw new Error("offline");
      },
    });
    assert.match(row(r.text, "codegraph"), /missing .*download failed: offline/);
  });

  test("pnpm missing: no fallback", async () => {
    const box = sandbox([]);
    const r = await box.setup({ yes: true, only: ["caveman"] });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "caveman"), /pnpm\.io\/installation/);
  });

  test("pnpm without a global bin folder", async () => {
    const box = sandbox(["pnpm"], "noglobal");
    const r = await box.setup({ yes: true, only: ["caveman"] });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "caveman"), /run `pnpm setup`, open a new terminal/);
    assert.ok(!box.lines().some((l) => l.startsWith("caveman setup")));
  });

  test("blocks missing: --yes alone does not run caveman setup", async () => {
    const box = sandbox(["caveman", "codegraph"]);
    const r = await box.setup({ yes: true });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "caveman-blocks"), /missing .*--only blocks/);
    assert.deepEqual(installs(box), []);
  });

  test("blocks missing: --yes --only blocks runs it", async () => {
    const box = sandbox(["caveman"]);
    const r = await box.setup({ yes: true, only: ["blocks"] });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /turn caveman modules that you turned off back on/);
    assert.deepEqual(installs(box), ["caveman setup --yes"]);
    assertSafe(box);
  });

  test("blocks missing: a terminal asks for it separately", async () => {
    const box = sandbox(["caveman", "codegraph"]);
    const asked = [];
    await box.setup({ isTTY: true, confirm: async (q) => (asked.push(q), false) });
    assert.equal(asked.length, 1);
    assert.match(asked[0], /turn modules back on/);
    assert.deepEqual(installs(box), []);
  });
});

describe("crew setup: never set up", () => {
  test("unconfigured: only caveman setup, then ok", async () => {
    const box = sandbox(["pnpm", "caveman", "codegraph"], "unset,oldcaveman");
    const check = await box.setup({ check: true });
    assert.equal(check.code, 1);
    assert.match(row(check.text, "caveman"), /unconfigured +5\.0\.0 .*pinned is 5\.1\.0/);
    const r = await box.setup({ yes: true });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(installs(box), ["caveman setup --yes"]);
    assert.ok(!box.lines().some((l) => l.includes("--dry-run")), "preview of another version");
    assert.match(row(r.text, "caveman"), /ok +5\.0\.0/);
    assert.match(row(r.text, "caveman-blocks"), /ok /);
    assertSafe(box);
  });

  test("preview before the question only at the pinned version", async () => {
    const box = sandbox(["caveman", "codegraph"], "unset");
    let seen = false;
    await box.setup({ isTTY: true, confirm: async () => ((seen = box.lines().includes("caveman setup --yes --dry-run")), false) });
    assert.ok(seen);
    assert.deepEqual(installs(box), []);
  });

  test("with cloud.json a failing doctor is broken", async () => {
    const box = sandbox(["caveman"], "sick");
    const r = await box.setup({ yes: true, only: ["caveman"] });
    assert.match(row(r.text, "caveman"), /broken /);
    assert.deepEqual(installs(box), []);
  });

  test("blocks still missing: update advice follows how caveman was installed", async () => {
    const other = await sandbox(["pnpm", "caveman", "codegraph"], "unset,oldcaveman,noblocks").setup({ yes: true });
    assert.match(row(other.text, "caveman-blocks"), /missing .*package manager you installed it with/);
    const box = sandbox(["pnpm", "codegraph"], "unset,oldcaveman,noblocks");
    make(box, "caveman", join(box.root, "pnpm-bin"));
    const own = await box.setup({ yes: true });
    assert.match(row(own.text, "caveman-blocks"), /missing .*pnpm add -g @caveman-ai\/cli@5\.1\.0/);
  });
});

describe("crew setup: output and environment", () => {
  test("broken: first failing line and fix in the table, full output below, no ANSI", async () => {
    const box = sandbox(["caveman"], "long");
    const r = await box.setup({ check: true, only: ["caveman"] });
    assert.match(row(r.text, "caveman"), /proxy down fix: caveman proxy start$/);
    assert.match(r.text, /Output of caveman:\n.*config\n.*proxy down/);
    assert.ok(!r.text.includes("\u001b"));
  });

  test("healthy needs the check mark line", async () => {
    const r = await sandbox(["caveman"], "unhealthy").setup({ check: true, only: ["caveman"] });
    assert.match(row(r.text, "caveman"), /limited .*not healthy/);
  });

  test("GIT_* location variables do not reach the smoke tests", async () => {
    const box = sandbox(ALL);
    Object.assign(box.env, { GIT_DIR: "elsewhere", GIT_WORK_TREE: "elsewhere" });
    assert.equal((await box.setup({ check: true })).code, 0);
    assert.deepEqual(box.calls().filter((c) => c.git), []);
  });

  test("no .git in the temp folder: no init there", async () => {
    const box = sandbox(ALL, "nogitdir");
    const r = await box.setup({ check: true });
    assert.match(row(r.text, "codegraph"), /limited .*git is needed/);
    assert.match(row(r.text, "caveman-blocks"), /limited .*git is needed/);
    assert.ok(!box.lines().some((l) => / init/.test(l) && !l.startsWith("git")));
  });

  test("CodeGraph installer overrides are honoured", async () => {
    const box = sandbox([]);
    const dir = join(box.root, "elsewhere");
    const bin = win ? join(dir, "current", "bin") : dir;
    make(box, "codegraph", bin);
    box.env[win ? "CODEGRAPH_INSTALL_DIR" : "CODEGRAPH_BIN_DIR"] = dir;
    const r = await box.setup({ check: true, only: ["codegraph"], persistedPath: async () => "" });
    assert.match(row(r.text, "codegraph"), /limited .*not on PATH: add/);
    if (win) {
      const later = await box.setup({ check: true, only: ["codegraph"], persistedPath: async () => `C:\\x;${bin}\\` });
      assert.match(row(later.text, "codegraph"), /limited .*open a new terminal/);
      assert.doesNotMatch(row(later.text, "codegraph"), /add /);
    }
  });

  test("a % in a .cmd path is refused", async () => {
    const { binPlan } = await import(repoUrl("scripts/lib/claude-plugin.mjs"));
    assert.throws(() => binPlan("C:\\a%b\\tool.cmd", [], {}, "win32"), /"%" in a path/);
    assert.equal(binPlan("/a%b/tool", [], {}, "linux").cmd, "/a%b/tool");
  });
});

describe("crew setup: process groups", { skip: win && "POSIX only" }, () => {
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      // A dead process that nobody has reaped yet still answers.
      return !/\) Z /.test(existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8") : "");
    } catch {
      return false;
    }
  };
  const until = async (done) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 100));
    return done();
  };
  const grandchild = (box) => Number(readFileSync(join(box.root, "grandchild"), "utf8"));

  test("a timeout kills the grandchildren too", async () => {
    const box = sandbox(["caveman"], "tree");
    await box.setup({ check: true, only: ["caveman"], timeouts: { check: 4000 } });
    assert.ok(await until(() => !alive(grandchild(box))));
  });

  test("Ctrl+C reaches the children", async () => {
    const box = sandbox(["caveman"], "tree");
    const setup = spawn(process.execPath, [join(REPO, "scripts", "crew.mjs"), "setup", "--check", "--only", "caveman"], {
      env: box.env,
      stdio: "ignore",
    });
    const gone = new Promise((r) => setup.on("exit", (code, signal) => r(signal)));
    assert.ok(await until(() => existsSync(join(box.root, "grandchild"))));
    setup.kill("SIGINT");
    assert.equal(await gone, "SIGINT");
    assert.ok(await until(() => !alive(grandchild(box))));
  });
});

describe("crew setup: command line", () => {
  const cli = (box, script, args) =>
    spawnSync(process.execPath, [join(REPO, "scripts", script), ...args], { env: box.env, encoding: "utf8", timeout: 60000 });

  test("--check, --help and bad flags", () => {
    const box = sandbox(ALL);
    const check = cli(box, "crew.mjs", ["setup", "--check"]);
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /codegraph +ok/);
    assert.equal(cli(box, "crew.mjs", ["setup", "--help"]).status, 0);
    for (const args of [["--nope"], ["--only"], ["--only", "vim"]]) {
      assert.equal(cli(box, "crew.mjs", ["setup", ...args]).status, 2, args.join(" "));
    }
    assert.deepEqual(installs(box), []);
  });

  test("install.mjs: hint without --setup, setup with it, failure gives exit 1", () => {
    const box = sandbox(["codex", ...ALL]);
    const plain = cli(box, "install.mjs", ["--only", "codex"]);
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /crew(\.cmd)?"? setup/);
    assert.ok(!box.lines().includes("caveman --version"));

    const ok = cli(box, "install.mjs", ["--only", "codex", "--setup"]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /Nothing to install/);

    box.env.FAKE = "sick";
    const bad = cli(box, "install.mjs", ["--only", "codex", "--setup"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /codex: ok/);
    assert.match(bad.stdout, /crew setup: FAILED/);
  });
});

// The installer of this host: the Python Install Manager on Windows, Homebrew as on a Mac elsewhere.
const INSTALLER = win ? "pymanager" : "brew";
const INSTALL = win ? "pymanager install --yes 3" : "brew install python";
const PLATFORM = win ? "win32" : "darwin";

// A sandbox whose python3 is `python` ("py-old", "py-broken" or null for none).
function pySandbox(python, { modes = "", tools = ALL, installer = true } = {}) {
  const box = sandbox(tools, ["nopy3", modes].filter(Boolean).join(","));
  if (python) make(box, python, box.bin, "python3");
  if (installer) make(box, INSTALLER);
  const run = box.setup;
  delete box.env.AGENTS_CREW_NO_PATH;
  box.env.LOCALAPPDATA = join(box.home, "AppData", "Local");
  box.good = join(box.env.LOCALAPPDATA, "Python", "bin");
  box.setup = (opts) => run({ platform: PLATFORM, machinePath: async () => "", persistedPath: async () => "", addUserPath: () => assert.fail("PATH change"), ...opts });
  box.installed = () => box.lines().filter((l) => /^(winget|pymanager|brew) /.test(l));
  return box;
}

describe("crew setup: Python for caveman-blocks", () => {
  test("too old: plan, own question, install, check again", async () => {
    const box = pySandbox("py-old");
    const asked = [];
    const r = await box.setup({ isTTY: true, confirm: async (q) => (asked.push(q), true) });
    assert.equal(r.code, 0, r.text);
    assert.equal(asked.length, 1);
    assert.ok(asked[0].startsWith("Install Python 3.10+ for caveman-blocks?"), asked[0]);
    assert.equal(/goes first on your user Path: other programs then get that python and python3/.test(asked[0]), win);
    assert.ok(r.text.includes(INSTALL), r.text);
    assert.deepEqual(box.installed(), [INSTALL]);
    assert.match(row(r.text, "Python"), /ok +3\.14\.0/);
    assert.match(row(r.text, "caveman-blocks"), /ok /);
  });

  test("declined, --check, --dry-run and no terminal change nothing", async () => {
    for (const opts of [{ isTTY: true, confirm: async () => false }, { check: true }, { dryRun: true, yes: true }, {}]) {
      const box = pySandbox("py-old");
      const r = await box.setup(opts);
      assert.deepEqual(box.installed(), [], r.text);
      assert.match(row(r.text, "Python"), /too old/);
    }
  });

  test("failed install and a re-check that still fails are failures", async () => {
    for (const [modes, note] of [["instfail", /failed: no network/], ["noinstall", /older than 3\.10/]]) {
      const box = pySandbox("py-old", { modes });
      const r = await box.setup({ yes: true });
      assert.equal(r.code, 1, r.text);
      assert.match(row(r.text, "Python"), note);
      assert.deepEqual(box.installed(), [INSTALL]);
    }
  });

  test("left out without caveman-blocks, kept with --only python", async () => {
    const box = pySandbox("py-old", { tools: ["codegraph"] });
    const r = await box.setup({ check: true });
    assert.equal(row(r.text, "Python"), "");
    const named = await box.setup({ yes: true, only: ["python"] });
    assert.equal(named.code, 0, named.text);
    assert.deepEqual(box.installed(), [INSTALL]);
  });

  test("planned when caveman-blocks is installed in the same run", async () => {
    const box = pySandbox("py-old", { tools: ["pnpm", "codegraph"] });
    const r = await box.setup({ dryRun: true });
    assert.ok(r.text.includes(INSTALL), r.text);
  });

  test("no installer: needs action, nothing runs", async () => {
    const box = pySandbox(null, { installer: false });
    const r = await box.setup({ yes: true, only: ["python"] });
    assert.equal(r.code, 1, r.text);
    assert.match(row(r.text, "Python"), /needs action .*python\.org/);
    assert.deepEqual(box.installed(), []);
  });

  test("missing without pymanager: winget first, then pymanager", { skip: !win && "needs Windows" }, async () => {
    const box = pySandbox(null, { installer: false });
    make(box, "winget");
    const r = await box.setup({ yes: true, only: ["python"] });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(box.installed(), [
      "winget install --id Python.PythonInstallManager -e --source winget --accept-package-agreements --accept-source-agreements --disable-interactivity",
      "pymanager install --yes 3",
    ]);
  });

  test("shadowed: only the PATH change, after its question", { skip: !win && "needs Windows" }, async () => {
    const box = pySandbox("py-broken");
    const good = box.good;
    make(box, "python3", good);
    const moved = [];
    const addUserPath = (dir, opts) => (moved.push([dir, opts.front]), { status: "added" });
    const dry = await box.setup({ dryRun: true, addUserPath });
    assert.match(row(dry.text, "Python"), /shadowed .*does not run/);
    assert.deepEqual(moved, []);
    const r = await box.setup({ yes: true, addUserPath });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(moved, [[good, true]]);
    assert.deepEqual(box.installed(), []);
    assert.match(row(r.text, "Python"), /ok +3\.14\.0 +open a new terminal and restart your agents/);
  });

  test("old terminal, already fixed: exit 0, nothing planned", { skip: !win && "needs Windows" }, async () => {
    const box = pySandbox("py-broken");
    make(box, "python3", box.good);
    const r = await box.setup({ yes: true, persistedPath: async () => `${box.good};${box.bin}` });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "Python"), /ok +3\.14\.0 +already fixed in your user Path: open a new terminal/);
    assert.deepEqual(box.installed(), []);
  });

  test("old terminal: caveman-blocks says to open a new one", { skip: !win && "needs Windows" }, async () => {
    const box = pySandbox("py-broken", { modes: "nopython" });
    make(box, "python3", box.good);
    const r = await box.setup({ yes: true, persistedPath: async () => `${box.good};${box.bin}` });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "caveman-blocks"), /limited .*already fixed in your user Path: open a new terminal/);
    assert.doesNotMatch(row(r.text, "caveman-blocks"), /needs Python/);
  });

  test("good install, PATH left alone on request: needs action, not failed", { skip: !win && "needs Windows" }, async () => {
    const box = pySandbox("py-old", { modes: "managed" });
    box.env.AGENTS_CREW_NO_PATH = "1";
    const r = await box.setup({ yes: true });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /if python3 then still is not found first: AGENTS_CREW_NO_PATH is set: put .* first in your user Path yourself/);
    assert.match(row(r.text, "Python"), /needs action .*AGENTS_CREW_NO_PATH is set: put /);
    assert.deepEqual(box.installed(), [INSTALL]);
  });
});

// The rules of python.mjs on any host: the "programs" are files that hold what `--version` says.
// `machine` and `user` are the stored Paths, with {bin} and {good} filled in.
function pyContext(platform, { python3 = null, python = null, managed = null, brewPython = null, apps = [], env = {}, machine = "", user = "" } = {}) {
  let root = tempDir("crew-python-test-");
  temps.push(root);
  // A POSIX PATH list on Windows: no drive letter, the path is then on the current drive.
  if (platform !== "win32") root = root.replace(/^[A-Za-z]:/, "");
  const bin = join(root, "bin");
  const brew = join(root, "brew");
  const local = join(root, "AppData", "Local");
  const good = join(local, "Python", "bin");
  const ext = platform === "win32" ? ".exe" : "";
  const put = (dir, name, text) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name + ext), text);
  };
  mkdirSync(bin);
  if (python3) put(bin, "python3", python3);
  if (python) put(bin, "python", python);
  if (managed) put(good, "python3", managed);
  if (brewPython) {
    put(brew, "python3", brewPython);
    put(brew, "brew", "");
  }
  for (const name of apps) put(bin, name, "");
  const moved = [];
  const ran = [];
  const envs = [];
  const stored = (value) => value?.replace("{bin}", bin).replace("{good}", good) ?? value;
  const ctx = {
    platform, win: platform === "win32", home: root, cwd: REPO, guard: null, timeouts: { install: 1 }, log: () => {},
    env: { PATH: brewPython ? `${bin}:${brew}` : bin, PATHEXT: ".EXE", LOCALAPPDATA: local, ...env },
    machinePath: async () => stored(machine),
    persistedPath: async () => stored(user),
    addUserPath: (dir, opts) => (moved.push([dir, opts.front]), { status: "added" }),
  };
  const run = async (_, file, args, opts) => {
    envs.push({ args: args.join(" "), env: opts.env });
    let text = readFileSync(file, "utf8");
    if (args[0] !== "--version") {
      ran.push(args.join(" "));
      text = "";
    }
    return { code: text === "broken" ? 1 : 0, text, stdout: Buffer.from(text) };
  };
  return { ctx, run, bin, brew, good, put, moved, ran, envs };
}

describe("python.mjs", () => {
  const plan = async (box) => planPython(box.ctx, box.run, await checkPython(box.ctx, box.run));

  // pyContext drops the drive letter, and the temp folder can be on another drive than the repo (GitHub runners).
  const cwd = process.cwd();
  before(() => process.chdir(tmpdir()));
  after(() => process.chdir(cwd));

  test("shadowed: PATH only, then the managed python3 is first", { skip: !win && "needs Windows" }, async () => {
    for (const first of ["broken", "Python 3.9.0"]) {
      const box = pyContext("win32", { python3: first, managed: "Python 3.14.3" });
      assert.equal((await checkPython(box.ctx, box.run)).state, "shadowed");
      const p = await plan(box);
      assert.deepEqual([p.steps, p.dir], [[], box.good]);
      assert.equal((await fixPython(box.ctx, box.run, p)).why, null);
      assert.deepEqual(box.moved, [[box.good, true]]);
      assert.equal((await checkPython(box.ctx, box.run)).state, "ok");
    }
  });

  test("missing and too old: steps with and without pymanager, or no winget", async () => {
    const steps = async (apps, python3) => (await plan(pyContext("win32", { apps, python3 }))).steps.map((s) => s.tool);
    assert.deepEqual(await steps(["winget"]), ["winget", "pymanager"]);
    assert.deepEqual(await steps(["pymanager"]), ["pymanager"]);
    assert.deepEqual(await steps(["pymanager"], "Python 3.9.0"), ["pymanager"]);
    assert.match((await plan(pyContext("win32"))).needs, /winget not found/);
  });

  test("probes and installers never see a venv, and probes never install a runtime", async () => {
    const box = pyContext("win32", { python3: "Python 3.9.0", apps: ["pymanager"], env: { Virtual_Env: "C:\\repo\\.venv", VIRTUAL_ENV: "x" } });
    await fixPython(box.ctx, box.run, await plan(box));
    // Tag 3 is the latest 3.x release: an older 3.x that is installed does not satisfy it.
    assert.deepEqual(box.ran, ["install --yes 3"]);
    assert.ok(box.envs.length >= 3);
    for (const { args, env } of box.envs) {
      assert.ok(!Object.keys(env).some((k) => k.toUpperCase() === "VIRTUAL_ENV"), args);
      assert.equal(env.PYTHON_MANAGER_AUTOMATIC_INSTALL, args === "--version" ? "false" : undefined, args);
    }
    assert.equal(box.ctx.env.VIRTUAL_ENV, "x");
  });

  test("a python.exe in the machine Path is no block, a python3.exe there is", { skip: !win && "needs Windows" }, async () => {
    const none = pyContext("win32", { python: "Python 3.9.1", apps: ["pymanager"], machine: "{bin}" });
    assert.deepEqual((await plan(none)).steps.map((s) => s.tool), ["pymanager"]);
    const have = pyContext("win32", { python: "Python 3.9.1", managed: "Python 3.14.3", machine: "{bin}" });
    const p = await plan(have);
    assert.deepEqual([p.needs, p.dir], ["", have.good]);
    const real = pyContext("win32", { python3: "Python 3.9.1", apps: ["pymanager"], machine: "{bin}" });
    assert.match((await plan(real)).needs, /machine Path/);
  });

  test("the folder put first: local drive, the usual LOCALAPPDATA, not in the current folder", () => {
    const home = "C:\\Users\\me";
    const local = `${home}\\AppData\\Local`;
    const dir = `${local}\\Python\\bin`;
    const why = (more) => unsafeFolder(dir, { local, home, cwd: "C:\\code\\repo", ...more });
    assert.equal(why(), "");
    assert.equal(why({ local: "c:/users/ME/appdata/local/" }), "");
    for (const cwd of [home, "C:\\Users", "C:\\"]) assert.equal(why({ cwd }), "");
    assert.match(why({ cwd: local }), /inside the current folder/);
    assert.match(why({ local: "C:\\other" }), /LOCALAPPDATA is not/);
    for (const bad of ["\\x\\Python\\bin", "\\\\server\\share\\bin", "Python\\bin"]) {
      assert.match(unsafeFolder(bad, { local, home }), /not a folder on a local drive/);
    }
  });

  test("an unusual LOCALAPPDATA: needs action, never moved", { skip: !win && "needs Windows" }, async () => {
    const box = pyContext("win32", { python3: "broken", managed: "Python 3.14.3" });
    box.ctx.home = join(box.ctx.home, "someone");
    assert.match((await plan(box)).needs, /LOCALAPPDATA is not .* put .* first in your user Path yourself/);
  });

  test("the questions name the user Path and the winget agreements", { skip: !win && "needs Windows" }, async () => {
    const move = await plan(pyContext("win32", { python3: "broken", managed: "Python 3.14.3" }));
    assert.match(move.question, /front of your user Path.*Other programs then get that python and python3/);
    const winget = await plan(pyContext("win32", { apps: ["winget"] }));
    assert.match(winget.question, /goes first on your user Path.*winget agreements/);
    assert.doesNotMatch((await plan(pyContext("win32", { apps: ["pymanager"] }))).question, /winget/);
  });

  test("an old terminal is not fixed again; an unreadable Path changes nothing", { skip: !win && "needs Windows" }, async () => {
    const check = (user, machine = "") => {
      const box = pyContext("win32", { python3: "broken", managed: "Python 3.14.3", user, machine });
      return checkPython(box.ctx, box.run);
    };
    const done = await check("{good};{bin}");
    assert.equal(done.state, "ok");
    assert.match(done.note, /already fixed .*new terminal/);
    for (const [user, machine] of [["{bin};{good}"], [""], [null], ["{good}", "{bin}"], ["{good};{bin}", null]]) {
      assert.equal((await check(user, machine)).state, "shadowed", `${user} | ${machine}`);
    }
  });

  test("AGENTS_CREW_NO_PATH: the plan says to do it, and a good install is needs action", async () => {
    const box = pyContext("win32", { apps: ["pymanager"], env: { AGENTS_CREW_NO_PATH: "1" } });
    const p = await plan(box);
    assert.match(p.lines.at(-1), /AGENTS_CREW_NO_PATH is set: put .* first in your user Path yourself/);
    assert.doesNotMatch(`${p.lines.at(-1)} ${p.question}`, /move|goes first/);
    const run = async (...args) => {
      const res = await box.run(...args);
      if (args[2][0] === "install") box.put(box.good, "python3", "Python 3.14.3");
      return res;
    };
    const done = await fixPython(box.ctx, run, p);
    assert.equal(done.why, null);
    assert.match(done.needs, /put .* first in your user Path yourself/);
    assert.deepEqual(box.moved, []);
  });

  test("Mac: after brew install, a python3 that is still first is needs action at once", async () => {
    const box = pyContext("darwin", { python3: "Python 3.9.0", brewPython: "Python 3.9.0" });
    const p = await plan(box);
    assert.deepEqual(p.lines, ["brew install python"]);
    const run = async (...args) => {
      const res = await box.run(...args);
      if (args[2][0] === "install") box.put(box.brew, "python3", "Python 3.13.1");
      return res;
    };
    const done = await fixPython(box.ctx, run, p);
    assert.deepEqual([done.why, done.needs], [null, `put ${box.brew} first on PATH: its python3 is 3.13.1`]);
  });

  test("Mac: a good brew python3 that is not first is not installed again", async () => {
    const box = pyContext("darwin", { python3: "Python 3.9.0", brewPython: "Python 3.13.1" });
    const p = await plan(box);
    assert.deepEqual(p.steps, []);
    assert.equal(p.needs, `put ${box.brew} first on PATH: its python3 is 3.13.1`);
  });

  test("never sudo, and nothing installed where crew cannot", async () => {
    for (const platform of ["linux", "darwin"]) {
      const p = await plan(pyContext(platform));
      assert.deepEqual(p.steps, []);
      assert.match(p.needs, /install Python 3\.10\+/);
    }
  });

  test("Mac with Homebrew: brew install python", async () => {
    const p = await plan(pyContext("darwin", { apps: ["brew"] }));
    assert.deepEqual(p.lines, ["brew install python"]);
  });

  test("machine Path or AGENTS_CREW_NO_PATH: the user has to do it", async () => {
    const machine = pyContext("win32", { python3: "broken", managed: "Python 3.14.3", machine: "C:\\x;{bin}" });
    assert.match((await plan(machine)).needs, /machine Path/);
    const off = pyContext("win32", { python3: "broken", managed: "Python 3.14.3", env: { AGENTS_CREW_NO_PATH: "1" } });
    assert.match((await plan(off)).needs, /AGENTS_CREW_NO_PATH/);
  });

  test("a PATH that cannot be written is a failure", { skip: !win && "needs Windows" }, async () => {
    const box = pyContext("win32", { python3: "broken", managed: "Python 3.14.3" });
    box.ctx.addUserPath = () => ({ status: "failed", reason: "denied" });
    assert.match((await fixPython(box.ctx, box.run, await plan(box))).why, /user Path not changed: denied/);
  });
});
