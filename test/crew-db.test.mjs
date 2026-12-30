import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { crewEnv, repoUrl, rmTemp, runHook, runNode, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS_SQLITE = await sqliteAvailable();

const MIN = 60_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const line = (o) => JSON.stringify(o) + "\n";

// Fixture events. Times are relative to now so the 6h stale cut and the 30d daily window hold.
function fixture() {
  return [
    { ts: ago(60 * MIN), event: "dispatch", session_id: "S1", cwd: "/r/a", tool_use_id: "t1", role: "crew-scout", model: "haiku", effort: "low", task: "find x" },
    { ts: ago(59 * MIN), event: "launched", session_id: "S1", tool_use_id: "t1", agent_id: "a1", resolved_model: "claude-haiku-x" },
    { ts: ago(58 * MIN), event: "done", session_id: "S1", tool_use_id: "t1", agent_id: "a1", resolved_model: "claude-haiku-x", duration_ms: 5000, tokens: 1000 },
    { ts: ago(50 * MIN), event: "dispatch", session_id: "S1", cwd: "/r/a", tool_use_id: "t2", role: "crew-builder", model: "sonnet", effort: "medium", task: "build y" },
    { ts: ago(49 * MIN), event: "launched", session_id: "S1", tool_use_id: "t2", agent_id: "a2", resolved_model: "claude-sonnet-x" },
    { ts: ago(48 * MIN), event: "done", session_id: "S1", agent_id: "a2", duration_ms: 20000, tokens: 5000 }, // no tool_use_id: via agent_map
    { ts: ago(40 * MIN), event: "blocked", session_id: "S2", cwd: "/r/b", role: "crew-scout", model: null, effort: "low", reason: "missing model", task: "blocked one" },
    { ts: ago(30 * MIN), event: "dispatch", session_id: "S2", cwd: "/r/b", tool_use_id: "t4", role: "crew-builder", model: "sonnet", effort: "medium", task: "still running" },
    { ts: ago(8 * 3600_000), event: "dispatch", session_id: "S2", cwd: "/r/b", tool_use_id: "t5", role: "crew-reviewer", model: "opus", effort: "high", task: "old and never finished" },
    { ts: ago(20 * MIN), event: "leak", session_id: "S3", role: "crew-builder", tasks: ["x"] },
  ];
}

// One dispatch to be split across the partial-line boundary.
const PARTIAL = { ts: ago(10 * MIN), event: "dispatch", session_id: "S2", cwd: "/r/b", tool_use_id: "t6", role: "crew-docs", model: "haiku", effort: "low", task: "partial" };

test("crew-db", async (t) => {
  if (!HAS_SQLITE) {
    t.skip("node:sqlite unavailable (needs Node 22.13+)");
    return;
  }
  const db = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const dirs = [];
  const open = [];
  const mk = async () => {
    const dir = tempDir("crew-db-");
    dirs.push(dir);
    const file = join(dir, "crew.db");
    const d = await db.openDb(file);
    open.push(d);
    return { dir, file, d, log: join(dir, "log.jsonl") };
  };
  t.after(() => {
    for (const d of open) {
      try {
        d.close();
      } catch {}
    }
    for (const dir of dirs) rmTemp(dir);
  });

  await t.test("normalizeSince accepts offsets and rejects garbage", () => {
    assert.equal(db.normalizeSince(undefined), undefined);
    assert.equal(db.normalizeSince(null), undefined);
    assert.equal(db.normalizeSince(""), undefined);
    assert.equal(db.normalizeSince("2025-01-01T00:00:00+02:00"), "2024-12-31T22:00:00.000Z");
    assert.equal(db.normalizeSince("2025-01-01T00:00:00Z"), "2025-01-01T00:00:00.000Z");
    assert.equal(db.normalizeSince("2025-01-01"), "2025-01-01T00:00:00.000Z");
    assert.throws(() => db.normalizeSince("nope"), { name: "RangeError", message: "invalid since" });
    assert.throws(() => db.normalizeSince("2025-13-45"), RangeError);
  });

  await t.test("ingest counts, idempotence and partial last line", async () => {
    const { d, log } = await mk();
    // Missing log: nothing, no throw.
    assert.deepEqual(db.ingest(d, log), { added: 0, updated: 0 });

    writeFileSync(log, fixture().map(line).join(""));
    const whole = line(PARTIAL);
    appendFileSync(log, whole.slice(0, 40)); // cut mid-line, no newline
    const first = db.ingest(d, log);
    assert.equal(first.added, 5); // t1 t2 blocked t4 t5; done/launched update; leak ignored
    assert.ok(first.updated >= 3);
    assert.equal(db.summary(d).dispatches, 5);

    // Second ingest: nothing new, even though a partial tail exists.
    assert.deepEqual(db.ingest(d, log), { added: 0, updated: 0 });
    assert.equal(db.summary(d).dispatches, 5);

    // The partial line completes: ingested exactly once.
    appendFileSync(log, whole.slice(40));
    assert.equal(db.ingest(d, log).added, 1);
    assert.equal(db.summary(d).dispatches, 6);
    assert.deepEqual(db.ingest(d, log), { added: 0, updated: 0 });
    assert.equal(db.dispatches(d).filter((r) => r.id === "t6").length, 1);
  });

  await t.test("ignores leak events and garbage lines", async () => {
    const { d, log } = await mk();
    writeFileSync(log, line({ ts: ago(MIN), event: "leak", session_id: "S3", role: "crew-builder" }) + "not json\n[1,2]\n\n" + line({ ts: ago(MIN), event: "mystery" }));
    assert.deepEqual(db.ingest(d, log), { added: 0, updated: 0 });
    assert.equal(db.summary(d).dispatches, 0);
    assert.equal(db.dispatches(d).length, 0);
    assert.equal(db.sessions(d).length, 0); // a leak-only session has no dispatches
  });

  await t.test("rotation to log.1.jsonl loses nothing", async () => {
    const { dir, d, log } = await mk();
    const ev = (id, mins) => ({ ts: ago(mins * MIN), event: "dispatch", session_id: "R", cwd: "/r/r", tool_use_id: id, role: "crew-scout", model: "haiku", effort: "low", task: id });
    writeFileSync(log, [ev("r1", 30), ev("r2", 29)].map(line).join(""));
    assert.equal(db.ingest(d, log).added, 2);
    // Written to the old file but not yet ingested, then rotated; new file has other events.
    appendFileSync(log, line(ev("r3", 28)));
    renameSync(log, join(dir, "log.1.jsonl"));
    writeFileSync(log, [ev("r4", 27), ev("r5", 26), ev("r6", 25), ev("r7", 24)].map(line).join(""));
    assert.equal(db.ingest(d, log).added, 5); // r3 from log.1 + r4..r7
    const ids = db.dispatches(d).map((r) => r.id).sort();
    assert.deepEqual(ids, ["r1", "r2", "r3", "r4", "r5", "r6", "r7"]);
    assert.deepEqual(db.ingest(d, log), { added: 0, updated: 0 });
  });

  // Shared fixture DB for the query tests.
  const fx = await mk();
  writeFileSync(fx.log, fixture().map(line).join(""));
  db.ingest(fx.d, fx.log);

  await t.test("summary", () => {
    assert.deepEqual(db.summary(fx.d), {
      sessions: 2, dispatches: 5, done: 2, blocked: 1, running: 1, stale: 1, not_started: 0, tokens: 6000, duration_ms: 25000,
      // no token breakdown in the fixture: cost unknown
      cost_usd: 0, cost_known_runs: 0, cost_unknown_runs: 2, opus_equiv_usd: 0, savings_usd: 0, retries: 0, escalations: 0,
    });
  });

  await t.test("summary since / repo filters", () => {
    const s = db.summary(fx.d, { since: ago(45 * MIN) }); // blocked (40m) + t4 (30m)
    assert.equal(s.dispatches, 2);
    assert.equal(s.sessions, 1);
    assert.equal(db.summary(fx.d, { repo: "/r/a" }).dispatches, 2);
    assert.equal(db.summary(fx.d, { repo: "/nope" }).dispatches, 0);
    assert.throws(() => db.summary(fx.d, { since: "garbage" }), RangeError);
  });

  await t.test("byRole", () => {
    const rows = db.byRole(fx.d);
    assert.deepEqual(rows.map((r) => r.role), ["crew-builder", "crew-reviewer", "crew-scout"]);
    const builder = rows.find((r) => r.role === "crew-builder");
    assert.deepEqual({ runs: builder.runs, total: builder.total, done: builder.done, blocked: builder.blocked, tokens: builder.tokens, avg_ms: builder.avg_ms },
      { runs: 2, total: 2, done: 1, blocked: 0, tokens: 5000, avg_ms: 20000 });
    const scout = rows.find((r) => r.role === "crew-scout");
    assert.deepEqual({ runs: scout.runs, total: scout.total, done: scout.done, blocked: scout.blocked, tokens: scout.tokens, avg_ms: scout.avg_ms },
      { runs: 1, total: 2, done: 1, blocked: 1, tokens: 1000, avg_ms: 5000 });
  });

  await t.test("byModel excludes blocked and lists resolved models", () => {
    const rows = db.byModel(fx.d);
    assert.deepEqual(rows.map((r) => [r.model, r.runs]), [["sonnet", 2], ["haiku", 1], ["opus", 1]]);
    assert.deepEqual(rows[0].resolved, ["claude-sonnet-x"]);
    assert.deepEqual(rows[1].resolved, ["claude-haiku-x"]);
    assert.deepEqual(rows[2].resolved, []);
    assert.equal(rows[0].tokens, 5000);
    assert.equal(rows[0].avg_ms, 20000);
  });

  await t.test("sessions shape and count equals summary.sessions under since filters", () => {
    const rows = db.sessions(fx.d);
    assert.deepEqual(rows.map((r) => r.id).sort(), ["S1", "S2"]);
    const s1 = rows.find((r) => r.id === "S1");
    assert.deepEqual({ repo: s1.repo, dispatches: s1.dispatches, tokens: s1.tokens }, { repo: "/r/a", dispatches: 2, tokens: 6000 });
    for (const k of ["id", "repo", "started", "ended", "dispatches", "tokens", "last_ts"]) assert.ok(k in s1, k);
    for (const since of [undefined, ago(24 * 3600_000), ago(2 * 3600_000), ago(55 * MIN), ago(45 * MIN), ago(25 * MIN), ago(MIN)]) {
      assert.equal(db.sessions(fx.d, { since }).length, db.summary(fx.d, { since }).sessions, `since=${since}`);
    }
    assert.equal(db.sessions(fx.d, { since: ago(45 * MIN) }).length, 1);
    assert.equal(db.sessions(fx.d, { since: ago(MIN) }).length, 0);
  });

  await t.test("dispatches shape, order, filters and limit", () => {
    const rows = db.dispatches(fx.d);
    assert.equal(rows.length, 5);
    assert.equal(rows[0].id, "t4"); // newest first
    assert.equal(rows[1].status, "blocked");
    assert.equal(rows[2].id, "t2");
    for (const k of ["id", "session_id", "repo", "role", "model", "effort", "resolved_model", "status", "reason", "task", "ts", "duration_ms", "tokens"]) assert.ok(k in rows[0], k);
    const t2 = rows.find((r) => r.id === "t2");
    assert.deepEqual({ status: t2.status, resolved: t2.resolved_model, ms: t2.duration_ms, tok: t2.tokens, role: t2.role }, { status: "done", resolved: "claude-sonnet-x", ms: 20000, tok: 5000, role: "crew-builder" });
    const blocked = rows.find((r) => r.status === "blocked");
    assert.equal(blocked.reason, "missing model");
    assert.equal(db.dispatches(fx.d, { limit: 2 }).length, 2);
    assert.equal(db.dispatches(fx.d, { session: "S1" }).length, 2);
    assert.equal(db.dispatches(fx.d, { role: "crew-scout" }).length, 2);
    assert.equal(db.dispatches(fx.d, { session: "S1", role: "crew-scout" }).length, 1);
  });

  await t.test("running row older than 6h is reported stale, not rewritten", () => {
    const rows = db.dispatches(fx.d);
    assert.equal(rows.find((r) => r.id === "t5").status, "stale");
    assert.equal(rows.find((r) => r.id === "t4").status, "running");
    const stored = fx.d.prepare("SELECT status FROM dispatch WHERE id='t5'").get().status;
    assert.equal(stored, "running");
  });

  await t.test("repos and daily", () => {
    const repos = db.repos(fx.d);
    assert.deepEqual(repos.map((r) => [r.repo, r.dispatches, r.sessions]).sort(), [["/r/a", 2, 1], ["/r/b", 3, 1]]);
    const daily = db.daily(fx.d);
    assert.ok(daily.length >= 1 && daily.length <= 2);
    assert.equal(daily.reduce((n, r) => n + r.dispatches, 0), 5);
  });

  await t.test("daily honours since, defaults to 30 days, caps at 366", async () => {
    const dd = await mk();
    const DAY = 86_400_000;
    const ev = (age, id) => ({ ts: ago(age), event: "dispatch", session_id: "DD", cwd: "/r/dd", tool_use_id: id, role: "crew-scout", model: "haiku", effort: "low", task: id });
    writeFileSync(dd.log, [ev(10 * MIN, "n"), ev(3 * DAY, "d3"), ev(10 * DAY, "d10"), ev(40 * DAY, "d40"), ev(400 * DAY, "d400")].map(line).join(""));
    db.ingest(dd.d, dd.log);
    const total = (rows) => rows.reduce((n, r) => n + r.dispatches, 0);
    assert.equal(total(db.daily(dd.d)), 3); // no since: last 30 days
    assert.equal(total(db.daily(dd.d, { since: ago(24 * 3600_000) })), 1); // 24h
    assert.equal(total(db.daily(dd.d, { since: ago(7 * DAY) })), 2); // 7 days
    assert.equal(total(db.daily(dd.d, { since: ago(100 * DAY) })), 4);
    assert.equal(total(db.daily(dd.d, { since: ago(1000 * DAY) })), 4); // capped at 366 days
    assert.equal(total(db.daily(dd.d, { since: ago(7 * DAY), repo: "/r/none" })), 0);
  });

  await t.test("four processes open and ingest at once on a fresh db without 'database is locked'", async () => {
    const N = 2000;
    let body = "";
    for (let i = 0; i < N; i++) {
      body += line({ ts: ago((N - i) * 1000), event: "dispatch", session_id: "C" + (i % 7), cwd: "/r/c", tool_use_id: "c" + i, role: "crew-scout", model: "haiku", effort: "low", task: "t" + i });
    }
    // Reference user_version from a single-process migration.
    const refDir = tempDir("crew-db-ref-");
    dirs.push(refDir);
    const ref = await db.openDb(join(refDir, "crew.db"));
    const wantVersion = Number(ref.prepare("PRAGMA user_version").get().user_version);
    ref.close();
    assert.ok(wantVersion > 0);

    const script = `
      const { openDb, ingest } = await import(process.env.DB_URL);
      const wait = Number(process.env.GO_AT) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try { const d = await openDb(process.env.DB_FILE); const r = ingest(d, process.env.LOG_FILE); d.close(); console.log(JSON.stringify(r)); }
      catch (e) { console.error("ERR " + e.message); process.exit(1); }
    `;
    for (let round = 0; round < 3; round++) {
      const dir = tempDir("crew-db-conc-");
      dirs.push(dir);
      const file = join(dir, "crew.db"); // fresh: every process races to migrate
      const log = join(dir, "log.jsonl");
      writeFileSync(log, body);
      const env = { ...process.env, DB_URL: repoUrl("scripts/lib/crew-db.mjs"), DB_FILE: file, LOG_FILE: log, GO_AT: String(Date.now() + 1500) };
      const runs = await Promise.all([1, 2, 3, 4].map(() => runNode(["--input-type=module", "-e", script], { env })));
      for (const r of runs) {
        assert.equal(r.code, 0, r.stderr);
        assert.doesNotMatch(r.stderr, /locked/);
      }
      const added = runs.map((r) => JSON.parse(r.stdout.trim().split("\n").pop()).added);
      assert.equal(added.reduce((a, b) => a + b, 0), N, "each event ingested exactly once across processes: " + added);
      const check = await db.openDb(file);
      open.push(check);
      assert.equal(Number(check.prepare("PRAGMA user_version").get().user_version), wantVersion);
      assert.equal(db.summary(check).dispatches, N);
      check.close();
    }
  });

  await t.test("migration v1 -> v2 on a copy of a v1 fixture, idempotent", async () => {
    const dir = tempDir("crew-db-v1-");
    dirs.push(dir);
    const v1 = join(dir, "v1.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(v1);
    raw.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, repo TEXT, started TEXT, ended TEXT);
      CREATE TABLE dispatch (
        id TEXT PRIMARY KEY, session_id TEXT, repo TEXT, role TEXT, model TEXT, effort TEXT,
        resolved_model TEXT, status TEXT, reason TEXT, task TEXT, ts TEXT,
        duration_ms INTEGER, tokens INTEGER, outcome TEXT, retry_of TEXT
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE agent_map (agent_id TEXT PRIMARY KEY, dispatch_id TEXT);
      CREATE INDEX dispatch_session ON dispatch(session_id);
      CREATE INDEX dispatch_role ON dispatch(role);
      CREATE INDEX dispatch_ts ON dispatch(ts);
      INSERT INTO session VALUES ('V', '/r/v', '2026-12-01T10:00:00.000Z', '2026-12-01T10:30:00.000Z');
      INSERT INTO dispatch(id,session_id,repo,role,model,effort,resolved_model,status,ts,duration_ms,tokens,outcome)
        VALUES ('v1', 'V', '/r/v', 'crew-scout', 'haiku', 'low', 'claude-haiku-5-5', 'done', '2026-12-01T10:00:00.000Z', 60000, 1000, 'failed'),
               ('v2', 'V', '/r/v', 'crew-scout', 'haiku', 'low', 'claude-haiku-5-5', 'done', '2026-12-01T10:05:00.000Z', 1000, 2000, NULL);
      PRAGMA user_version=1;
    `);
    raw.close();
    const copy = join(dir, "copy.db");
    copyFileSync(v1, copy);
    const d = await db.openDb(copy);
    open.push(d);
    assert.equal(Number(d.prepare("PRAGMA user_version").get().user_version), 10);
    const cols = d.prepare("PRAGMA table_info(dispatch)").all().map((c) => c.name);
    assert.ok(cols.includes("started_at"), "started_at");
    for (const c of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_5m_tokens", "cache_write_1h_tokens", "escalated"]) assert.ok(cols.includes(c), c);
    const rows = db.dispatches(d, { since: "2020-01-01" });
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.input_tokens === null && r.cost_usd === null), "old rows: cost unknown");
    assert.equal(rows.find((r) => r.id === "v2").retry_of, "v1"); // v1 failed, same role, within 30 min: linked by the migration
    const s = db.summary(d);
    assert.equal(s.cost_unknown_runs, 2);
    assert.equal(s.cost_known_runs, 0);
    assert.equal(s.retries, 1);
    d.close();
    const again = await db.openDb(copy); // second open: no migration, no error
    open.push(again);
    assert.equal(Number(again.prepare("PRAGMA user_version").get().user_version), 10);
    assert.equal(db.summary(again).retries, 1);
    // Re-running the migration body on a v2 schema must not fail either.
    again.exec("PRAGMA user_version=1");
    again.close();
    const third = await db.openDb(copy);
    open.push(third);
    assert.equal(Number(third.prepare("PRAGMA user_version").get().user_version), 10);
  });

  // Dispatch + done events for the cost and retry tests.
  const D = (id, role, model, effort, mins, sid = "R") => ({ ts: ago(mins * MIN), event: "dispatch", session_id: sid, cwd: "/r/x", tool_use_id: id, role, model, effort, task: id });
  const DONE = (id, mins, ms, extra = {}, sid = "R") => ({ ts: ago(mins * MIN), event: "done", session_id: sid, tool_use_id: id, duration_ms: ms, tokens: 1, ...extra });
  const BD = { input_tokens: 100_000, output_tokens: 20_000, cache_read_tokens: 500_000, cache_write_5m_tokens: 40_000, cache_write_1h_tokens: 10_000 };

  await t.test("breakdown ingest gives the hand-computed cost, savings and opus baseline", async () => {
    const { d, log } = await mk();
    writeFileSync(log, [
      D("c1", "crew-builder", "sonnet", "medium", 50, "K"),
      DONE("c1", 49, 5000, { ...BD, resolved_model: "claude-sonnet-5-5", outcome: "ok" }, "K"),
      D("c2", "crew-scout", "haiku", "low", 40, "K"),
      DONE("c2", 39, 1000, { tokens: 777 }, "K"), // no breakdown: unknown
      D("c3", "crew-builder", "sonnet", "medium", 5, "K"), // running
      // cache_write_tokens without a split counts as 5m
      D("c4", "crew-docs", "haiku", "low", 20, "K"),
      DONE("c4", 19, 1000, { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 1_000_000 }, "K"),
    ].map(line).join(""));
    db.ingest(d, log);
    const r = db.dispatches(d, { session: "K" });
    const c1 = r.find((x) => x.id === "c1");
    assert.equal(c1.input_tokens, 100_000);
    assert.equal(c1.cache_write_1h_tokens, 10_000);
    assert.equal(c1.outcome, "ok");
    assert.ok(Math.abs(c1.cost_usd - 0.59) < 1e-6, String(c1.cost_usd));
    assert.equal(r.find((x) => x.id === "c2").cost_usd, null);
    const c4 = r.find((x) => x.id === "c4");
    assert.equal(c4.cache_write_5m_tokens, 1_000_000);
    assert.equal(c4.cache_write_1h_tokens, 0);
    assert.ok(Math.abs(c4.cost_usd - (0.1 + 0.125)) < 1e-6);
    const s = db.summary(d, { repo: "/r/x" });
    assert.equal(s.cost_known_runs, 2);
    assert.equal(s.cost_unknown_runs, 1); // c2; c3 is running
    assert.ok(Math.abs(s.cost_usd - (0.59 + 0.225)) < 1e-6);
    // opus baseline: c1 1.18; c4 1M input at 4 + 1M... (1M input only, 1M cw5m in this row's breakdown): 4 + 5? no, input 1M + cw5m 1M
    const base = 1.18 + (1 * 4 + 1 * 5);
    assert.ok(Math.abs(s.opus_equiv_usd - base) < 1e-6, String(s.opus_equiv_usd));
    assert.ok(Math.abs(s.savings_usd - (base - s.cost_usd)) < 1e-6);
    assert.ok(db.byRole(d).find((x) => x.role === "crew-builder").cost_usd > 0.58);
    assert.equal(db.byRole(d).find((x) => x.role === "crew-scout").cost_usd, null);
    assert.ok(db.byModel(d).find((x) => x.model === "sonnet").cost_usd > 0.58);
    assert.ok(Math.abs(db.sessions(d)[0].cost_usd - s.cost_usd) < 1e-6);
    // overrides: free sonnet and haiku
    const free = { sonnet: { in: 0, out: 0, cw5m: 0, cw1h: 0, cr: 0 }, haiku: { in: 0, out: 0, cw5m: 0, cw1h: 0, cr: 0 } };
    assert.equal(db.summary(d, { pricing: free }).cost_usd, 0);
    assert.ok(db.summary(d, { pricing: free }).savings_usd > 10);
  });

  await t.test("retry linking: failed same role, escalation, window, other role", async () => {
    const { d, log } = await mk();
    writeFileSync(log, [
      // scout chain: t1 failed -> t2 failed -> t3 higher effort
      D("t1", "crew-scout", "haiku", "low", 100), DONE("t1", 99, 1000, { outcome: "failed" }),
      D("t2", "crew-scout", "haiku", "low", 95), DONE("t2", 94, 1000, { outcome: "failed" }),
      D("t3", "crew-scout", "haiku", "medium", 90), DONE("t3", 89, 1000, { outcome: "ok" }),
      // builder: ok, then a higher tier within 30 min: escalation
      D("b1", "crew-builder", "sonnet", "medium", 80), DONE("b1", 79, 60_000, { ...BD, resolved_model: "claude-sonnet-5-5", outcome: "ok" }),
      D("b2", "crew-builder", "opus", "high", 75),
      // reviewer: failed, but the next one starts 3 hours later: no link
      D("r1", "crew-reviewer", "opus", "high", 300), DONE("r1", 299, 1000, { outcome: "failed" }),
      D("r2", "crew-reviewer", "opus", "high", 100),
      // different role right after a failure: no link
      D("d1", "crew-docs", "haiku", "low", 60), DONE("d1", 59, 1000, { outcome: "failed" }),
      D("x1", "crew-researcher", "haiku", "low", 58),
      // ok then same model/effort, same role: plain repeat, no link
      D("s1", "crew-tester", "sonnet", "low", 50), DONE("s1", 49, 1000, { outcome: "ok" }),
      D("s2", "crew-tester", "sonnet", "low", 45),
      // ok then a different model, same effort: linked, not escalated (lower tier)
      D("m1", "crew-planner", "opus", "low", 40), DONE("m1", 39, 1000, { outcome: "ok" }),
      D("m2", "crew-planner", "sonnet", "low", 35),
      // blocked then retry
      { ts: ago(30 * MIN), event: "blocked", session_id: "R", cwd: "/r/x", role: "crew-explorer", model: null, effort: "low", reason: "missing model", task: "k1" },
      D("k2", "crew-explorer", "haiku", "low", 28),
      // a running dispatch is not an ended one: nothing links to it
      D("p1", "crew-fixer", "haiku", "low", 20), D("p2", "crew-fixer", "sonnet", "high", 15),
    ].map(line).join(""));
    db.ingest(d, log);
    const by = Object.fromEntries(db.dispatches(d, { session: "R" }).map((r) => [r.id, r]));
    assert.equal(by.t1.retry_of, null);
    assert.equal(by.t2.retry_of, "t1");
    assert.equal(by.t2.escalated, 0);
    assert.equal(by.t3.retry_of, "t2");
    assert.equal(by.t3.escalated, 1); // effort up
    assert.equal(by.b2.retry_of, "b1");
    assert.equal(by.b2.escalated, 1); // tier up (b1 done ok, so the link is by escalation only)
    assert.equal(by.r2.retry_of, null);
    assert.equal(by.x1.retry_of, null);
    assert.equal(by.s2.retry_of, null);
    assert.equal(by.m2.retry_of, "m1");
    assert.equal(by.m2.escalated, 0);
    const k2 = db.dispatches(d, { session: "R" }).find((r) => r.id === "k2");
    assert.ok(k2.retry_of && k2.retry_of.startsWith("blocked:R:"), String(k2.retry_of));
    assert.equal(by.p2.retry_of, null);
    const s = db.summary(d);
    assert.equal(s.retries, 5); // t2 t3 b2 m2 k2
    assert.equal(s.escalations, 2); // t3 b2
    // Idempotent: a second ingest and a manual re-link change nothing.
    db.ingest(d, log);
    db.linkRetries(d, "R");
    assert.equal(db.summary(d).retries, 5);
  });

  await t.test("a session boundary stops the link (same role, other session)", async () => {
    const { d, log } = await mk();
    writeFileSync(log, [
      D("o1", "crew-scout", "haiku", "low", 20, "A1"), DONE("o1", 19, 1000, { outcome: "failed" }, "A1"),
      D("o2", "crew-scout", "haiku", "low", 10, "A2"),
    ].map(line).join(""));
    db.ingest(d, log);
    assert.equal(db.summary(d).retries, 0);
  });

  await t.test("chains() returns steps, newest first, with limit", async () => {
    const { d, log } = await mk();
    writeFileSync(log, [
      D("t1", "crew-scout", "haiku", "low", 100), DONE("t1", 99, 1000, { outcome: "failed" }),
      D("t2", "crew-scout", "haiku", "low", 95), DONE("t2", 94, 1000, { outcome: "failed" }),
      D("t3", "crew-scout", "haiku", "medium", 90), DONE("t3", 89, 1000, { outcome: "ok" }),
      D("b1", "crew-builder", "sonnet", "medium", 80), DONE("b1", 79, 60_000, { ...BD, resolved_model: "claude-sonnet-5-5", outcome: "ok" }),
      D("b2", "crew-builder", "opus", "high", 75),
      D("n1", "crew-docs", "haiku", "low", 70), DONE("n1", 69, 1000, { outcome: "ok" }), // not part of a chain
    ].map(line).join(""));
    db.ingest(d, log);
    const c = db.chains(d);
    assert.equal(c.length, 2);
    assert.equal(c[0].role, "crew-builder"); // newest first
    assert.deepEqual(c[0].steps.map((x) => x.id), ["b1", "b2"]);
    assert.deepEqual(c[1].steps.map((x) => x.id), ["t1", "t2", "t3"]);
    assert.equal(c[1].session_id, "R");
    assert.deepEqual(Object.keys(c[0].steps[0]).sort(), ["cost_usd", "effort", "id", "model", "outcome", "status"]);
    assert.ok(Math.abs(c[0].steps[0].cost_usd - 0.59) < 1e-6);
    assert.equal(c[0].steps[1].cost_usd, null);
    assert.equal(c[0].steps[1].status, "running");
    assert.equal(c[1].steps[0].outcome, "failed");
    assert.equal(db.chains(d, { limit: 1 }).length, 1);
    assert.equal(db.chains(d, { limit: 1 })[0].role, "crew-builder");
    assert.equal(db.chains(d, { role: "crew-scout" }).length, 1);
    assert.equal(db.chains(d, { repo: "/nope" }).length, 0);
  });

  await t.test("crew-track logs the token breakdown (5m/1h split, duplicate message ids) and the outcome", async () => {
    const dir = tempDir("crew-track-");
    dirs.push(dir);
    const tp = join(dir, "agent.jsonl");
    const u = (id, usage) => JSON.stringify({ type: "assistant", message: { id, usage } });
    writeFileSync(tp, [
      u("m1", { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 } }),
      u("m1", { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 100 }), // duplicate id: not counted
      u("m2", { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 50 }), // no split: 5m
      "not json",
    ].join("\n") + "\n");
    const env = crewEnv(dir);
    const events = () => readFileSync(join(dir, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // Foreground: SubagentStop (stop event), then PostToolUse (done event).
    runHook("crew-track.mjs", { hook_event_name: "SubagentStop", session_id: "T", agent_id: "ag1", agent_type: "agents-crew:crew-scout", agent_transcript_path: tp }, env);
    const stop = events().find((e) => e.event === "stop");
    const want = { tokens: 10 + 20 + 300 + 100 + 1 + 2 + 3 + 50, input_tokens: 11, output_tokens: 22, cache_read_tokens: 303, cache_write_tokens: 150, cache_write_5m_tokens: 110, cache_write_1h_tokens: 40 };
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, stop[k]])), want);
    runHook("crew-track.mjs", { hook_event_name: "PostToolUse", session_id: "T", tool_use_id: "tu1", tool_name: "Agent", tool_input: { subagent_type: "agents-crew:crew-scout" }, tool_response: { status: "completed", agentId: "ag1", totalDurationMs: 1234, totalTokens: 5 } }, env);
    const done = events().find((e) => e.event === "done");
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, done[k]])), want);
    assert.equal(done.outcome, "ok");
    assert.equal(done.duration_ms, 1234);
    // Failed status: outcome failed; unknown status: null.
    runHook("crew-track.mjs", { hook_event_name: "PostToolUse", session_id: "T", tool_use_id: "tu2", tool_name: "Agent", tool_input: { subagent_type: "agents-crew:crew-scout" }, tool_response: { status: "failed", agentId: "ag2" } }, env);
    runHook("crew-track.mjs", { hook_event_name: "PostToolUse", session_id: "T", tool_use_id: "tu3", tool_name: "Agent", tool_input: { subagent_type: "agents-crew:crew-scout" }, tool_response: { status: "weird", agentId: "ag3" } }, env);
    const all = events().filter((e) => e.event === "done");
    assert.equal(all.find((e) => e.tool_use_id === "tu2").outcome, "failed");
    assert.equal(all.find((e) => e.tool_use_id === "tu3").outcome, null);
    assert.equal(all.find((e) => e.tool_use_id === "tu3").input_tokens, null); // no stop event: breakdown unknown
    // Background: launched, then SubagentStop writes done with the breakdown and no outcome.
    runHook("crew-track.mjs", { hook_event_name: "PostToolUse", session_id: "T", tool_use_id: "tu4", tool_name: "Agent", tool_input: { subagent_type: "agents-crew:crew-scout" }, tool_response: { status: "async_launched", isAsync: true, agentId: "ag4" } }, env);
    runHook("crew-track.mjs", { hook_event_name: "SubagentStop", session_id: "T", agent_id: "ag4", agent_type: "agents-crew:crew-scout", agent_transcript_path: tp }, env);
    const bg = events().filter((e) => e.event === "done").find((e) => e.tool_use_id === "tu4");
    assert.equal(bg.input_tokens, 11);
    assert.equal(bg.cache_write_1h_tokens, 40);
    assert.equal(bg.outcome, null);
    // Ingest gives the cost: scout is haiku -> alias missing here, so unknown model is null; with a resolved model it is priced.
    const dbfile = join(dir, "crew.db");
    const d = await db.openDb(dbfile);
    open.push(d);
    db.ingest(d, join(dir, "log.jsonl"));
    const row = db.dispatches(d, { session: "T" }).find((r) => r.id === "tu1");
    assert.equal(row.input_tokens, 11);
    assert.equal(row.outcome, "ok");
    assert.equal(row.cost_usd, null); // no model on the row: unknown, not guessed
  });

  // ---- not_started ----
  const ns = async (events) => {
    const x = await mk();
    writeFileSync(x.log, events.map(line).join(""));
    db.ingest(x.d, x.log);
    return x;
  };
  const disp = (id, mins, extra = {}) => ({ ts: ago(mins * MIN), event: "dispatch", session_id: "N", cwd: "/r/n", tool_use_id: id, role: "crew-ui", model: "sonnet", effort: "medium", task: "ui", ...extra });
  const started = (mins, extra = {}) => ({ ts: ago(mins * MIN), event: "started", session_id: "N", agent_id: "ag", role: "crew-ui", ...extra });
  const statusOf = (x, id) => db.dispatches(x.d).find((r) => r.id === id).status;

  await t.test("dispatch then started then nothing is running, not not_started", async () => {
    const x = await ns([disp("n1", 10), started(9)]);
    assert.equal(statusOf(x, "n1"), "running");
    assert.ok(x.d.prepare("SELECT started_at FROM dispatch WHERE id='n1'").get().started_at);
    const s = db.summary(x.d);
    assert.equal(s.running, 1);
    assert.equal(s.not_started, 0);
  });

  await t.test("dispatch without started, older than 2 min, tracking active: not_started", async () => {
    // n2 never started; the later started event (for another role's dispatch) proves tracking was on.
    const x = await ns([disp("n2", 10), disp("n3", 8, { role: "crew-scout" }), started(7, { role: "crew-scout" })]);
    assert.equal(statusOf(x, "n2"), "not_started");
    assert.equal(statusOf(x, "n3"), "running");
    const s = db.summary(x.d);
    assert.equal(s.not_started, 1);
    assert.equal(s.running, 1);
    assert.equal(s.cost_unknown_runs, 0);
    assert.equal(x.d.prepare("SELECT status FROM dispatch WHERE id='n2'").get().status, "running"); // not rewritten
  });

  await t.test("younger than 2 min stays running", async () => {
    const x = await ns([disp("n4", 1), started(0.5, { role: "crew-scout" })]);
    assert.equal(statusOf(x, "n4"), "running");
  });

  await t.test("before tracking: running or stale as before", async () => {
    const x = await ns([disp("n5", 10), disp("n6", 8 * 60), started(9 * 60, { role: "crew-scout" })]);
    // The only started event is older than both dispatches: tracking was not active at their time.
    assert.equal(statusOf(x, "n5"), "running");
    assert.equal(statusOf(x, "n6"), "stale");
    assert.equal(db.summary(x.d).not_started, 0);
  });

  await t.test("re-dispatch after not_started links as a retry", async () => {
    const x = await ns([
      disp("r1", 12), disp("c1", 11, { role: "crew-scout" }), started(10, { role: "crew-scout", agent_id: "ag2" }),
      disp("r2", 6),
    ]);
    assert.equal(statusOf(x, "r1"), "not_started");
    const row = db.dispatches(x.d).find((r) => r.id === "r2");
    assert.equal(row.retry_of, "r1");
    assert.equal(db.chains(x.d).length, 1);
  });

  await t.test("started pairs the oldest unstarted dispatch of the same session and role", async () => {
    const x = await ns([disp("p1", 20), disp("p2", 19), started(18)]);
    const at = (id) => x.d.prepare("SELECT started_at FROM dispatch WHERE id=?").get(id).started_at;
    assert.ok(at("p1"));
    assert.equal(at("p2"), null);
  });

  await t.test("migration v2 -> v3 adds started_at, idempotent", async () => {
    const dir = tempDir("crew-db-v2-");
    dirs.push(dir);
    const file = join(dir, "v2.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, repo TEXT, started TEXT, ended TEXT);
      CREATE TABLE dispatch (
        id TEXT PRIMARY KEY, session_id TEXT, repo TEXT, role TEXT, model TEXT, effort TEXT,
        resolved_model TEXT, status TEXT, reason TEXT, task TEXT, ts TEXT,
        duration_ms INTEGER, tokens INTEGER, outcome TEXT, retry_of TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
        cache_write_5m_tokens INTEGER, cache_write_1h_tokens INTEGER, escalated INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE agent_map (agent_id TEXT PRIMARY KEY, dispatch_id TEXT);
      INSERT INTO dispatch(id,session_id,role,status,ts) VALUES ('o1','V','crew-ui','running','2026-12-01T15:30:00.000Z');
      PRAGMA user_version=2;
    `);
    raw.close();
    const d = await db.openDb(file);
    open.push(d);
    assert.equal(Number(d.prepare("PRAGMA user_version").get().user_version), 10);
    assert.ok(d.prepare("PRAGMA table_info(dispatch)").all().some((c) => c.name === "started_at"));
    assert.equal(db.dispatches(d, { since: "2020-01-01" })[0].status, "stale"); // old row keeps stale logic
    d.close();
    const again = await db.openDb(file);
    open.push(again);
    assert.equal(Number(again.prepare("PRAGMA user_version").get().user_version), 10);
  });

  await t.test("startup creates the db file and sets user_version", async () => {
    const { file, d } = await mk();
    assert.ok(existsSync(file));
    assert.equal(Number(d.prepare("PRAGMA user_version").get().user_version), 10);
  });
});
