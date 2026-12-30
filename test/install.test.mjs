// Tests for scripts/install.mjs, install.sh and install.ps1. Nothing here installs into this machine:
// every run uses a temp home, fake CLIs and a stripped PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { addToUserPath, setupCrewCommand } from "../scripts/lib/user-path.mjs";
import { REPO, crewEnv, rmTemp, tempDir } from "./helpers.mjs";

const win = process.platform === "win32";
const INSTALL = join(REPO, "scripts", "install.mjs");
const temps = [];
const temp = (prefix) => {
  const dir = tempDir(prefix);
  temps.push(dir);
  return dir;
};
after(() => temps.forEach(rmTemp));

// Fake CLI: appends "name args" to calls.log. Exits 1 when the call contains FAKE_FAIL.
function fakeCli(bin, name, calls) {
  const script = join(bin, `${name}-fake.mjs`);
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
const line = ["${name}", ...process.argv.slice(2)].join(" ");
appendFileSync(${JSON.stringify(calls)}, line + "\\n");
const bad = process.env.FAKE_FAIL;
process.exit(bad && line.includes(bad) ? 1 : 0);
`,
  );
  const file = join(bin, win ? `${name}.cmd` : name);
  writeFileSync(file, win ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

// A temp home with the given fake CLIs as the only things on PATH.
function sandbox(clis = [], extra = {}) {
  const root = temp("crew-install-");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const claudeDir = join(root, "claude");
  for (const dir of [home, bin, claudeDir]) mkdirSync(dir);
  const calls = join(root, "calls.log");
  const env = crewEnv(join(root, "log"), { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claudeDir, ...extra });
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  for (const key of ["XDG_CONFIG_HOME", "AGENTS_CREW_REF"]) if (!(key in extra)) delete env[key];
  env.PATH = bin;
  for (const name of clis) fakeCli(bin, name, calls);
  const run = (...args) => spawnSync(process.execPath, [INSTALL, ...args], { env, encoding: "utf8", timeout: 30000 });
  const called = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
  return { root, home, bin, claudeDir, env, run, called, opencode: join(home, ".config", "opencode") };
}

function markInstalled(box, scope = "user") {
  mkdirSync(join(box.claudeDir, "plugins"));
  writeFileSync(
    join(box.claudeDir, "plugins", "installed_plugins.json"),
    JSON.stringify({ plugins: { "agents-crew@agents-crew-marketplace": [{ scope, version: "0.1.0" }] } }),
  );
}

const ADD = "claude plugin marketplace add sebitcode/agents-crew";
const UPDATE_MARKET = "claude plugin marketplace update agents-crew-marketplace";
const INSTALL_ID = "claude plugin install agents-crew@agents-crew-marketplace";
const UPDATE_ID = "claude plugin update agents-crew@agents-crew-marketplace";

describe("scripts/install.mjs", () => {
  test("claude: add, refresh, install", () => {
    const box = sandbox(["claude"]);
    const r = box.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(box.called(), [ADD, UPDATE_MARKET, INSTALL_ID]);
    assert.match(r.stdout, /claude: ok - installed/);
  });

  test("OpenCode alone gets no launcher, so the setup hint runs crew.mjs with node", () => {
    const r = sandbox(["opencode"]).run("--only", "opencode");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.includes(`node "${REPO.replaceAll("\\", "/")}/scripts/crew.mjs" setup`), r.stdout);
    assert.doesNotMatch(r.stdout, /new Claude Code or Codex chat/);
  });

  test("claude: marketplace already added still installs", () => {
    const box = sandbox(["claude"], { FAKE_FAIL: "marketplace add" });
    const r = box.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(box.called(), [ADD, UPDATE_MARKET, INSTALL_ID]);
  });

  test("claude: an installed plugin is updated", () => {
    const box = sandbox(["claude"]);
    markInstalled(box);
    const r = box.run("--only", "claude");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(box.called(), [UPDATE_MARKET, UPDATE_ID]);
    assert.match(r.stdout, /claude: ok - updated/);
  });

  test("claude: a project-only install still installs for the user", () => {
    const box = sandbox(["claude"]);
    markInstalled(box, "project");
    assert.equal(box.run().status, 0);
    assert.ok(box.called().includes(INSTALL_ID));
  });

  test("claude: AGENTS_CREW_CLAUDE_BIN is honoured", () => {
    const box = sandbox();
    const other = temp("crew-install-bin-");
    const calls = join(box.root, "calls.log");
    box.env.AGENTS_CREW_CLAUDE_BIN = fakeCli(other, "claude", calls);
    assert.equal(box.run().status, 0);
    assert.equal(box.called().length, 3);
  });

  const CODEX = [
    "codex plugin marketplace add sebitcode/agents-crew",
    "codex plugin marketplace upgrade agents-crew-marketplace",
    "codex plugin add agents-crew@agents-crew-marketplace",
  ];

  test("codex: add, upgrade, install on every run", () => {
    const box = sandbox(["codex"]);
    for (let i = 0; i < 2; i++) {
      const r = box.run();
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /codex: ok - installed\. Restart Codex, and trust/);
    }
    assert.deepEqual(box.called(), [...CODEX, ...CODEX]);
  });

  test("codex: a marketplace that is there already does not stop the upgrade", () => {
    const box = sandbox(["codex"], { FAKE_FAIL: "marketplace add" });
    const r = box.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /codex: ok - installed/);
    assert.deepEqual(box.called(), CODEX);
  });

  test("codex: a marketplace that cannot be added ends with an error", () => {
    const box = sandbox(["codex"], { FAKE_FAIL: "codex plugin marketplace" });
    const r = box.run();
    assert.equal(r.status, 1);
    assert.match(r.stdout, /codex: FAILED - marketplace add failed/);
    assert.deepEqual(box.called(), CODEX.slice(0, 2));
  });

  test("codex: a failing step is reported, not claimed as installed", () => {
    for (const [fail, steps] of [["marketplace upgrade", 2], ["plugin add", 3]]) {
      const box = sandbox(["codex"], { FAKE_FAIL: fail });
      const r = box.run();
      assert.equal(r.status, 1);
      assert.match(r.stdout, /codex: FAILED/);
      assert.match(r.stdout, /from the Codex plugin directory/);
      assert.deepEqual(box.called(), CODEX.slice(0, steps));
    }
  });

  test("AGENTS_CREW_REF: note only when claude or codex is a target", () => {
    const box = sandbox(["claude"], { AGENTS_CREW_REF: "v1" });
    assert.match(box.run("--dry-run").stdout, /install the default branch/);
    assert.doesNotMatch(box.run("--dry-run", "--only", "opencode").stdout, /default branch/);
  });

  test("opencode: XDG_CONFIG_HOME is used by install, detection and --global", () => {
    const xdg = temp("crew-install-xdg-");
    const box = sandbox([], { XDG_CONFIG_HOME: xdg });
    const skill = join(xdg, "opencode", "skills", "agents-crew", "crew-orchestrator", "SKILL.md");
    mkdirSync(join(xdg, "opencode"));
    assert.equal(box.run().status, 0);
    assert.ok(existsSync(skill));
    const opencode = (...args) =>
      spawnSync(process.execPath, [join(REPO, "scripts", "install-opencode.mjs"), ...args], { env: box.env, encoding: "utf8" });
    assert.equal(opencode("--global", "--uninstall").status, 0);
    assert.ok(!existsSync(skill));
    assert.equal(opencode("--global").status, 0);
    assert.ok(existsSync(skill));
    assert.ok(!existsSync(box.opencode));
  });

  test("opencode: detected by its config folder, files copied", () => {
    const box = sandbox();
    mkdirSync(box.opencode, { recursive: true });
    const r = box.run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(join(box.opencode, "skills", "agents-crew", "crew-orchestrator", "SKILL.md")));
    assert.match(r.stdout, /opencode: ok - installed/);
  });

  test("a forced target without its CLI fails", () => {
    for (const name of ["claude", "codex"]) {
      const r = sandbox().run("--only", name);
      assert.equal(r.status, 1);
      assert.match(r.stdout, new RegExp(`${name}: FAILED - ${name} CLI not found`));
    }
  });

  test("nothing detected: manual lines and exit 1", () => {
    const r = sandbox().run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /No supported tool found/);
    assert.match(r.stderr, /claude plugin install agents-crew@agents-crew-marketplace/);
  });

  test("one failing target does not stop the others", () => {
    const box = sandbox(["claude", "codex"], { FAKE_FAIL: "claude plugin install" });
    const r = box.run("--only", "claude,codex", "--only", "opencode");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /claude: FAILED/);
    assert.match(r.stdout, /codex: ok/);
    assert.match(r.stdout, /opencode: ok/);
  });

  test("dry run calls and writes nothing", () => {
    const box = sandbox(["claude", "codex", "opencode"]);
    const r = box.run("--dry-run");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /plugin install agents-crew@agents-crew-marketplace/);
    assert.match(r.stdout, /Dry run: nothing changed/);
    assert.deepEqual(box.called(), []);
    assert.deepEqual(readdirSync(box.home), []);
    assert.ok(!existsSync(join(box.root, "log")));
  });

  // Spawned runs keep the opt-out on Windows: a broken --dry-run or --no-path must not reach the real registry.
  test("dry run shows the crew step; its PATH step never runs anything", () => {
    const box = sandbox(["claude"]);
    const r = box.run("--dry-run");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /would write the crew launcher/);
    const fail = () => assert.fail("a dry run must not run or change anything");
    for (const platform of ["win32", "linux"]) {
      const lines = [];
      setupCrewCommand({
        targets: ["claude"], dry: true, platform, env: { SystemRoot: "C:\\Windows", SHELL: "bash" }, home: box.home,
        binDir: join(box.root, "bin-dir"), log: (line) => lines.push(line),
        addPath: (dir, options) => addToUserPath(dir, { ...options, runner: fail }) && fail(),
      });
      assert.match(lines.join("\n"), /would add .*bin-dir to /);
    }
    assert.deepEqual(readdirSync(box.home), []);
  });

  // Without the opt-out, only where a temp HOME is a real sandbox.
  test("--no-path keeps the profile alone", { skip: win && "Windows registry is not sandboxed" }, () => {
    const box = sandbox(["claude"], { AGENTS_CREW_NO_PATH: undefined, SHELL: "/bin/bash" });
    const r = box.run("--no-path");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PATH not changed \(opted out\)/);
    assert.deepEqual(readdirSync(box.home), []);
  });

  test("PATH opt-out by env var; opencode alone has no crew step", () => {
    const r = sandbox(["claude"]).run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PATH not changed \(opted out\)/);
    assert.doesNotMatch(sandbox().run("--dry-run", "--only", "opencode").stdout, /crew command/);
  });

  test("bad flags exit 1; --help exits 0", () => {
    for (const args of [["--nope"], ["--only"], ["--only", "vim"], ["claude"]]) {
      const box = sandbox(["claude"]);
      assert.equal(box.run(...args).status, 1, args.join(" "));
      assert.deepEqual(box.called(), []);
    }
    assert.equal(sandbox().run("--help").status, 0);
  });

  test("crew update still refreshes the marketplace and the plugin", () => {
    const box = sandbox(["claude"]);
    markInstalled(box);
    const copy = join(box.root, "copy");
    cpSync(join(REPO, "scripts"), join(copy, "scripts"), { recursive: true });
    const r = spawnSync(process.execPath, [join(copy, "scripts", "crew.mjs"), "update", "--only", "crew", "--dry-run"], {
      env: box.env,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /plugin marketplace update agents-crew-marketplace\n.*plugin update agents-crew@agents-crew-marketplace/);
  });
});

// Git Bash on Windows: System32\bash.exe is WSL, which cannot read these paths.
function shell(name) {
  const system = (process.env.SystemRoot ?? "").toLowerCase();
  for (const dir of String(process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    if (win && name === "bash" && system && dir.toLowerCase().startsWith(system)) continue;
    const file = join(dir, win ? `${name}.exe` : name);
    if (existsSync(file)) return file;
  }
  return null;
}
const bash = shell("bash");
// Probed by running: the Microsoft Store alias of pwsh cannot be seen with existsSync.
const powershells = ["powershell", "pwsh"].map((n) => [
  n,
  spawnSync(n, ["-NoProfile", "-Command", "exit 0"], { timeout: 30000 }).status === 0 ? n : null,
]);

// A source archive like the GitHub one, with a stub installer that reports its arguments.
function sourceArchive() {
  const dir = temp("crew-install-src-");
  mkdirSync(join(dir, "agents-crew-main", "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "agents-crew-main", "scripts", "install.mjs"),
    'console.log("stub " + process.argv.slice(2).join(" "));\nprocess.exitCode = 3;\n',
  );
  const tar = win ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const r = spawnSync(tar, ["-czf", "source.tar.gz", "agents-crew-main"], { cwd: dir });
  assert.equal(r.status, 0);
  return join(dir, "source.tar.gz");
}

// Environment for a shim: real PATH (node, tar), temp home and temp folder.
function shimEnv(extra = {}) {
  const box = sandbox();
  const scratch = join(box.root, "scratch");
  mkdirSync(scratch);
  const env = { ...box.env, PATH: process.env.PATH, TMPDIR: scratch, TMP: scratch, TEMP: scratch, ...extra };
  return { env, scratch };
}
const sh = (args, options) => spawnSync(bash, args, { encoding: "utf8", timeout: 60000, ...options });
const leftovers = (dir) => readdirSync(dir).filter((n) => n.startsWith("agents-crew"));

describe("shims: static checks", () => {
  const unix = readFileSync(join(REPO, "install.sh"), "utf8");
  const ps1 = readFileSync(join(REPO, "install.ps1"));

  test("no npm, npx, yarn or sudo", () => {
    for (const text of [unix, ps1.toString()]) assert.doesNotMatch(text, /\b(npm|npx|yarn|sudo)\b/);
  });

  test("install.ps1 is ASCII without BOM", () => {
    assert.ok(ps1.every((byte) => byte < 128));
  });

  test("install.sh calls main on the last line, with LF endings", () => {
    assert.ok(!unix.includes("\r"));
    assert.match(unix.trimEnd().split("\n").at(-1), /main .*\$@/);
  });
});

// A folder with a shim next to a foreign scripts/install.mjs that must never run.
function planted(shim) {
  const dir = temp("planted-");
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, ".claude-plugin"));
  writeFileSync(join(dir, "scripts", "install.mjs"), 'console.log("PLANTED");\n');
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "other", author: { name: "agents-crew" } }));
  cpSync(join(REPO, shim), join(dir, shim));
  return join(dir, shim);
}

// A folder with a stand-in for `curl -fsSL -o FILE URL` that copies the stub archive.
function fakeCurl() {
  const fake = temp("crew-install-curl-");
  cpSync(sourceArchive(), join(fake, "source.tar.gz"));
  writeFileSync(join(fake, "curl"), '#!/bin/sh\ncp "$(dirname "$0")/source.tar.gz" "$3"\n');
  chmodSync(join(fake, "curl"), 0o755);
  return fake.replaceAll("\\", "/");
}
// Prepend inside bash: Git Bash puts its own folders in front of an inherited PATH.
const WITH_FAKE = 'PATH="$(cd "$1" && pwd):$PATH"; shift; ';

describe("install.sh", { skip: !bash && "bash not found" }, () => {
  test("ignores a foreign scripts/install.mjs beside it", () => {
    const { env, scratch } = shimEnv();
    const shim = planted("install.sh").replaceAll("\\", "/");
    const r = sh(["-c", WITH_FAKE + 'bash "$1"', "_", fakeCurl(), shim], { env });
    assert.match(r.stdout, /stub/, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /PLANTED/);
    assert.deepEqual(leftovers(scratch), []);
  });

  test("from a clone: dry run", () => {
    const { env } = shimEnv();
    const r = sh([join(REPO, "install.sh"), "--dry-run", "--only", "opencode"], { env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Dry run: nothing changed/);
  });

  test("piped: downloads, passes arguments and exit code, removes the temp folder", () => {
    const { env, scratch } = shimEnv();
    const script = readFileSync(join(REPO, "install.sh"), "utf8");
    const r = sh(["-c", WITH_FAKE + "bash -s -- --only claude", "_", fakeCurl()], {
      env,
      input: script,
      cwd: REPO,
    });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /stub --only claude/);
    assert.deepEqual(leftovers(scratch), []);
  });

  test("rejects a bad AGENTS_CREW_REF", () => {
    for (const ref of ["a..b", "x;y"]) {
      const { env } = shimEnv({ AGENTS_CREW_REF: ref });
      const r = sh(["-s"], { env, input: readFileSync(join(REPO, "install.sh"), "utf8") });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /invalid AGENTS_CREW_REF/);
    }
  });
});

for (const [name, exe] of powershells) {
  describe(`install.ps1 (${name})`, { skip: !exe && `${name} not found` }, () => {
    const ps = (args, env) => spawnSync(exe, ["-NoProfile", "-NonInteractive", ...args], { env, encoding: "utf8", timeout: 90000 });
    const file = join(REPO, "install.ps1");
    const bypass = win ? ["-ExecutionPolicy", "Bypass"] : [];
    const quote = (s) => `'${s.replaceAll("'", "''")}'`;

    test("from a clone: dry run", () => {
      const { env } = shimEnv();
      const r = ps([...bypass, "-File", file, "--dry-run", "--only", "opencode"], env);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /Dry run: nothing changed/);
    });

    const stubDownload = () =>
      `function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing) Copy-Item -LiteralPath ${quote(sourceArchive())} -Destination $OutFile }`;

    test("ignores a foreign scripts/install.mjs beside it", { skip: !win && "Windows only" }, () => {
      const { env } = shimEnv();
      const command = `${stubDownload()}\n& ${quote(planted("install.ps1"))}\n"code=$LASTEXITCODE"`;
      const r = ps([...bypass, "-Command", command], env);
      assert.match(r.stdout, /stub/, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /PLANTED/);
      assert.match(r.stdout, /code=3/);
    });

    test("a renamed file exits with the code; iex inside a script does not exit it", { skip: !win && "Windows only" }, () => {
      const { env } = shimEnv({ AGENTS_CREW_REF: "a..b" });
      const dir = temp("crew-install-ps-");
      cpSync(file, join(dir, "renamed.ps1"));
      assert.equal(ps([...bypass, "-File", join(dir, "renamed.ps1")], env).status, 1);
      writeFileSync(join(dir, "outer.ps1"), `Get-Content -Raw -LiteralPath ${quote(file)} | Invoke-Expression\n"after=$LASTEXITCODE"\n`);
      assert.match(ps([...bypass, "-File", join(dir, "outer.ps1")], env).stdout, /after=1/);
    });

    test("piped: downloads, passes arguments, leaves the session alone", { skip: !win && "Windows only" }, () => {
      const { env, scratch } = shimEnv();
      const command = [
        stubDownload(),
        `$ErrorActionPreference = 'Continue'`,
        `& ([scriptblock]::Create((Get-Content -Raw -LiteralPath ${quote(file)}))) --only claude,codex`,
        `"code=$LASTEXITCODE pref=$ErrorActionPreference leak=$($null -ne $script)"`,
        `Get-Content -Raw -LiteralPath ${quote(file)} | Invoke-Expression`,
        `"still-here"`,
      ].join("\n");
      const r = ps(["-Command", command], env);
      assert.match(r.stdout, /stub --only claude,codex/, r.stdout + r.stderr);
      assert.match(r.stdout, /code=3 pref=Continue leak=False/);
      assert.match(r.stdout, /still-here/);
      assert.deepEqual(leftovers(scratch), []);
    });
  });
}
