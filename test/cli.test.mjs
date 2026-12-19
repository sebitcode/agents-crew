// CLI tests: formatters, flag handling and formatted output of crew-stats / crew-log.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO, repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const { fmtDuration, fmtTokens } = await import(repoUrl("scripts/lib/format.mjs"));
const hasSqlite = await sqliteAvailable();

test("fmtTokens", () => {
  assert.equal(fmtTokens(950), "950");
  assert.equal(fmtTokens(12345), "12.3k");
  assert.equal(fmtTokens(169652111), "169.7M");
  assert.equal(fmtTokens(2.1e9), "2.1B");
  assert.equal(fmtTokens(null), "–");
  assert.equal(fmtTokens(0), "–");
});

test("fmtDuration", () => {
  assert.equal(fmtDuration(45000), "45s");
  assert.equal(fmtDuration(730000), "12m10s");
  assert.equal(fmtDuration(93094000), "25h51m");
  assert.equal(fmtDuration(2 * 86400000 + 3 * 3600000), "2d3h");
  assert.equal(fmtDuration(null), "–");
});

const dir = tempDir("crew-cli-");
const now = Date.now();
const ev = (ms, o) => JSON.stringify({ ts: new Date(now - ms).toISOString(), session_id: "S1", ...o });
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, "log.jsonl"),
  [
    ev(60000, { event: "dispatch", cwd: "/r/a", tool_use_id: "t1", role: "crew-scout", model: "haiku", effort: "low", task: "find x" }),
    ev(50000, { event: "launched", tool_use_id: "t1", agent_id: "a1", resolved_model: "claude-haiku-x" }),
    ev(40000, { event: "done", tool_use_id: "t1", agent_id: "a1", duration_ms: 730000, tokens: 12345678 }),
  ].join("\n") + "\n",
);

const run = (script, ...args) =>
  spawnSync(process.execPath, [join(REPO, "scripts", script), ...args], {
    encoding: "utf8",
    env: { ...process.env, AGENTS_CREW_LOG_DIR: dir },
  });

test("crew-log flags", () => {
  let r = run("crew-log.mjs", "--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /AGENTS_CREW_LOG_DIR/);
  r = run("crew-log.mjs", "--x");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option: --x/);
  for (const bad of ["abc", "0", "-1"]) {
    r = run("crew-log.mjs", "--sessions", bad);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /invalid --sessions \(positive integer\)/);
  }
  r = run("crew-log.mjs");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /12\.3M/);
  assert.match(r.stdout, /12m10s/);
});

test("crew-stats flags and output", { skip: !hasSqlite && "node:sqlite unavailable" }, () => {
  let r = run("crew-stats.mjs", "--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Node 22\.13\+/);
  r = run("crew-stats.mjs", "-h");
  assert.equal(r.status, 0);
  r = run("crew-stats.mjs", "--x");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option: --x/);
  r = run("crew-stats.mjs", "--since", "garbage");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /invalid --since \(use ISO date/);
  r = run("crew-stats.mjs");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /12\.3M/);
});

test.after(() => rmTemp(dir));
