// Tests for `crew update` (scripts/lib/updater.mjs). Every tool here is a fake and the version lookups
// are stubbed: nothing on this machine is updated and nothing uses the network.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { crewEnv, repoUrl, rmTemp, tempDir } from "./helpers.mjs";

const base = tempDir("crew-update-");
const temps = [base];
after(() => temps.forEach(rmTemp));
// The launcher and the OpenCode record are read from this process: keep them in a temp folder.
Object.assign(process.env, { HOME: base, USERPROFILE: base, AGENTS_CREW_LOG_DIR: join(base, "log"), CLAUDE_CONFIG_DIR: join(base, "claude") });

const { runUpdate, newer, isSemver } = await import(repoUrl("scripts/lib/updater.mjs"));
const { codexHasPlugin } = await import(repoUrl("scripts/lib/codex-plugin.mjs"));

const win = process.platform === "win32";

// One script plays every tool. FAKE holds comma separated modes; versions live in files.
const FAKE = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const root = process.env.FAKE_ROOT;
const [name, ...args] = process.argv.slice(2);
const modes = String(process.env.FAKE ?? "").split(",");
const has = (m) => modes.includes(m);
appendFileSync(join(root, "calls.log"), [name, ...args].join(" ") + "\\n");
const file = join(root, "ver-" + name);
const version = () => readFileSync(file, "utf8");
const set = (v, tool = name) => writeFileSync(join(root, "ver-" + tool), v);
const fail = (text) => { console.error(text); process.exit(1); };
const [cmd] = args;
if (name === "git") mkdirSync(".git", { recursive: true });
else if (name === "python3") version() === "broken" ? fail("Python was not found") : console.log("Python " + version());
else if ((name === "pymanager" || name === "brew") && has("managed")) {
  const dir = join(process.env.LOCALAPPDATA, "Python", "bin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "python3.cmd"), "@echo Python 3.14.3\\r\\n");
} else if (name === "pymanager" || name === "brew") has("instfail") ? fail("no network") : has("noinstall") || set("3.14.0", "python3");
else if (name === "pnpm") {
  if (cmd === "bin") console.log(join(root, "pnpm-bin"));
  else set(args[2].split("@").at(-1), args[2].includes("codegraph") ? "codegraph" : "caveman");
} else if (name === "claude" || name === "codex") {
  if (cmd === "--version") console.log(version() + " (" + name + ")");
  else if (cmd === "update") has(name + "hang") ? setInterval(() => {}, 1000) : has(name + "fail") ? fail("no network") : has(name + "noop") || set("2.0.0");
  else if (args.join(" ") === "plugin list" && has("listfail")) fail("cannot read config");
  else if (args.join(" ") === "plugin list") console.log(has("codexplugin") ? "agents-crew@agents-crew-marketplace  installed, enabled  0.4.0" : "agents-crew@agents-crew-marketplace  not installed");
  else if (has("pluginfail")) fail("marketplace broken");
} else if (name === "caveman") {
  const saved = join(root, "saved");
  if (cmd === "--version") console.log(JSON.stringify({ version: version() }, null, 2));
  else if (cmd === "doctor") has("unset") ? fail("not set up") : has("doctorfail") ? fail("proxy down") : console.log("\\u2713 healthy");
  else if (cmd === "shrink") {
    writeFileSync(saved, execFileSync(args[2], args.slice(3)));
    console.log("recover: caveman retrieve ccr_abc123>");
  } else if (cmd === "retrieve") process.stdout.write(readFileSync(saved));
  else if (cmd === "update" && has("out") && version() !== "5.2.0") fail("\\u26a0 binaries synced for CLI " + version() + ", but 5.2.0 is out \\u2014 update the CLI, then run this again:\\n  npm i -g @caveman-ai/cli");
} else if (name === "caveman-blocks") {
  if (cmd === "--version") console.log("0.1.0");
  if (cmd === "add" && has("nopython")) fail("blocks need Python 3.10 or later");
} else if (name === "codegraph") {
  if (cmd === "--version") console.log(version());
  else if (args.join(" ") === "upgrade --check") console.log("CodeGraph  current v" + version() + "  latest v1.7.0");
  else if (cmd === "upgrade") has("cgfail") ? fail("file in use") : has("cgnoop") || set("1.7.0");
  else if (cmd === "query") console.log('[{"name":"crewSmokeProbe"}]');
}
`;

const LATEST = { "claude-code": "2.0.0", codex: "2.0.0", cli: "5.2.0", "plugin.json": "0.4.0" };

// tools maps a tool to its installed version. owned: caveman lives in pnpm's global folder.
// cg: how CodeGraph was installed (bundle, pnpm or npm).
function sandbox(tools = {}, { modes = "", owned = true, git = false, cg = "bundle", remote = LATEST["plugin.json"] } = {}) {
  const root = tempDir("crew-update-box-");
  temps.push(root);
  const bin = join(root, "bin");
  const pnpmBin = join(root, "pnpm-bin");
  const plugin = join(root, "plugin");
  const bundle = join(root, "cg");
  for (const dir of [bin, pnpmBin, plugin, join(plugin, "scripts"), bundle, join(bundle, "bin"), join(bundle, "lib"), join(bundle, "lib", "dist")]) mkdirSync(dir);
  writeFileSync(join(bundle, win ? "node.exe" : "node"), "");
  if (git) mkdirSync(join(plugin, ".git"));
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ version: "0.4.0" }));
  writeFileSync(join(root, "fake.mjs"), FAKE);
  for (const [tool, version] of Object.entries({ git: "1", python3: "3.14.0", ...tools })) {
    let dir = tool === "caveman" && owned ? pnpmBin : bin;
    if (tool === "codegraph") dir = { bundle: join(bundle, "bin"), pnpm: pnpmBin, npm: bin }[cg];
    const mark = tool === "codegraph" && cg !== "bundle" ? `${win ? "rem" : "#"} node_modules/@colbymchenry/codegraph` : "";
    const file = join(dir, win ? `${tool}.cmd` : tool);
    const script = join(root, "fake.mjs");
    writeFileSync(file, win ? `@"${process.execPath}" "${script}" ${tool} %*\r\n${mark}\r\n` : `#!/bin/sh\n${mark}\nexec "${process.execPath}" "${script}" ${tool} "$@"\n`);
    chmodSync(file, 0o755);
    writeFileSync(join(root, `ver-${tool}`), version);
  }
  const env = crewEnv(join(root, "log"), {
    HOME: root,
    USERPROFILE: root,
    LOCALAPPDATA: join(root, "local"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    FAKE_ROOT: root,
    FAKE: modes,
  });
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH" || key === "AGENTS_CREW_CLAUDE_BIN") delete env[key];
  env.PATH = [bin, pnpmBin, join(bundle, "bin")].join(win ? ";" : ":");
  const calls = () => (existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8").trim().split("\n") : []);
  const update = async (opts = {}) => {
    let text = "";
    const urls = [];
    const code = await runUpdate({
      env,
      root: plugin,
      log: (line) => (text += `${line}\n`),
      write: (chunk) => (text += chunk),
      nodeVersion: "22.13.0",
      download: async (url) => {
        urls.push(url);
        const key = Object.keys(LATEST).find((k) => url.includes(`/${k}`));
        return Buffer.from(JSON.stringify({ version: key === "plugin.json" ? remote : LATEST[key] }));
      },
      ...opts,
    });
    return { code, text, urls };
  };
  return { root, bin, plugin, env, calls, update };
}

const ALL = { claude: "1.0.0", codex: "1.0.0", pnpm: "1", caveman: "5.1.0", "caveman-blocks": "0.1.0", codegraph: "1.6.4" };
const row = (text, tool) => text.split("\n").filter((l) => l.startsWith(`${tool} `)).at(-1) ?? "";
// Calls that change something.
const changes = (box) =>
  box.calls().filter((l) => /^(claude|codex) (update|plugin (?!list))|^pnpm add|^caveman (update|setup)|^codegraph upgrade(?! --check)/.test(l));

describe("crew update: versions", () => {
  test("semver order, never unknown as newer", () => {
    assert.ok(newer("5.2.0", "5.10.0") === false && newer("5.10.0", "5.2.0"));
    assert.ok(newer("1.0.0", "1.0.0-rc.1") && newer("1.0.0-rc.10", "1.0.0-rc.2"));
    assert.ok(!newer("unknown", "1.0.0") && !newer("1.0.0", "-"));
    for (const bad of ["1.0", "01.0.0", "1.0.0 && rm", "latest", ""]) assert.ok(!isSemver(bad), bad);
  });

  test("codex plugin list", () => {
    assert.ok(codexHasPlugin("agents-crew@agents-crew-marketplace  installed, enabled"));
    assert.ok(!codexHasPlugin("agents-crew@agents-crew-marketplace  not installed"));
    assert.ok(!codexHasPlugin("other@x  installed"));
  });
});

describe("crew update: consent", () => {
  for (const [label, opts, code, message] of [
    ["--check", { check: true }, 0, /update available/],
    ["--dry-run", { dryRun: true, yes: true }, 0, /Dry run: nothing changed/],
    ["no terminal and no --yes", {}, 1, /Run again with --yes/],
    ["answer no", { isTTY: true, confirm: async () => false }, 1, /Nothing changed/],
  ]) {
    test(`${label}: nothing changes`, async () => {
      const box = sandbox(ALL, { modes: "codexplugin" });
      const r = await box.update(opts);
      assert.equal(r.code, code, r.text);
      assert.match(r.text, message);
      assert.deepEqual(changes(box), []);
    });
  }

  test("--check shows installed and latest", async () => {
    const r = await sandbox(ALL, { remote: "0.5.0" }).update({ check: true });
    assert.match(row(r.text, "caveman"), /5\.1\.0 +5\.2\.0 +update available/);
    assert.match(row(r.text, "codegraph"), /1\.6\.4 +1\.7\.0/);
    assert.match(row(r.text, "agents-crew"), /0\.4\.0 +0\.5\.0/);
    assert.ok(r.urls.includes("https://registry.npmjs.org/@openai/codex/latest"));
  });

  test("the plan has the commands and the warning", async () => {
    const r = await sandbox(ALL, { modes: "codexplugin", remote: "0.5.0" }).update({ dryRun: true });
    for (const c of ["claude update", "codex update", "pnpm add -g @caveman-ai/cli@5.2.0", "caveman update", "codegraph upgrade", "codex plugin add agents-crew@agents-crew-marketplace"]) {
      assert.ok(r.text.includes(`  ${c}`), c);
    }
    assert.match(r.text, /LATEST versions.*no automatic rollback/);
  });
});

describe("crew update: updating", () => {
  test("everything, in order, crew last", async () => {
    const box = sandbox(ALL, { modes: "codexplugin", remote: "0.5.0" });
    const r = await box.update({ yes: true });
    // The fake plugin step leaves 0.4.0 in place, so only that row needs action.
    assert.equal(r.code, 1, r.text);
    assert.match(row(r.text, "agents-crew"), /needs action .*still 0\.4\.0/);
    assert.deepEqual(changes(box), [
      "claude update",
      "codex update",
      "pnpm add -g @caveman-ai/cli@5.2.0",
      "caveman update",
      "codegraph upgrade",
      "codex plugin marketplace upgrade agents-crew-marketplace",
      "codex plugin add agents-crew@agents-crew-marketplace",
    ]);
    assert.match(row(r.text, "Claude Code"), /updated +1\.0\.0 -> 2\.0\.0/);
    assert.match(row(r.text, "caveman"), /updated +5\.1\.0 -> 5\.2\.0/);
    assert.match(row(r.text, "caveman-blocks"), /checked +0\.1\.0/);
    assert.match(row(r.text, "codegraph"), /1\.6\.4 -> 1\.7\.0 +rebuild your indexes: codegraph index/);
  });

  test("a Claude Code plugin is updated through Claude Code, and OpenCode copies are reinstalled", async () => {
    const box = sandbox({ claude: "2.0.0" });
    mkdirSync(join(box.root, "claude", "plugins"), { recursive: true });
    writeFileSync(
      join(box.root, "claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ plugins: { "agents-crew@agents-crew-marketplace": [{ scope: "user", version: "0.4.0" }] } }),
    );
    writeFileSync(join(box.plugin, "scripts", "install-opencode.mjs"), 'console.log("reinstalled " + process.argv[3]);\n');
    mkdirSync(join(base, "log"), { recursive: true });
    writeFileSync(join(base, "log", "opencode-installs.json"), JSON.stringify({ targets: [{ dest: join(box.root, "oc") }] }));
    try {
      const r = await box.update({ yes: true, only: ["crew"] });
      assert.equal(r.code, 0, r.text);
      assert.deepEqual(changes(box), [
        "claude plugin marketplace update agents-crew-marketplace",
        "claude plugin update agents-crew@agents-crew-marketplace",
      ]);
      assert.match(r.text, /reinstalled .*oc/);
    } finally {
      writeFileSync(join(base, "log", "opencode-installs.json"), JSON.stringify({ targets: [] }));
    }
  });

  test("OpenCode only: a plugin still behind says to run the installer again", async () => {
    const box = sandbox({}, { remote: "0.5.0" });
    writeFileSync(join(box.plugin, "scripts", "install-opencode.mjs"), "");
    mkdirSync(join(base, "log"), { recursive: true });
    writeFileSync(join(base, "log", "opencode-installs.json"), JSON.stringify({ targets: [{ dest: join(box.root, "oc") }] }));
    try {
      const r = await box.update({ yes: true });
      assert.equal(r.code, 1, r.text);
      assert.match(row(r.text, "agents-crew"), /needs action .*still 0\.4\.0, latest is 0\.5\.0: run the installer again/);
      assert.match(row(r.text, "agents-crew"), win ? /irm https:\S+\/install\.ps1 \| iex/ : /curl -fsSL https:\S+\/install\.sh \| bash/);
    } finally {
      writeFileSync(join(base, "log", "opencode-installs.json"), JSON.stringify({ targets: [] }));
    }
  });

  test("one failure does not stop the rest", async () => {
    const box = sandbox(ALL, { modes: "claudefail,cgfail,codexplugin", remote: "0.5.0" });
    const r = await box.update({ yes: true });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "Claude Code"), /failed +1\.0\.0 +no network/);
    assert.match(row(r.text, "codegraph"), win ? /failed .*file in use.*Close open chats/ : /failed .*file in use/);
    assert.ok(changes(box).includes("codex plugin add agents-crew@agents-crew-marketplace"));
  });

  test("a failing plugin step is a failure", async () => {
    const r = await sandbox({ codex: "2.0.0" }, { modes: "codexplugin,pluginfail", remote: "0.5.0" }).update({ yes: true, only: ["codex", "crew"] });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "agents-crew"), /failed/);
  });

  const LATEST_ALL = { ...ALL, claude: "2.0.0", codex: "2.0.0", caveman: "5.2.0", codegraph: "1.7.0" };

  test("everything at the latest version: no plan, no question, nothing runs", async () => {
    const box = sandbox(LATEST_ALL, { modes: "codexplugin" });
    const confirm = async () => assert.fail("must not ask");
    const r = await box.update({ isTTY: true, confirm });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Nothing to update/);
    assert.doesNotMatch(r.text, /Plan:|Warning:/);
    assert.match(row(r.text, "agents-crew"), /up to date +Codex copies not checked: crew update --only crew/);
    assert.deepEqual(changes(box), []);
  });

  test("only the outdated tool is planned and run", async () => {
    const box = sandbox({ ...LATEST_ALL, codex: "1.0.0" });
    let question = "";
    const r = await box.update({ isTTY: true, confirm: async (q) => ((question = q), true) });
    assert.equal(r.code, 0, r.text);
    assert.equal(question, "Update Codex?");
    assert.deepEqual(changes(box), ["codex update"]);
    for (const t of ["Claude Code", "caveman", "codegraph", "agents-crew"]) assert.match(row(r.text, t), /already latest/);
  });

  test("never a step when installed is newer than latest; claude still updates itself", async () => {
    const box = sandbox({ ...ALL, claude: "9.0.0", codex: "9.0.0", caveman: "9.0.0", codegraph: "9.0.0" }, { modes: "claudenoop" });
    const r = await box.update({ yes: true, only: ["claude", "codex", "caveman", "codegraph"] });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(changes(box), ["claude update"]);
  });

  test("missing tools are skipped; naming one in --only is a failure", async () => {
    const all = await sandbox({ claude: "1.0.0" }).update({ yes: true });
    assert.equal(all.code, 0, all.text);
    assert.match(row(all.text, "caveman"), /skipped .*crew setup installs it/);
    assert.match(row(all.text, "Codex"), /skipped .*not installed/);
    const named = await sandbox({ claude: "1.0.0" }).update({ yes: true, only: ["codegraph"] });
    assert.equal(named.code, 1);
  });

  test("caveman not owned by pnpm: synced only, needs action with its own line", async () => {
    const box = sandbox(ALL, { modes: "out", owned: false });
    const r = await box.update({ yes: true, only: ["caveman"] });
    assert.equal(r.code, 1);
    assert.deepEqual(changes(box), ["caveman update"]);
    assert.match(row(r.text, "caveman"), /needs action .*5\.2\.0 is out.*again: npm i -g @caveman-ai\/cli/);
  });

  test("latest unknown: caveman update only, its output decides", async () => {
    const box = sandbox(ALL, { modes: "out" });
    const r = await box.update({
      yes: true,
      only: ["caveman"],
      download: async () => {
        throw new Error("offline");
      },
    });
    assert.deepEqual(changes(box), ["caveman update"]);
    assert.match(row(r.text, "caveman"), /needs action .*is out/);
  });

  test("a strange latest version is never passed to pnpm", async () => {
    const box = sandbox(ALL);
    await box.update({ yes: true, only: ["caveman"], download: async () => Buffer.from('{"version":"9.9.9 & calc"}') });
    assert.deepEqual(changes(box), ["caveman update"]);
  });

  test("unconfigured caveman updates and says how to configure; never setup", async () => {
    const box = sandbox(ALL, { modes: "unset" });
    const r = await box.update({ yes: true, only: ["caveman"] });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "caveman"), /updated .*crew setup configures it/);
    assert.ok(!box.calls().some((l) => l.startsWith("caveman setup")));
  });

  test("broken after the update is failed", async () => {
    const box = sandbox(ALL, { modes: "doctorfail" });
    mkdirSync(join(box.root, ".caveman"));
    writeFileSync(join(box.root, ".caveman", "cloud.json"), "{}");
    const r = await box.update({ yes: true, only: ["caveman"] });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "caveman"), /failed .*proxy down/);
  });

  test("Node too old: caveman skipped", async () => {
    const box = sandbox(ALL);
    const r = await box.update({ yes: true, only: ["caveman", "codegraph"], nodeVersion: "22.12.0" });
    assert.match(row(r.text, "caveman"), /skipped .*needs Node 22\.13\+/);
    assert.ok(!changes(box).includes("caveman update"));
  });

  test("git checkout: hint for the plugin, the other tools still run", async () => {
    const box = sandbox(ALL, { git: true });
    const r = await box.update({ yes: true });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "agents-crew"), /skipped .*git pull/);
    assert.ok(changes(box).includes("codegraph upgrade"));
  });

  const installed = (box, version = "0.4.0") => {
    mkdirSync(join(box.root, "claude", "plugins"), { recursive: true });
    writeFileSync(
      join(box.root, "claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ plugins: { "agents-crew@agents-crew-marketplace": [{ scope: "user", version, installPath: join(box.root, "installed") }] } }),
    );
    mkdirSync(join(box.root, "installed", "scripts"), { recursive: true });
  };

  test("plugin in Claude Code but no claude: needs action, also with --only crew", async () => {
    for (const only of [["crew"], ["crew", "codex"]]) {
      const box = sandbox({ codex: "2.0.0" }, { modes: "codexnoop", remote: "0.5.0" });
      installed(box);
      const r = await box.update({ yes: true, only });
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /needs action.*claude is not on PATH/);
    }
  });

  test("codex plugin list failing: needs action", async () => {
    for (const only of [["crew"], ["crew", "codex"]]) {
      const r = await sandbox({ codex: "2.0.0" }, { modes: "listfail", remote: "0.5.0" }).update({ yes: true, only });
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /needs action.*codex plugin list failed/);
    }
    assert.equal((await sandbox({}).update({ only: ["crew"] })).code, 0);
  });

  test("plugin versions come from the installed entry, not from the running root", async () => {
    const box = sandbox({ claude: "2.0.0" }, { remote: "0.5.0", modes: "claudenoop" });
    installed(box, "0.5.0");
    const r = await box.update({ yes: true, only: ["crew", "claude"] });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "agents-crew"), /0\.5\.0 +0\.5\.0 +up to date/);
    assert.deepEqual(changes(box), []);
  });

  test("exit 0 but still old: needs action; only a note for claude", async () => {
    const box = sandbox({ ...ALL, claude: "1.0.0" }, { modes: "codexnoop,claudenoop,cgnoop" });
    const r = await box.update({ yes: true, only: ["claude", "codex", "codegraph"] });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "Codex"), /needs action .*still 1\.0\.0, latest is 2\.0\.0/);
    assert.match(row(r.text, "codegraph"), /needs action .*still 1\.6\.4, latest is 1\.7\.0/);
    assert.match(row(r.text, "Claude Code"), /already latest .*still 1\.0\.0, latest is 2\.0\.0/);
  });

  test("plugin still older than the remote after the update: needs action", async () => {
    const r = await sandbox({ codex: "2.0.0" }, { modes: "codexplugin,codexnoop", remote: "0.5.0" }).update({ yes: true, only: ["codex", "crew"] });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "agents-crew"), /needs action .*still 0\.4\.0, latest is 0\.5\.0/);
  });

  test("CodeGraph owned by pnpm is updated with pnpm, never codegraph upgrade", async () => {
    const box = sandbox(ALL, { cg: "pnpm" });
    const r = await box.update({ yes: true, only: ["codegraph"] });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(changes(box), ["pnpm add -g @colbymchenry/codegraph@1.7.0"]);
    assert.match(row(r.text, "codegraph"), /updated +1\.6\.4 -> 1\.7\.0/);
  });

  test("CodeGraph installed another way: nothing runs, needs action", async () => {
    const box = sandbox(ALL, { cg: "npm" });
    const r = await box.update({ yes: true, only: ["codegraph"] });
    assert.equal(r.code, 1, r.text);
    assert.deepEqual(changes(box), []);
    assert.match(r.text, /needs action: codegraph: update it with the package manager/);
    const all = await sandbox(ALL, { cg: "npm" }).update({ yes: true });
    assert.match(row(all.text, "codegraph"), /needs action .*package manager/);
    assert.equal(all.code, 1);
  });

  test("named but missing fails with --check and --dry-run too", async () => {
    for (const opts of [{ check: true }, { dryRun: true }]) {
      assert.equal((await sandbox({ claude: "1.0.0" }).update({ ...opts, only: ["claude", "codegraph"] })).code, 1);
      assert.equal((await sandbox({ claude: "1.0.0" }).update(opts)).code, 0);
    }
  });

  test("a hanging updater times out and the rest goes on", async () => {
    const box = sandbox(ALL, { modes: "claudehang" });
    const r = await box.update({ yes: true, only: ["claude", "codex"], timeouts: { install: 3000 } });
    assert.equal(r.code, 1);
    assert.match(row(r.text, "Claude Code"), /failed .*timed out after 3 s/);
    assert.match(row(r.text, "Codex"), /updated/);
  });

  test("--only crew: no question, no lookups, no other tools", async () => {
    const box = sandbox(ALL, { modes: "codexplugin" });
    const r = await box.update({ only: ["crew"] });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.urls, []);
    assert.deepEqual(changes(box), ["codex plugin marketplace upgrade agents-crew-marketplace", "codex plugin add agents-crew@agents-crew-marketplace"]);
    assert.match(r.text, /agents-crew 0\.4\.0 -> 0\.4\.0/);
  });
});

describe("crew update: Python for caveman-blocks", () => {
  const INSTALLER = win ? "pymanager" : "brew";
  const INSTALL = win ? "pymanager install --yes 3" : "brew install python";
  const CURRENT = { claude: "2.0.0", codex: "2.0.0", pnpm: "1", caveman: "5.2.0", "caveman-blocks": "0.1.0", codegraph: "1.7.0" };
  const OLD = { ...CURRENT, python3: "3.9.1", [INSTALLER]: "1" };
  const host = { platform: win ? "win32" : "darwin", machinePath: async () => "", persistedPath: async () => "", addUserPath: () => assert.fail("PATH change") };
  const installed = (box) => box.calls().filter((l) => /^(winget|pymanager|brew) /.test(l));

  test("too old with nothing else to update: its own question, fixed, blocks row after it", async () => {
    const box = sandbox(OLD);
    const asked = [];
    const r = await box.update({ ...host, isTTY: true, confirm: async (q) => (asked.push(q), true) });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(asked, ["Install Python 3.10+ for caveman-blocks?"]);
    assert.deepEqual(installed(box), [INSTALL]);
    assert.match(row(r.text, "Python"), /fixed +3\.9\.1 -> 3\.14\.0/);
    assert.match(row(r.text, "caveman-blocks"), /checked +0\.1\.0/);
  });

  test("a usable Python is ok and never upgraded", async () => {
    const box = sandbox({ ...CURRENT, python3: "3.10.0", [INSTALLER]: "1" });
    const r = await box.update({ ...host, yes: true });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "Python"), /3\.10\.0 +- +ok/);
    assert.deepEqual(installed(box), []);
  });

  test("declined, --check and --dry-run change nothing", async () => {
    for (const opts of [{ isTTY: true, confirm: async () => false }, { check: true }, { dryRun: true }]) {
      const box = sandbox(OLD);
      const r = await box.update({ ...host, ...opts });
      assert.match(row(r.text, "Python"), /too old/);
      assert.deepEqual(installed(box), [], r.text);
    }
  });

  test("Python declined: the other updates still run", async () => {
    const box = sandbox({ ...OLD, codex: "1.0.0" });
    const r = await box.update({ ...host, isTTY: true, confirm: async (q) => q.startsWith("Update") });
    assert.match(row(r.text, "Codex"), /updated/);
    assert.match(row(r.text, "Python"), /skipped .*you said no/);
    assert.deepEqual(installed(box), []);
  });

  test("failed install or a re-check that still fails is failed", async () => {
    for (const [modes, note] of [["instfail", /failed .*no network/], ["noinstall", /failed .*older than 3\.10/]]) {
      const r = await sandbox(OLD, { modes }).update({ ...host, yes: true });
      assert.equal(r.code, 1, r.text);
      assert.match(row(r.text, "Python"), note);
    }
  });

  test("without caveman-blocks it is skipped with a note", async () => {
    const box = sandbox({ claude: "2.0.0", python3: "3.9.1" });
    const r = await box.update({ ...host, yes: true });
    assert.match(row(r.text, "Python"), /skipped .*only caveman-blocks needs it/);
  });

  test("shadowed: the PATH plan, then the move", { skip: !win && "needs Windows" }, async () => {
    const box = sandbox({ ...CURRENT, python3: "broken" });
    box.env.USERPROFILE = box.root;
    box.env.LOCALAPPDATA = join(box.root, "AppData", "Local");
    const good = join(box.env.LOCALAPPDATA, "Python", "bin");
    mkdirSync(good, { recursive: true });
    writeFileSync(join(good, "python3.cmd"), "@echo Python 3.14.3\r\n");
    delete box.env.AGENTS_CREW_NO_PATH;
    const moved = [];
    const addUserPath = (dir, opts) => (moved.push([dir, opts.front]), { status: "added" });
    const dry = await box.update({ ...host, dryRun: true, addUserPath });
    assert.ok(dry.text.includes(`move ${good} to the front of your user Path`), dry.text);
    assert.deepEqual(moved, []);
    const r = await box.update({ ...host, yes: true, addUserPath });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(moved, [[good, true]]);
    assert.match(row(r.text, "Python"), /fixed .*new terminal/);
    const old = await box.update({ ...host, yes: true, persistedPath: async () => good });
    assert.equal(old.code, 0, old.text);
    assert.match(row(old.text, "Python"), /ok +already fixed in your user Path/);
  });

  test("old terminal: the caveman-blocks row says to open a new one", { skip: !win && "needs Windows" }, async () => {
    const box = sandbox({ ...CURRENT, codex: "1.0.0", python3: "broken" }, { modes: "nopython" });
    Object.assign(box.env, { USERPROFILE: box.root, LOCALAPPDATA: join(box.root, "AppData", "Local") });
    const good = join(box.env.LOCALAPPDATA, "Python", "bin");
    mkdirSync(good, { recursive: true });
    writeFileSync(join(good, "python3.cmd"), "@echo Python 3.14.3\r\n");
    const old = { ...host, persistedPath: async () => good };
    const checked = await box.update({ ...old, check: true });
    assert.equal(checked.code, 0, checked.text);
    assert.match(checked.text, /caveman-blocks: 0\.1\.0 \(limited: .*open a new terminal/);
    const r = await box.update({ ...old, yes: true });
    assert.equal(r.code, 0, r.text);
    assert.match(row(r.text, "caveman-blocks"), /checked +0\.1\.0 +.*open a new terminal/);
  });

  test("good install, PATH left alone on request: needs action", { skip: !win && "needs Windows" }, async () => {
    const box = sandbox(OLD, { modes: "managed" });
    Object.assign(box.env, { USERPROFILE: box.root, LOCALAPPDATA: join(box.root, "AppData", "Local"), AGENTS_CREW_NO_PATH: "1" });
    const r = await box.update({ ...host, yes: true });
    assert.equal(r.code, 1, r.text);
    assert.match(row(r.text, "Python"), /needs action .*AGENTS_CREW_NO_PATH is set: put /);
    assert.deepEqual(installed(box), [INSTALL]);
  });
});
