// Tests for scripts/lib/user-path.mjs. Fake runners and temp homes only. The one real registry test uses a
// throwaway HKCU key that it deletes; nothing here touches HKCU\Environment or a real profile.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { addToUserPath, setupCrewCommand, shellProfiles } from "../scripts/lib/user-path.mjs";
import { rmTemp, tempDir } from "./helpers.mjs";

const temps = [];
const temp = () => {
  const dir = tempDir("crew-path-");
  temps.push(dir);
  return dir;
};
after(() => temps.forEach(rmTemp));

const BIN = "C:\\Users\\me\\.agents-crew\\bin";
const ENV = { SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\me" };

// Stands in for powershell.exe: holds one registry value.
function registry(value, kind = "ExpandString", fail = false) {
  const ok = () => ({ status: 0, stdout: "" });
  const reg = { value, kind, writes: 0, calls: [], beforeWrite: ok, refresh: ok, afterWrite: () => ({ status: 0, stdout: "WROTE" }) };
  reg.runner = (cmd, args, options) => {
    reg.calls.push({ cmd, args, options });
    if (fail) return { status: 1, stdout: "", stderr: "Access denied\r\nat line 1" };
    const script = args[3];
    if (script.includes("SetEnvironmentVariable")) return reg.refresh();
    if (!script.includes("SetValue")) {
      return { status: 0, stdout: `PATH ${reg.kind} ${Buffer.from(reg.value).toString("base64")}` };
    }
    reg.beforeWrite();
    if (options.env.AGENTS_CREW_PATH_OLD !== reg.value || options.env.AGENTS_CREW_PATH_OLD_KIND !== reg.kind) {
      return { status: 0, stdout: "CHANGED" };
    }
    reg.writes++;
    reg.value = options.env.AGENTS_CREW_PATH_VALUE;
    reg.kind = options.env.AGENTS_CREW_PATH_KIND;
    return reg.afterWrite();
  };
  return reg;
}
const addWin = (reg, dir = BIN) => addToUserPath(dir, { platform: "win32", env: ENV, runner: reg.runner });

describe("user PATH: Windows", () => {
  test("appends once, keeps %VARS% and the value kind", () => {
    const old = "%USERPROFILE%\\go\\bin;C:\\Tools;";
    const reg = registry(old);
    assert.equal(addWin(reg).status, "added");
    assert.equal(reg.value, old + BIN);
    assert.equal(reg.kind, "ExpandString");
    assert.equal(addWin(reg).status, "already");
    assert.equal(reg.writes, 1);
    const plain = registry("C:\\Tools", "String");
    addWin(plain);
    assert.deepEqual([plain.value, plain.kind], [`C:\\Tools;${BIN}`, "String"]);
  });

  test("a missing value is created as ExpandString", () => {
    const reg = registry("", "None");
    assert.equal(addWin(reg).status, "added");
    assert.deepEqual([reg.value, reg.kind], [BIN, "ExpandString"]);
  });

  test("entries match despite case, slashes, quotes and variables", () => {
    for (const entry of [BIN.toUpperCase() + "\\", "%userprofile%\\.agents-crew\\bin", `"${BIN}"`, BIN.replaceAll("\\", "/")]) {
      const reg = registry(`C:\\x;${entry}`);
      assert.equal(addWin(reg).status, "already", entry);
      assert.equal(reg.writes, 0);
    }
  });

  test("System32 PowerShell, no profile, folder never in the script", () => {
    const reg = registry("");
    addWin(reg);
    for (const { cmd, args } of reg.calls) {
      assert.equal(cmd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
      assert.ok(!args[3].includes(BIN) && !args[3].includes('"') && !/setx/i.test(args[3]));
    }
  });

  test("a failed or unreadable read writes nothing and does not throw", () => {
    const denied = registry("C:\\x", "String", true);
    assert.deepEqual(addWin(denied), { status: "failed", files: [], reason: "PowerShell failed: Access denied" });
    assert.equal(denied.calls.length, 1);
    for (const runner of [() => ({ status: 0, stdout: "junk" }), () => { throw new Error("boom"); }]) {
      assert.equal(addToUserPath(BIN, { platform: "win32", env: ENV, runner }).status, "failed");
    }
    const odd = registry("x", "Binary");
    assert.equal(addWin(odd).status, "failed");
    assert.equal(odd.writes, 0);
    assert.equal(addWin(registry(""), "C:\\a;b").status, "failed");
  });

  test("a Path changed between read and write is not overwritten: one retry, then failed", () => {
    const once = registry("C:\\a");
    once.beforeWrite = () => {
      once.value = "C:\\a;C:\\new";
      once.beforeWrite = () => {};
    };
    assert.equal(addWin(once).status, "added");
    assert.equal(once.value, `C:\\a;C:\\new;${BIN}`);
    const always = registry("C:\\a");
    let n = 0;
    always.beforeWrite = () => (always.value = `C:\\v${++n}`);
    assert.equal(addWin(always).status, "failed");
    assert.deepEqual([n, always.writes], [2, 0]);
  });

  test("a broadcast timeout, or a write error after the value was stored, is still added", () => {
    const timeout = { status: null, error: new Error("spawnSync ETIMEDOUT") };
    const slow = registry("C:\\a");
    slow.refresh = () => timeout;
    assert.equal(addWin(slow).status, "added");
    assert.ok(slow.calls.at(-1).args[3].includes("SetEnvironmentVariable"));
    const late = registry("C:\\a");
    late.afterWrite = () => timeout;
    assert.equal(addWin(late).status, "added");
    const lost = registry("C:\\a");
    lost.beforeWrite = () => {
      throw new Error("boom");
    };
    assert.equal(addWin(lost).status, "failed");
  });

  test("real registry, throwaway key: unexpanded value and kind survive", { skip: process.platform !== "win32" && "Windows only" }, () => {
    const key = `Software\\AgentsCrewTest-${process.pid}-${Date.now()}`;
    const reg = (...args) => spawnSync(join(process.env.SystemRoot, "System32", "reg.exe"), args, { encoding: "utf8" });
    const full = `HKCU\\${key}`;
    try {
      const old = "%USERPROFILE%\\go\\bin;C:\\Tools\\caf\u00e9";
      assert.equal(reg("add", full, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", "placeholder", "/f").status, 0);
      const seed = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        `[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:K, $true).SetValue('Path', $env:V, 'ExpandString')`],
      { env: { ...process.env, K: key, V: old }, encoding: "utf8" });
      assert.equal(seed.status, 0, seed.stderr);
      const first = addToUserPath(BIN, { platform: "win32", key });
      assert.equal(first.status, "added", first.reason);
      assert.equal(addToUserPath(BIN, { platform: "win32", key }).status, "already");
      // The real WRITE script must refuse when the value changes after the real READ.
      let changes = 0;
      const racing = (cmd, args, options) => {
        if (args[3].includes("SetValue")) {
          assert.equal(reg("add", full, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", `C:\\changed${++changes}`, "/f").status, 0);
        }
        return spawnSync(cmd, args, options);
      };
      const raced = addToUserPath("C:\\raced", { platform: "win32", key, runner: racing });
      assert.equal(raced.status, "failed", raced.reason);
      assert.match(raced.reason, /kept changing/);
      assert.ok(reg("query", full, "/v", "Path").stdout.includes("C:\\changed2"));
      assert.equal(reg("add", full, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", "placeholder", "/f").status, 0);
      assert.equal(spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        `[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:K, $true).SetValue('Path', $env:V, 'ExpandString')`],
      { env: { ...process.env, K: key, V: `${old};${BIN}` } }).status, 0);
      const now = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:K); [Console]::Out.Write($k.GetValueKind('Path').ToString() + '|' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($k.GetValue('Path', '', 'DoNotExpandEnvironmentNames'))))`],
      { env: { ...process.env, K: key }, encoding: "utf8" });
      const [kind, base64] = now.stdout.split("|");
      assert.equal(kind, "ExpandString");
      assert.equal(Buffer.from(base64, "base64").toString("utf8"), `${old};${BIN}`);
    } finally {
      reg("delete", full, "/f");
    }
  });
});

const DIR = "/home/me/.agents-crew/bin";
const posix = (home, shell, platform = "linux", extra = {}) => addToUserPath(DIR, { platform, home, env: { SHELL: shell, ...extra } });
const read = (...parts) => readFileSync(join(...parts), "utf8");

describe("user PATH: shell profiles", () => {
  test("each shell gets its own file, once", () => {
    for (const [shell, platform, files] of [
      ["/bin/zsh", "darwin", [".zshrc"]],
      ["/bin/bash", "linux", [".bashrc"]],
      ["/bin/bash", "darwin", [".bashrc", ".bash_profile"]],
      ["/usr/bin/fish", "linux", [join(".config", "fish", "conf.d", "agents-crew.fish")]],
      ["/bin/dash", "linux", [".profile"]],
      ["", "linux", [".profile"]],
    ]) {
      const home = temp();
      const r = posix(home, shell, platform);
      assert.equal(r.status, "added", r.reason);
      assert.deepEqual(r.files, files.map((f) => join(home, f)));
      const before = files.map((f) => read(home, f));
      for (const text of before) assert.ok(text.includes(`'${DIR}'`) && text.startsWith("# >>> agents-crew PATH"));
      assert.equal(posix(home, shell, platform).status, "already");
      assert.deepEqual(files.map((f) => read(home, f)), before);
    }
  });

  test("ZDOTDIR and XDG_CONFIG_HOME are used", () => {
    const home = temp();
    const other = join(temp(), "cfg");
    assert.deepEqual(posix(home, "zsh", "linux", { ZDOTDIR: other }).files, [join(other, ".zshrc")]);
    assert.deepEqual(posix(home, "fish", "linux", { XDG_CONFIG_HOME: other }).files, [join(other, "fish", "conf.d", "agents-crew.fish")]);
  });

  test("macOS bash uses the first existing login file", () => {
    for (const name of [".bash_login", ".profile"]) {
      const home = temp();
      writeFileSync(join(home, name), "");
      assert.deepEqual(posix(home, "bash", "darwin").files, [join(home, ".bashrc"), join(home, name)]);
      assert.ok(!existsSync(join(home, ".bash_profile")));
    }
  });

  test("existing bytes are kept and a missing final newline is added", () => {
    const home = temp();
    const old = Buffer.from([0x61, 0x3d, 0xff, 0x0d, 0x0a, 0x62]);
    writeFileSync(join(home, ".zshrc"), old);
    posix(home, "zsh");
    const now = readFileSync(join(home, ".zshrc"));
    assert.deepEqual(now.subarray(0, old.length), old);
    assert.equal(now.subarray(old.length, old.length + 3).toString(), "\n# ");
  });

  test("a symlinked profile stays a link", (t) => {
    const home = temp();
    writeFileSync(join(home, "dotfile"), "x\n");
    try {
      symlinkSync(join(home, "dotfile"), join(home, ".zshrc"));
    } catch {
      return t.skip("symlinks not allowed here");
    }
    posix(home, "zsh");
    assert.ok(lstatSync(join(home, ".zshrc")).isSymbolicLink());
    assert.match(read(home, "dotfile"), /^x\n# >>> agents-crew/);
  });

  test("quoting, refused folders, unreadable profile", () => {
    const opts = { platform: "linux", home: "/h", env: { SHELL: "bash" } };
    assert.ok(shellProfiles("/a b/it's", opts).block.includes(`'/a b/it'\\''s'`));
    assert.ok(shellProfiles("/it's", { ...opts, env: { SHELL: "fish" } }).block.includes(`'/it\\'s'`));
    const home = temp();
    for (const dir of ["/a:b", "/a\nb"]) assert.equal(addToUserPath(dir, { ...opts, home }).status, "failed");
    assert.ok(!existsSync(join(home, ".bashrc")));
    mkdirSync(join(home, ".bashrc"));
    assert.equal(addToUserPath(DIR, { ...opts, home }).status, "failed");
  });
});

describe("user PATH: partial and uncertain cases", () => {
  // .bashrc can be written, the macOS login file is a folder and cannot.
  function halfBroken() {
    const home = temp();
    mkdirSync(join(home, ".bash_profile"));
    return home;
  }

  test("one failing profile file does not hide the written one", () => {
    const home = halfBroken();
    const r = posix(home, "bash", "darwin");
    assert.equal(r.status, "failed");
    assert.deepEqual(r.files, [join(home, ".bashrc")]);
    assert.deepEqual(r.failed.map((x) => x.file), [join(home, ".bash_profile")]);
    const lines = [];
    const other = halfBroken();
    setupCrewCommand({
      targets: ["codex"], platform: "darwin", home: other, env: { SHELL: "bash" },
      // A temp folder on Windows has a ":", which a POSIX PATH refuses.
      addPath: (_, options) => addToUserPath(DIR, options),
      log: (line) => lines.push(line),
    });
    const text = lines.join("\n");
    assert.doesNotMatch(text, /PATH not changed/);
    assert.match(text, /Added .*\.bashrc/);
    assert.match(text, /Could not change .*\.bash_profile.*export PATH=/);
  });

  test("unsupported shells change nothing and get the manual step", () => {
    for (const shell of ["/bin/tcsh", "csh", "/usr/bin/nu", "elvish", "xonsh"]) {
      const home = temp();
      const r = posix(home, shell);
      assert.equal(r.status, "failed", shell);
      assert.match(r.reason, /not supported/);
      assert.deepEqual(readdirSync(home), []);
    }
    for (const shell of ["sh", "ksh", "ash"]) assert.equal(posix(temp(), shell).status, "added", shell);
  });

  test("zsh with ZDOTDIR only in .zshenv: no guess", () => {
    const home = temp();
    writeFileSync(join(home, ".zshenv"), 'export ZDOTDIR="$HOME/.config/zsh"\n');
    const r = posix(home, "zsh");
    assert.equal(r.status, "failed");
    assert.match(r.reason, /ZDOTDIR/);
    assert.deepEqual(readdirSync(home), [".zshenv"]);
    assert.equal(posix(home, "zsh", "linux", { ZDOTDIR: join(home, "z") }).status, "added");
    const lines = [];
    setupCrewCommand({ targets: ["codex"], dry: true, platform: "linux", home, env: { SHELL: "zsh" }, log: (l) => lines.push(l) });
    assert.match(lines.join("\n"), /would not change PATH: .*ZDOTDIR/);
  });
});

describe("installer crew step", () => {
  // An installed plugin as Claude Code records it, away from this clone.
  function box() {
    const root = temp();
    const installed = join(root, "cache", "agents-crew", "9.9.9");
    mkdirSync(join(installed, "scripts"), { recursive: true });
    writeFileSync(join(installed, "scripts", "crew.mjs"), "");
    mkdirSync(join(root, "claude", "plugins"), { recursive: true });
    writeFileSync(
      join(root, "claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ plugins: { "agents-crew@m": [{ scope: "user", version: "9.9.9", installPath: installed }] } }),
    );
    const out = { installed, binDir: join(root, "bin"), lines: [], added: [] };
    out.run = (opts = {}) =>
      setupCrewCommand({
        targets: ["claude"],
        env: { CLAUDE_CONFIG_DIR: join(root, "claude") },
        platform: "linux",
        home: root,
        binDir: out.binDir,
        addPath: (dir) => (out.added.push(dir), { status: "added", files: ["PROFILE"], reason: "" }),
        log: (line) => out.lines.push(line),
        ...opts,
      });
    out.text = () => out.lines.join("\n");
    return out;
  }

  test("launcher points at the installed plugin, then PATH", () => {
    const b = box();
    b.run();
    const launcher = readFileSync(join(b.binDir, "crew"), "utf8");
    const root = process.platform === "win32" ? b.installed.replaceAll("\\", "/") : b.installed;
    assert.ok(launcher.includes(`${root}/scripts/crew.mjs`), launcher);
    assert.deepEqual(b.added, [b.binDir]);
    assert.match(b.text(), /Added .* to PROFILE\. Open a new terminal/);
  });

  test("dry run and opt-out leave PATH alone", () => {
    const dry = box();
    dry.run({ dry: true });
    assert.ok(!existsSync(dry.binDir));
    assert.deepEqual(dry.added, []);
    for (const opts of [{ noPath: true }, { env: { AGENTS_CREW_NO_PATH: "1" } }]) {
      const b = box();
      b.run(opts);
      assert.deepEqual(b.added, []);
      assert.match(b.text(), /PATH not changed \(opted out\)/);
    }
  });

  test("codex only: PATH without a launcher; no target: nothing", () => {
    const b = box();
    b.run({ targets: ["codex"] });
    assert.ok(!existsSync(b.binDir));
    assert.deepEqual(b.added, [b.binDir]);
    const none = box();
    none.run({ targets: ["opencode"] });
    assert.deepEqual([none.added, none.lines], [[], []]);
  });

  test("a PATH failure prints the manual step", () => {
    const b = box();
    b.run({ addPath: () => ({ status: "failed", files: [], reason: "denied" }) });
    assert.match(b.text(), /PATH not changed: denied\..*export PATH=/);
  });
});

describe("user PATH: front of the Windows user Path", () => {
  const addFront = (reg, dir = BIN) => addToUserPath(dir, { platform: "win32", env: ENV, runner: reg.runner, front: true });

  test("prepends, keeps the other entries and the kind", () => {
    const reg = registry("%USERPROFILE%\\go\\bin;C:\\Tools;");
    assert.equal(addFront(reg).status, "added");
    assert.equal(reg.value, `${BIN};%USERPROFILE%\\go\\bin;C:\\Tools;`);
    assert.equal(reg.kind, "ExpandString");
  });

  test("moves a later entry, without a duplicate; already first writes nothing", () => {
    const reg = registry(`C:\\a;%userprofile%\\.agents-crew\\bin;C:\\b;"${BIN}"`, "String");
    assert.equal(addFront(reg).status, "added");
    assert.deepEqual([reg.value, reg.kind], [`${BIN};C:\\a;C:\\b`, "String"]);
    assert.equal(addFront(reg).status, "already");
    assert.equal(reg.writes, 1);
  });

  test("empty Path, unsafe name, too long, changed under us, other systems", () => {
    const empty = registry("", "None");
    addFront(empty);
    assert.equal(empty.value, BIN);
    assert.equal(addFront(registry("x"), "C:\\a;b").status, "failed");
    assert.match(addFront(registry("x".repeat(32_000))).reason, /too long/);
    const busy = registry("C:\\a");
    let n = 0;
    busy.beforeWrite = () => (busy.value = `C:\\v${++n}`);
    assert.equal(addFront(busy).status, "failed");
    assert.equal(busy.writes, 0);
    assert.equal(addToUserPath("/opt/py", { platform: "linux", env: {}, home: temp(), front: true }).status, "skipped");
  });
});

describe("user PATH: where PowerShell starts", () => {
  test("every call runs from the home folder, not the current one", () => {
    const reg = registry("C:\\a");
    const seen = [];
    const runner = (cmd, args, opts) => (seen.push(opts.cwd), reg.runner(cmd, args, opts));
    assert.equal(addToUserPath(BIN, { platform: "win32", env: ENV, runner, front: true }).status, "added");
    assert.ok(seen.length >= 3, String(seen.length));
    assert.deepEqual([...new Set(seen)], [ENV.USERPROFILE]);
  });
});
