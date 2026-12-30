import "./account-home.mjs"; // first: a temp home folder for this run and its children
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
