// Tests for scripts/cli/{db,config,agents}.mjs, run in-process.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const logDir = tempDir("crew-cli-log-");
const claudeDir = tempDir("crew-cli-claude-");
const cwdDir = tempDir("crew-cli-cwd-");
process.env.AGENTS_CREW_LOG_DIR = logDir;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
const hasSqlite = await sqliteAvailable();

const db = await import(repoUrl("scripts/cli/db.mjs"));
const config = await import(repoUrl("scripts/cli/config.mjs"));
const agents = await import(repoUrl("scripts/cli/agents.mjs"));

async function capture(fn) {
  const o = process.stdout.write;
  const e = process.stderr.write;
  let stdout = "";
  let stderr = "";
  process.stdout.write = (c) => ((stdout += String(c)), true);
  process.stderr.write = (c) => ((stderr += String(c)), true);
  try {
    const code = await fn();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

after(() => {
  rmTemp(logDir);
  rmTemp(claudeDir);
  rmTemp(cwdDir);
});

describe("crew db", { skip: !hasSqlite && "node:sqlite unavailable" }, () => {
  test("info on a fresh DB", async () => {
    const r = await capture(() => db.run(["info", "--json"]));
    assert.equal(r.code, 0);
    const info = JSON.parse(r.stdout);
    assert.ok(Array.isArray(info.tables));
  });

  test("reset without --yes in a non-TTY exits 1", async () => {
    const was = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      const r = await capture(() => db.run(["reset"]));
      assert.equal(r.code, 1);
      assert.match(r.stderr, /crew db: .*--yes/);
    } finally {
      process.stdin.isTTY = was;
    }
  });

  test("reset --yes exits 0", async () => {
    const r = await capture(() => db.run(["reset", "--yes"]));
    assert.equal(r.code, 0);
    assert.match(r.stdout, /after:/);
    assert.match(r.stdout, /backup: .*db-backups/);
  });

  test("reset --include-notes needs a terminal, also with --yes", async () => {
    const was = process.stdin.isTTY;
    try {
      process.stdin.isTTY = false;
      for (const args of [["reset", "--include-notes"], ["reset", "--include-notes", "--yes"]]) {
        const r = await capture(() => db.run(args));
        assert.equal(r.code, 1);
        assert.match(r.stderr, /your own terminal/);
        assert.doesNotMatch(r.stderr, /--yes/);
        assert.equal(r.stdout, "");
      }
      process.stdin.isTTY = true;
      assert.equal((await capture(() => db.run(["reset", "--include-notes", "--yes"]))).code, 0);
    } finally {
      process.stdin.isTTY = was;
    }
  });

  test("unknown subcommand exits 2", async () => {
    assert.equal((await capture(() => db.run(["nope"]))).code, 2);
  });
});

describe("crew config", () => {
  let prev;
  before(() => {
    prev = process.cwd();
    process.chdir(cwdDir);
  });
  after(() => process.chdir(prev));

  test("set then get", async () => {
    assert.equal((await capture(() => config.run(["set", "budget.daily_usd", "5"]))).code, 0);
    const r = await capture(() => config.run(["get", "budget.daily_usd"]));
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout), 5);
  });

  test("invalid value exits 1", async () => {
    const r = await capture(() => config.run(["set", "budget.warn_at", "2"]));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^crew config: /);
  });

  test("get missing key exits 1", async () => {
    assert.equal((await capture(() => config.run(["get", "no.such.key"]))).code, 1);
  });

  test("unknown subcommand exits 2", async () => {
    assert.equal((await capture(() => config.run(["nope"]))).code, 2);
  });
});

describe("crew agents", () => {
  test("add then list --json", async () => {
    const add = await capture(() => agents.run(["add", "crew-foo", "--description", "Foo"]));
    assert.equal(add.code, 0, add.stderr);
    assert.match(add.stdout, /Takes effect in the next chat\./);
    const r = await capture(() => agents.run(["list", "--json"]));
    assert.equal(r.code, 0);
    assert.ok(JSON.parse(r.stdout).some((a) => a.id === "crew-foo"));
  });

  test("list names a file with a mistake and a damaged agents.json", async () => {
    const { readFileSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = process.env.AGENTS_CREW_LOG_DIR;
    assert.equal((await capture(() => agents.run(["add", "crew-broken", "--description", "Foo"]))).code, 0);
    writeFileSync(join(dir, "agents", "crew-broken.md"), "no frontmatter");
    const list = await capture(() => agents.run(["list"]));
    assert.match(list.stdout + list.stderr, /crew-broken has a mistake and is not used: Agent file must start/);
    rmSync(join(dir, "agents", "crew-broken.md"));
    const state = join(dir, "agents.json");
    let before = null;
    try {
      before = readFileSync(state, "utf8");
    } catch {}
    writeFileSync(state, "{not json");
    const r = await capture(() => agents.run(["list", "--json"]));
    if (before === null) rmSync(state);
    else writeFileSync(state, before);
    assert.equal(r.code, 0);
    JSON.parse(r.stdout);
    assert.match(r.stderr, /agents\.json/);
  });

  test("disable crew-builder is protected, --force works", async () => {
    const r = await capture(() => agents.run(["disable", "crew-builder"]));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^crew agents: /);
    assert.equal((await capture(() => agents.run(["disable", "crew-builder", "--force"]))).code, 0);
    assert.equal((await capture(() => agents.run(["enable", "crew-builder"]))).code, 0);
  });

  test("unknown subcommand exits 2; help exits 0", async () => {
    assert.equal((await capture(() => agents.run(["nope"]))).code, 2);
    assert.equal((await capture(() => agents.run(["--help"]))).code, 0);
  });
});
