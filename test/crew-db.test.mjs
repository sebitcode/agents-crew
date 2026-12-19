import assert from "node:assert/strict";
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { repoUrl, rmTemp, runNode, sqliteAvailable, tempDir } from "./helpers.mjs";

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
      sessions: 2, dispatches: 5, done: 2, blocked: 1, running: 1, stale: 1, tokens: 6000, duration_ms: 25000,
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

  await t.test("two processes ingest at once without 'database is locked'", async () => {
    const dir = tempDir("crew-db-conc-");
    dirs.push(dir);
    const file = join(dir, "crew.db");
    const log = join(dir, "log.jsonl");
    const N = 4000;
    let body = "";
    for (let i = 0; i < N; i++) {
      body += line({ ts: ago((N - i) * 1000), event: "dispatch", session_id: "C" + (i % 7), cwd: "/r/c", tool_use_id: "c" + i, role: "crew-scout", model: "haiku", effort: "low", task: "t" + i });
    }
    writeFileSync(log, body);
    const setup = await db.openDb(file); // migrate once; the race under test is ingest
    setup.close();

    const script = `
      const { openDb, ingest } = await import(process.env.DB_URL);
      const d = await openDb(process.env.DB_FILE);
      const wait = Number(process.env.GO_AT) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try { const r = ingest(d, process.env.LOG_FILE); d.close(); console.log(JSON.stringify(r)); }
      catch (e) { console.error("ERR " + e.message); process.exit(1); }
    `;
    const env = { ...process.env, DB_URL: repoUrl("scripts/lib/crew-db.mjs"), DB_FILE: file, LOG_FILE: log, GO_AT: String(Date.now() + 1500) };
    const runs = await Promise.all([1, 2].map(() => runNode(["--input-type=module", "-e", script], { env })));
    for (const r of runs) {
      assert.equal(r.code, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /locked/);
    }
    const added = runs.map((r) => JSON.parse(r.stdout.trim().split("\n").pop()).added);
    assert.equal(added[0] + added[1], N, "each event ingested exactly once across both processes: " + added);
    const check = await db.openDb(file);
    open.push(check);
    assert.equal(db.summary(check).dispatches, N);
    check.close();
  });

  await t.test("startup creates the db file and sets user_version", async () => {
    const { file, d } = await mk();
    assert.ok(existsSync(file));
    assert.equal(Number(d.prepare("PRAGMA user_version").get().user_version), 1);
  });
});
