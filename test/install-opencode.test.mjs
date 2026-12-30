import "./account-home.mjs"; // first: a temp home folder for this run and its children
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, cpSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, symlinkSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "install-opencode.mjs");

function setup() {
  const base = mkdtempSync(join(tmpdir(), "crew-oc-"));
  const log = join(base, "log");
  const dest = join(base, "dest");
  mkdirSync(join(log, "agents"), { recursive: true });
  const agent = (id, body) =>
    writeFileSync(join(log, "agents", `${id}.md`), `---\nname: ${id}\ndescription: test ${id}\ntools: Read, Grep\n---\n${body}\n`);
  agent("crew-foo", "FOO BODY");
  agent("crew-scout", "SCOUT OVERRIDE");
  writeFileSync(join(log, "agents.json"), JSON.stringify({ disabled: ["crew-pedant"] }));
  const run = (...args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, AGENTS_CREW_LOG_DIR: log },
      encoding: "utf8",
    });
  const agentsDir = join(dest, "agents", "agents-crew");
  return { base, log, dest, run, agentsDir, agent, env: { ...process.env, AGENTS_CREW_LOG_DIR: log } };
}

test("installs user agents, override, skips disabled, records target", () => {
  const t = setup();
  try {
    const r = t.run("--dest", t.dest);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(t.agentsDir, "crew-foo.md")));
    assert.ok(!existsSync(join(t.agentsDir, "crew-pedant.md")));
    const scout = readFileSync(join(t.agentsDir, "crew-scout.md"), "utf8");
    assert.match(scout, /SCOUT OVERRIDE/);
    assert.match(scout, /mode: subagent/);
    assert.doesNotMatch(scout, /^name:/m);
    assert.doesNotMatch(scout, /^tools:/m);
    assert.ok(existsSync(join(t.dest, "skills", "agents-crew")));

    t.run("--dest", t.dest);
    const rec = JSON.parse(readFileSync(join(t.log, "opencode-installs.json"), "utf8"));
    assert.equal(rec.targets.length, 1);
    assert.equal(rec.targets[0].dest, resolve(t.dest));
    assert.ok(!Number.isNaN(Date.parse(rec.targets[0].at)));
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("re-run after disabling a role deletes its file", () => {
  const t = setup();
  try {
    t.run("--dest", t.dest);
    assert.ok(existsSync(join(t.agentsDir, "crew-foo.md")));
    writeFileSync(join(t.log, "agents.json"), JSON.stringify({ disabled: ["crew-pedant", "crew-foo"] }));
    writeFileSync(join(t.agentsDir, "notes.md"), "keep");
    t.run("--dest", t.dest);
    assert.ok(!existsSync(join(t.agentsDir, "crew-foo.md")));
    assert.ok(existsSync(join(t.agentsDir, "notes.md")));
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("--only agents installs no skills", () => {
  const t = setup();
  try {
    const r = t.run("--dest", t.dest, "--only", "agents");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(t.agentsDir));
    assert.ok(!existsSync(join(t.dest, "skills")));
    assert.ok(!existsSync(join(t.dest, "commands")));
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("in the copies, /agents-crew:<id> becomes /agents-crew/<id>", () => {
  const t = setup();
  try {
    t.agent("crew-slash", "Run `/agents-crew:crew-setup` or /agents-crew:<command-id>. agents-crew:crew-scout stays.");
    const r = t.run("--dest", t.dest);
    assert.equal(r.status, 0, r.stderr);
    const agent = readFileSync(join(t.agentsDir, "crew-slash.md"), "utf8");
    assert.match(agent, /`\/agents-crew\/crew-setup` or \/agents-crew\/<command-id>\. agents-crew:crew-scout stays\./);
    assert.match(readFileSync(join(t.dest, "commands", "agents-crew", "crew-init.md"), "utf8"), /\/agents-crew\/crew-setup/);
    const files = ["commands", "skills", "agents"].flatMap((kind) =>
      readdirSync(join(t.dest, kind), { recursive: true }).filter((f) => f.endsWith(".md")).map((f) => join(t.dest, kind, f)));
    assert.deepEqual(files.filter((f) => /\/agents-crew:/.test(readFileSync(f, "utf8"))), []);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("uninstall removes files and the record", () => {
  const t = setup();
  try {
    t.run("--dest", t.dest);
    const r = t.run("--dest", t.dest, "--uninstall");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(t.agentsDir));
    const rec = JSON.parse(readFileSync(join(t.log, "opencode-installs.json"), "utf8"));
    assert.deepEqual(rec.targets, []);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("bad --only value exits 1", () => {
  const t = setup();
  try {
    assert.equal(t.run("--dest", t.dest, "--only", "nope").status, 1);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("main guard matches when the script folder differs only in case (win32)", { skip: process.platform !== "win32" }, () => {
  const { base, dest, env } = setup();
  try {
    const r = spawnSync(process.execPath, [join(dirname(SCRIPT).toUpperCase(), "install-opencode.mjs"), "--dest", dest, "--only", "skills"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(dest, "skills", "agents-crew")), "installer did not run");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a quoted argument-hint is dropped and the command keeps its frontmatter", () => {
  const t = setup();
  try {
    assert.equal(t.run("--dest", t.dest).status, 0);
    const command = readFileSync(join(t.dest, "commands", "agents-crew", "crew-findings.md"), "utf8");
    assert.match(command, /^---\ndescription: [^\n]+\n---\n/);
    assert.doesNotMatch(command, /argument-hint/);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

const ROOT = resolve(dirname(SCRIPT), "..");

// Every installed command holds real paths. Returns the script path of one command.
function scriptOfTodoCommand(dest) {
  const dir = join(dest, "commands", "agents-crew");
  for (const name of readdirSync(dir)) {
    assert.doesNotMatch(readFileSync(join(dir, name), "utf8"), /CLAUDE_PLUGIN_ROOT/, name);
  }
  return readFileSync(join(dir, "crew-todo.md"), "utf8").match(/^node "([^"]+)"/m)[1];
}

test("commands point at the scripts of the installer's folder", () => {
  const t = setup();
  try {
    assert.equal(t.run("--dest", t.dest).status, 0);
    const path = scriptOfTodoCommand(t.dest);
    assert.equal(path, `${ROOT.replaceAll("\\", "/")}/scripts/crew-todo.mjs`);
    const r = spawnSync(process.execPath, [path, "--help"], { env: t.env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(join(t.dest, "agents-crew")), "no copy of a folder that stays");
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("run from a temporary folder, the installer keeps a copy of the scripts in the target", () => {
  const t = setup();
  try {
    const source = join(t.base, "down load");
    const dest = join(t.base, "my dest");
    for (const name of ["scripts", "agents", "commands", "skills", "package.json"]) {
      cpSync(join(ROOT, name), join(source, name), { recursive: true });
    }
    const install = (script, ...args) =>
      spawnSync(process.execPath, [script, "--dest", dest, ...args], { env: t.env, encoding: "utf8" });
    const fromSource = join(source, "scripts", "install-opencode.mjs");
    const first = install(fromSource);
    assert.equal(first.status, 0, first.stderr);
    const again = install(fromSource);
    assert.equal(again.status, 0, again.stderr);
    rmSync(source, { recursive: true, force: true });

    assert.equal(readFileSync(join(dest, "agents-crew", ".gitignore"), "utf8"), "*\n");
    const path = scriptOfTodoCommand(dest);
    assert.equal(path, `${join(dest, "agents-crew").replaceAll("\\", "/")}/scripts/crew-todo.mjs`);
    const r = spawnSync(process.execPath, [path, "--help"], { env: t.env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);

    // The copy can install again (crew update does that), and uninstalls itself.
    // TEMP points elsewhere, so only the copy's own marker can tell that it needs a copy per target.
    const elsewhere = join(t.base, "elsewhere");
    const env = { ...t.env, TEMP: elsewhere, TMP: elsewhere, TMPDIR: elsewhere };
    const own = join(dest, "agents-crew", "scripts", "install-opencode.mjs");
    const update = install(own);
    assert.equal(update.status, 0, update.stderr);
    assert.equal(scriptOfTodoCommand(dest), path);
    // Another target installed from this copy gets its own: uninstalling one must not break the other.
    const other = join(t.base, "other");
    const second = spawnSync(process.execPath, [own, "--dest", other], { env, encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(scriptOfTodoCommand(other), `${join(other, "agents-crew").replaceAll("\\", "/")}/scripts/crew-todo.mjs`);
    const gone = install(own, "--uninstall");
    assert.equal(gone.status, 0, gone.stderr);
    assert.ok(!existsSync(join(dest, "agents-crew")));
    assert.ok(!existsSync(join(dest, "commands", "agents-crew")));
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("run from a plugin cache, the installer keeps a copy of the scripts in the target", () => {
  const t = setup();
  try {
    const source = join(t.base, "plugins", "cache", "market", "agents-crew", "1.0.0");
    for (const name of ["scripts", "agents", "commands", "package.json"]) {
      cpSync(join(ROOT, name), join(source, name), { recursive: true });
    }
    // TEMP points elsewhere, so only the cache path asks for the copy.
    const elsewhere = join(t.base, "elsewhere");
    const env = { ...t.env, TEMP: elsewhere, TMP: elsewhere, TMPDIR: elsewhere };
    const script = join(source, "scripts", "install-opencode.mjs");
    const r = spawnSync(process.execPath, [script, "--dest", t.dest, "--only", "commands"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(scriptOfTodoCommand(t.dest), `${join(t.dest, "agents-crew").replaceAll("\\", "/")}/scripts/crew-todo.mjs`);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("a folder named agents-crew that the installer did not make is kept", () => {
  const t = setup();
  try {
    const source = join(t.base, "source");
    for (const name of ["scripts", "agents", "commands", "package.json"]) {
      cpSync(join(ROOT, name), join(source, name), { recursive: true });
    }
    const mine = join(t.dest, "agents-crew", "mine.txt");
    mkdirSync(dirname(mine), { recursive: true });
    writeFileSync(mine, "keep");
    const run = (script, ...args) =>
      spawnSync(process.execPath, [script, "--dest", t.dest, "--only", "commands", ...args], { env: t.env, encoding: "utf8" });
    const r = run(join(source, "scripts", "install-opencode.mjs"));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /was not made by this installer/);
    assert.equal(run(SCRIPT, "--uninstall").status, 0);
    assert.equal(readFileSync(mine, "utf8"), "keep");
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

// A copy of the plugin under the temp folder, as the one-line installer has it.
function temporarySource(base) {
  const source = join(base, "source");
  for (const name of ["scripts", "agents", "commands", "package.json"]) {
    cpSync(join(ROOT, name), join(source, name), { recursive: true });
  }
  return join(source, "scripts", "install-opencode.mjs");
}

// "junction" needs no admin rights on Windows; elsewhere the type is ignored.
for (const linked of ["the folder", "the marker"]) {
  test(`${linked} of the copy is a link: nothing is followed, written or deleted`, () => {
    const t = setup();
    try {
      const script = temporarySource(t.base);
      const outside = join(t.base, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.txt"), "keep");
      const copy = join(t.dest, "agents-crew");
      let link = copy;
      if (linked === "the folder") {
        writeFileSync(join(outside, ".agents-crew-runtime"), "");
        mkdirSync(t.dest);
      } else {
        mkdirSync(copy, { recursive: true });
        link = join(copy, ".agents-crew-runtime");
      }
      symlinkSync(outside, link, "junction");
      const run = (...args) => spawnSync(process.execPath, [script, "--dest", t.dest, ...args], { env: t.env, encoding: "utf8" });

      const update = run();
      assert.equal(update.status, 1);
      assert.match(update.stderr, /is a link, or was not made by this installer/);
      assert.ok(!existsSync(join(t.dest, "skills")), "refused before the first write");

      const gone = run("--uninstall");
      assert.equal(gone.status, 0, gone.stderr);
      assert.match(gone.stdout, /^kept /m);
      assert.ok(lstatSync(link).isSymbolicLink());
      assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "keep");
    } finally {
      rmSync(t.base, { recursive: true, force: true });
    }
  });
}

test("a path that would break out of the quoted command is refused before any write", () => {
  const t = setup();
  try {
    const script = temporarySource(t.base);
    // Windows file names cannot hold a double quote or a line break.
    const names = ["a$(x)", "a`x`", "a\u201cb", ...(process.platform === "win32" ? [] : ['a"b', "a\nb", "a\\b"])];
    for (const name of names) {
      const dest = join(t.base, name);
      const r = spawnSync(process.execPath, [script, "--dest", dest], { env: t.env, encoding: "utf8" });
      assert.equal(r.status, 1, name);
      assert.match(r.stderr, /cannot write .* into the commands/, name);
      assert.ok(!existsSync(dest), name);
    }
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

const runScript = (t, script, ...args) => spawnSync(process.execPath, [script, ...args], { env: t.env, encoding: "utf8" });

// Every file under dir, as "a/b.mjs".
const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => join(e.parentPath ?? e.path, e.name).slice(dir.length + 1).replaceAll("\\", "/"))
  .sort();

test("run from the copy, with the target written through a linked folder, the copy is kept", () => {
  const t = setup();
  try {
    const script = temporarySource(t.base);
    const home = join(t.base, "home");
    const dest = join(home, "dest");
    assert.equal(runScript(t, script, "--dest", dest).status, 0);
    symlinkSync(home, join(t.base, "via"), "junction");

    const own = join(dest, "agents-crew", "scripts", "install-opencode.mjs");
    const r = runScript(t, own, "--dest", join(t.base, "via", "dest"));
    assert.equal(r.status, 0, r.stderr);
    const todo = runScript(t, scriptOfTodoCommand(dest), "--help");
    assert.equal(todo.status, 0, todo.stderr);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("a copy that comes out incomplete leaves the install as it was", () => {
  const t = setup();
  try {
    const script = temporarySource(t.base);
    assert.equal(runScript(t, script, "--dest", t.dest).status, 0);
    const before = files(t.dest);
    rmSync(join(t.base, "source", "scripts", "crew-todo.mjs"));
    const r = runScript(t, script, "--dest", t.dest);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /crew-todo\.mjs/);
    assert.deepEqual(files(t.dest), before);
    assert.deepEqual(readdirSync(t.dest).sort(), ["agents", "agents-crew", "commands"]);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

// [what is a link, its path under the target ("" for the target itself)]
const LINKS = [
  ["the skills folder", "skills"],
  ["the agents folder", "agents"],
  ["the commands folder", "commands"],
  ["skills/agents-crew", "skills/agents-crew"],
  ["agents/agents-crew", "agents/agents-crew"],
  ["commands/agents-crew", "commands/agents-crew"],
  ["a project folder itself", ""],
];
for (const [what, path] of LINKS) {
  test(`${what} is a link: install and uninstall refuse it and change nothing`, () => {
    const t = setup();
    try {
      // What the link leads to looks like something the installer would delete or overwrite.
      const outside = join(t.base, "outside");
      for (const file of ["agents-crew/keep.txt", "keep.txt", "crew-legend.md", "crew-pedant.md",
        "skills/agents-crew/keep.txt", "agents/agents-crew/crew-legend.md", "commands/agents-crew/keep.md"]) {
        mkdirSync(dirname(join(outside, file)), { recursive: true });
        writeFileSync(join(outside, file), "keep");
      }
      const link = join(t.dest, path);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(outside, link, "junction");
      const before = files(outside);
      const beside = path ? readdirSync(t.dest) : null;
      for (const args of [[], ["--uninstall"]]) {
        const r = t.run("--dest", t.dest, ...args);
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.stderr, /is a link/);
        assert.ok(r.stderr.includes(link), r.stderr);
        assert.deepEqual(files(outside), before);
        for (const file of before) assert.equal(readFileSync(join(outside, file), "utf8"), "keep", file);
        if (beside) assert.deepEqual(readdirSync(t.dest), beside, "nothing else was written");
      }
    } finally {
      rmSync(t.base, { recursive: true, force: true });
    }
  });
}

test("the global config folder may be a link", () => {
  const t = setup();
  try {
    const real = join(t.base, "dotfiles");
    mkdirSync(real);
    mkdirSync(join(t.base, "cfg"));
    symlinkSync(real, join(t.base, "cfg", "opencode"), "junction");
    const env = { ...t.env, XDG_CONFIG_HOME: join(t.base, "cfg") };
    for (const args of [["--global"], ["--global", "--uninstall"]]) {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    }
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("a linked agent file is replaced, not written through", (context) => {
  const t = setup();
  try {
    const outside = join(t.base, "outside");
    mkdirSync(outside);
    mkdirSync(t.agentsDir, { recursive: true });
    const hard = join(outside, "hard.md");
    writeFileSync(hard, "keep");
    linkSync(hard, join(t.agentsDir, "crew-legend.md"));
    const soft = join(outside, "soft.md");
    writeFileSync(soft, "keep");
    try {
      symlinkSync(soft, join(t.agentsDir, "crew-scout.md"), "file");
    } catch (error) {
      context.diagnostic(`no file symlinks on this machine (${error.code}): only the hard link is checked`);
    }
    const r = t.run("--dest", t.dest);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(hard, "utf8"), "keep");
    assert.equal(readFileSync(soft, "utf8"), "keep");
    assert.match(readFileSync(join(t.agentsDir, "crew-scout.md"), "utf8"), /SCOUT OVERRIDE/);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("the copies hold every plugin file and nothing from .env files or other strays", () => {
  const t = setup();
  try {
    const script = temporarySource(t.base);
    const source = join(t.base, "source");
    cpSync(join(ROOT, "skills"), join(source, "skills"), { recursive: true });
    const strays = ["scripts/.env", "scripts/lib/.env.local", "skills/crew-orchestrator/.env", "scripts/dump.sqlite", "scripts/key.pem"];
    for (const file of strays) writeFileSync(join(source, file), "secret");
    const r = runScript(t, script, "--dest", t.dest);
    assert.equal(r.status, 0, r.stderr);

    const copy = join(t.dest, "agents-crew");
    for (const name of ["scripts", "agents", "commands", "skills"]) {
      const wanted = files(join(ROOT, name)).filter((f) => !/(^|\/)\./.test(f));
      const got = files(join(copy, name));
      assert.deepEqual(wanted.filter((f) => !got.includes(f)), [], `${name}: missing in the copy`);
    }
    const all = files(t.dest);
    assert.deepEqual(all.filter((f) => /\.env|dump\.sqlite|key\.pem/.test(f)), []);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("a damaged record of install targets is kept aside, with a warning", () => {
  const t = setup();
  try {
    const record = join(t.log, "opencode-installs.json");
    const damaged = '{"targets":[{"dest":"/somewhere/else"}';
    writeFileSync(record, damaged);

    // What `crew update` reads: it must not pass for "no targets" without a word.
    const read = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import(${JSON.stringify(pathToFileURL(SCRIPT).href)}).then((m) => console.log(m.readInstallTargets().length))`], { env: t.env, encoding: "utf8" });
    assert.match(read.stderr, /opencode-installs\.json is damaged/);
    assert.equal(readFileSync(record, "utf8"), damaged, "reading changes nothing");

    const r = t.run("--dest", t.dest, "--only", "skills");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /is damaged.*opencode-installs\.damaged-\d+\.json.*install.*again/s);
    const aside = readdirSync(t.log).filter((f) => /^opencode-installs\.damaged-\d+\.json$/.test(f));
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(join(t.log, aside[0]), "utf8"), damaged);
    assert.deepEqual(JSON.parse(readFileSync(record, "utf8")).targets.map((x) => x.dest), [t.dest]);
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("a damaged agents.json installs nothing, so that no disabled agent comes back", () => {
  const t = setup();
  try {
    assert.equal(t.run("--dest", t.dest).status, 0);
    const before = files(t.dest);
    writeFileSync(join(t.log, "agents.json"), '{"disabled":["crew-pedant"]');
    const r = t.run("--dest", t.dest);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /agents\.json cannot be read/);
    assert.deepEqual(files(t.dest), before);
    assert.equal(t.run("--dest", t.dest, "--uninstall").status, 0, "uninstall still works");
  } finally {
    rmSync(t.base, { recursive: true, force: true });
  }
});

test("validate refuses frontmatter a strict YAML parser rejects", () => {
  const base = mkdtempSync(join(tmpdir(), "crew-fm-"));
  try {
    mkdirSync(join(base, "scripts"));
    mkdirSync(join(base, "commands"));
    copyFileSync(join(dirname(SCRIPT), "validate.mjs"), join(base, "scripts", "validate.mjs"));
    const command = (name, hint) => writeFileSync(join(base, "commands", `${name}.md`), `---\ndescription: d\nargument-hint: ${hint}\n---\nx\n`);
    const bad = { a: "[--since ISO] [--repo PATH]", b: "[list [--all] | show]", c: '"[x]" y', d: '"open', e: "x: y # c" };
    const good = { f: "[--json]", g: "[add <text> | done <id>] # c", h: '"[a] [b]" # c', i: "[screen or idea]", j: "plain # c: d" };
    for (const [name, hint] of Object.entries({ ...bad, ...good })) command(name, hint);
    const r = spawnSync(process.execPath, [join(base, "scripts", "validate.mjs")], { encoding: "utf8" });
    const flagged = [...`${r.stdout}${r.stderr}`.matchAll(/commands\/(\w)\.md: "argument-hint"/g)].map((m) => m[1]);
    assert.deepEqual(flagged.sort(), Object.keys(bad));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a clone in the skills or commands folder is never deleted", () => {
  for (const kind of ["skills", "commands"]) {
    const t = setup();
    try {
      const clone = join(t.dest, kind, "agents-crew");
      mkdirSync(join(clone, ".git"), { recursive: true });
      writeFileSync(join(clone, "mine.txt"), "keep");
      for (const args of [[], ["--uninstall"]]) {
        const r = t.run("--dest", t.dest, ...args);
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.stderr, /\.git/);
        assert.equal(readFileSync(join(clone, "mine.txt"), "utf8"), "keep");
      }
    } finally {
      rmSync(t.base, { recursive: true, force: true });
    }
  }
});
