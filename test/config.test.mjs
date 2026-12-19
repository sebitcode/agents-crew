// Route overrides: merge, validation, gate hint, session-start status, crew-config and status CLIs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { HOOKS, REPO, crewEnv, repoUrl, rmTemp, runHook, tempDir } from "./helpers.mjs";

const { loadConfig, routeInfo } = await import(repoUrl("scripts/hooks/lib.mjs"));

const root = tempDir("crew-config-");
after(() => rmTemp(root));
let n = 0;
// Fresh logDir (user config) and repo dir; returns paths.
function setup({ user, repo } = {}) {
  const logDir = join(root, `log${n}`);
  const repoDir = join(root, `repo${n++}`);
  const sub = join(repoDir, "a", "b");
  mkdirSync(logDir, { recursive: true });
  mkdirSync(sub, { recursive: true });
  if (user !== undefined) writeFileSync(join(logDir, "config.json"), typeof user === "string" ? user : JSON.stringify(user));
  if (repo !== undefined) writeFileSync(join(repoDir, ".agents-crew.json"), typeof repo === "string" ? repo : JSON.stringify(repo));
  return { logDir, repoDir, sub };
}
function withLogDir(dir, fn) {
  const prev = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = dir;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = prev;
  }
}

test("no files: defaults, no sources", () => {
  const { logDir, repoDir } = setup();
  const r = withLogDir(logDir, () => routeInfo(repoDir));
  assert.equal(r.routeSource.get("crew-builder"), "default");
  assert.deepEqual(r.config.sources, []);
});

test("merge precedence: defaults < user < repo, per field", () => {
  const { logDir, sub } = setup({
    user: { routes: { "crew-builder": { tier: "deep", effort: "low" } }, models: { fast: "sonnet" } },
    repo: { routes: { "crew-builder": { effort: "max" } }, models: { fast: "opus" } },
  });
  const r = withLogDir(logDir, () => routeInfo(sub)); // repo file found by walking up
  const b = r.routes.get("crew-builder");
  assert.equal(b.tier, "deep"); // user
  assert.equal(b.effort, "max"); // repo
  assert.equal(r.routeSource.get("crew-builder"), "repo");
  assert.equal(r.tierModel.get("fast"), "opus");
  assert.equal(r.tierModel.get("deep"), "opus");
  assert.equal(r.routeSource.get("crew-scout"), "default");
  assert.equal(r.config.sources.length, 2);
});

test("invalid entries are skipped with warnings", () => {
  const { logDir, repoDir } = setup({
    user: {
      routes: {
        "crew-ghost": { tier: "fast" },
        "crew-builder": { tier: "huge", effort: "high" },
        "crew-tester": { effort: "turbo" },
      },
      models: { fast: "gpt", mega: "opus", deep: "haiku" },
    },
  });
  const cfg = withLogDir(logDir, () => loadConfig(repoDir));
  assert.equal(cfg.routes.get("crew-ghost"), undefined);
  assert.equal(cfg.routes.get("crew-builder").tier, undefined);
  assert.equal(cfg.routes.get("crew-builder").effort, "high");
  assert.equal(cfg.routes.get("crew-tester"), undefined);
  assert.equal(cfg.models.get("fast"), undefined);
  assert.equal(cfg.models.get("deep"), "haiku");
  assert.equal(cfg.warnings.length, 5);
  assert.equal(cfg.count, 2);
});

test("bad JSON gives a warning, no crash", () => {
  const { logDir, repoDir } = setup({ user: "{ nope", repo: "[1,2]" });
  const r = withLogDir(logDir, () => routeInfo(repoDir));
  assert.equal(r.config.warnings.length, 2);
  assert.equal(r.routeSource.get("crew-builder"), "default");
});

test("gate hint uses the override", () => {
  const { logDir, repoDir } = setup({ user: { routes: { "crew-builder": { tier: "deep", effort: "high" } } } });
  const r = runHook(
    "dispatch-gate.mjs",
    { hook_event_name: "PreToolUse", tool_name: "Agent", cwd: repoDir, tool_input: { subagent_type: "agents-crew:crew-builder", description: "x" } },
    crewEnv(logDir),
  );
  const reason = r.json.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /Default: deep\/high = model opus, effort high/);
});

test("session-start shows Config line and lead context line", () => {
  const { logDir, repoDir } = setup({ repo: { routes: { "crew-docs": { effort: "medium" } } } });
  const r = runHook("session-start.mjs", { hook_event_name: "SessionStart", source: "startup", session_id: "t1", cwd: repoDir }, crewEnv(logDir));
  assert.match(r.json.systemMessage, /Config:  .*\.agents-crew\.json \(1 overrides\)/);
  assert.match(r.json.hookSpecificOutput.additionalContext, /Route overrides: .*\.agents-crew\.json\. Use these defaults over routing\.md\./);
  assert.match(r.json.hookSpecificOutput.additionalContext, /crew-docs \| fast\/medium/);
});

test("crew-config.mjs --json", () => {
  const { logDir, repoDir } = setup({ repo: { routes: { "crew-docs": { tier: "balanced" } }, models: { balanced: "haiku" } } });
  const r = spawnSync(process.execPath, [join(REPO, "scripts", "crew-config.mjs"), "--json"], { cwd: repoDir, env: crewEnv(logDir), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  const docs = j.routes.find((x) => x.role === "crew-docs");
  assert.deepEqual(docs, { role: "crew-docs", tier: "balanced", effort: "low", model: "haiku", source: "repo" });
  assert.equal(j.sources.length, 1);
  assert.equal(j.overrides, 2);
  assert.deepEqual(j.warnings, []);
});

test("dashboard status.mjs prints not started in an empty dir", () => {
  const { logDir } = setup();
  const env = crewEnv(logDir, { AGENTS_CREW_UI: "on" });
  const r = spawnSync(process.execPath, [join(HOOKS, "..", "dashboard", "status.mjs")], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not started|unsupported/);
  const off = spawnSync(process.execPath, [join(HOOKS, "..", "dashboard", "status.mjs")], { env: crewEnv(logDir), encoding: "utf8" });
  assert.match(off.stdout, /off/);
});

test("budget: valid values load, warn_at defaults to 0.8 once a budget is set", () => {
  const { logDir, repoDir } = setup({ user: { budget: { session_usd: 5, daily_usd: 20 } } });
  const cfg = withLogDir(logDir, () => loadConfig(repoDir));
  assert.deepEqual(cfg.budget, { session_usd: 5, daily_usd: 20, warn_at: 0.8 });
  assert.deepEqual(cfg.warnings, []);
});

test("budget: none configured gives an empty object", () => {
  const { logDir, repoDir } = setup({ user: {} });
  assert.deepEqual(withLogDir(logDir, () => loadConfig(repoDir)).budget, {});
});

test("budget: repo file wins per field over the user file", () => {
  const { logDir, repoDir } = setup({ user: { budget: { session_usd: 5, daily_usd: 20 } }, repo: { budget: { session_usd: 2, warn_at: 0.5 } } });
  const cfg = withLogDir(logDir, () => loadConfig(repoDir));
  assert.deepEqual(cfg.budget, { session_usd: 2, daily_usd: 20, warn_at: 0.5 });
});

test("budget: invalid values warn and are skipped", () => {
  const bad = { session_usd: "5", daily_usd: -3, warn_at: 1.5, extra: 1 };
  const { logDir, repoDir } = setup({ user: { budget: bad } });
  const cfg = withLogDir(logDir, () => loadConfig(repoDir));
  assert.deepEqual(cfg.budget, {});
  assert.equal(cfg.warnings.length, 4);
  for (const k of ["session_usd", "daily_usd", "warn_at", "extra"]) assert.ok(cfg.warnings.some((w) => w.includes("budget." + k)), k);
  for (const v of [0, NaN, Infinity, true, null]) {
    const { logDir: l, repoDir: r } = setup({ user: { budget: { session_usd: v } } });
    const c = withLogDir(l, () => loadConfig(r));
    assert.equal(c.budget.session_usd, undefined, String(v));
    assert.equal(c.warnings.length, 1, String(v));
  }
});

test("budget: non-object is ignored with a warning", () => {
  const { logDir, repoDir } = setup({ user: { budget: 5 } });
  const cfg = withLogDir(logDir, () => loadConfig(repoDir));
  assert.deepEqual(cfg.budget, {});
  assert.match(cfg.warnings[0], /budget must be an object/);
});
