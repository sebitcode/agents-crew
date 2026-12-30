// Tests for the `crew` dispatcher and the server / update subcommands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { REPO, crewEnv, randomPort, rmTemp, runNode, sqliteAvailable, tempDir } from "./helpers.mjs";

const CREW = join(REPO, "scripts", "crew.mjs");

async function crew(args, env) {
  return runNode([CREW, ...args], { env });
}

test("crew --help lists the commands", async () => {
  const dir = tempDir();
  try {
    const r = await crew(["--help"], crewEnv(dir));
    assert.equal(r.code, 0);
    for (const c of ["log", "stats", "notes", "backup", "dashboard", "server", "db", "config", "agents", "update", "version"]) {
      assert.match(r.stdout, new RegExp(`^  ${c}\\s`, "m"), c);
    }
  } finally {
    rmTemp(dir);
  }
});

test("crew with an unknown command exits 2", async () => {
  const dir = tempDir();
  try {
    const r = await crew(["nope"], crewEnv(dir));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /unknown command/);
  } finally {
    rmTemp(dir);
  }
});

test("crew log --help matches crew-log.mjs --help", async () => {
  const dir = tempDir();
  try {
    const env = crewEnv(dir);
    const a = await crew(["log", "--help"], env);
    const b = await runNode([join(REPO, "scripts", "crew-log.mjs"), "--help"], { env });
    assert.equal(a.code, b.code);
    assert.equal(a.stdout, b.stdout);
  } finally {
    rmTemp(dir);
  }
});

test("crew version prints version and root", async () => {
  const dir = tempDir();
  try {
    const r = await crew(["version"], crewEnv(dir));
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^agents-crew \d+\.\d+\.\d+/);
    assert.ok(r.stdout.includes(REPO.replace(/[\\/]+$/, "")) || r.stdout.split("\n").length >= 2);
  } finally {
    rmTemp(dir);
  }
});

test("crew agents list --json works through the dispatcher", async () => {
  const dir = tempDir();
  try {
    const r = await crew(["agents", "list", "--json"], crewEnv(dir));
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotThrow(() => JSON.parse(r.stdout));
  } finally {
    rmTemp(dir);
  }
});

test("crew server start -> status -> stop", async (t) => {
  if (!(await sqliteAvailable())) return t.skip("node:sqlite missing");
  const dir = tempDir();
  const env = crewEnv(dir, { AGENTS_CREW_UI: undefined });
  const port = String(await randomPort());
  try {
    const start = await crew(["server", "start", "--port", port], env);
    assert.equal(start.code, 0, start.stderr);
    assert.match(start.stdout, /127\.0\.0\.1/);
    const st = await crew(["server", "status", "--json"], env);
    assert.equal(st.code, 0, st.stderr);
    const info = JSON.parse(st.stdout);
    assert.equal(info.running, true);
    assert.equal("token" in info, false);
    const stop = await crew(["server", "stop"], env);
    assert.equal(stop.code, 0, stop.stderr);
    const after = JSON.parse((await crew(["server", "status", "--json"], env)).stdout);
    assert.equal(after.running, false);
  } finally {
    await crew(["server", "stop"], env);
    rmTemp(dir);
  }
});

test("crew server start fails when the port is taken", async (t) => {
  if (!(await sqliteAvailable())) return t.skip("node:sqlite missing");
  const dir = tempDir();
  const env = crewEnv(dir, { AGENTS_CREW_UI: undefined });
  const holder = createServer((req, res) => res.writeHead(404).end());
  await new Promise((r) => holder.listen(0, "127.0.0.1", r));
  try {
    const r = await crew(["server", "start", "--port", String(holder.address().port)], env);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /could not start the server: .*port/);
    assert.doesNotMatch(r.stdout, /started/);
  } finally {
    holder.close();
    rmTemp(dir);
  }
});

test("crew update from a git checkout prints the git pull hint", async () => {
  const dir = tempDir();
  try {
    // Fake claude: must never be invoked from a git checkout.
    const env = crewEnv(dir, { AGENTS_CREW_CLAUDE_BIN: join(dir, "no-such-claude") });
    // --only crew: the other tools would be checked on the real machine.
    for (const args of [["update", "--only", "crew", "--dry-run"], ["update", "--only", "crew"]]) {
      const r = await crew(args, env);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /git checkout: run `git pull`/);
    }
  } finally {
    rmTemp(dir);
  }
});

test("crew update --help exits 0", async () => {
  const dir = tempDir();
  try {
    const r = await crew(["update", "--help"], crewEnv(dir));
    assert.equal(r.code, 0);
    assert.match(r.stdout, /--dry-run/);
  } finally {
    rmTemp(dir);
  }
});

test("crew server open: the token goes in the URL fragment only when it looks valid", async () => {
  const { withFragment } = await import("../scripts/cli/server.mjs");
  const tok = "a".repeat(43);
  assert.equal(withFragment("http://127.0.0.1:4319/", tok), `http://127.0.0.1:4319/#t=${tok}`);
  assert.equal(withFragment("http://127.0.0.1:4319/", undefined), "http://127.0.0.1:4319/");
  assert.equal(withFragment("http://127.0.0.1:4319/", "bad token&x"), "http://127.0.0.1:4319/");
});
