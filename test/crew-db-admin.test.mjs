import assert from "node:assert/strict";
import { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS_SQLITE = await sqliteAvailable();

const MIN = 60_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const line = (o) => JSON.stringify(o) + "\n";

const events = (p, n) => [
  { ts: ago(60 * MIN), event: "dispatch", session_id: "S1", cwd: "/r/a", tool_use_id: `${p}1`, role: "crew-scout", model: "haiku", effort: "low", task: "find x" },
  { ts: ago(59 * MIN), event: "launched", session_id: "S1", tool_use_id: `${p}1`, agent_id: `${p}a1`, resolved_model: "claude-haiku-x" },
  { ts: ago(58 * MIN), event: "done", session_id: "S1", tool_use_id: `${p}1`, agent_id: `${p}a1`, duration_ms: 5000, tokens: 1000 },
  ...(n > 1 ? [{ ts: ago(50 * MIN), event: "dispatch", session_id: "S2", cwd: "/r/b", tool_use_id: `${p}2`, role: "crew-builder", model: "sonnet", effort: "medium", task: "build y" }] : []),
];

test("crew-db admin", async (t) => {
  if (!HAS_SQLITE) {
    t.skip("node:sqlite unavailable (needs Node 22.13+)");
    return;
  }
  const prevDir = process.env.AGENTS_CREW_LOG_DIR;
  const dirs = [];
  const open = [];
  t.after(() => {
    if (prevDir === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = prevDir;
    for (const d of open) {
      try {
        d.close();
      } catch {
        // already closed
      }
    }
    for (const dir of dirs) rmTemp(dir);
  });
  const m = await import(repoUrl("scripts/lib/crew-db.mjs"));

  // Fresh dir with log.1.jsonl (older) and log.jsonl; 3 dispatches in total, 2 notes.
  const mk = async () => {
    const dir = tempDir("crew-db-admin-");
    dirs.push(dir);
    process.env.AGENTS_CREW_LOG_DIR = dir;
    const log = join(dir, "log.jsonl");
    writeFileSync(log, events("o", 2).map(line).join(""));
    const d = await m.openDb(join(dir, "crew.db"));
    open.push(d);
    m.ingest(d, log);
    renameSync(log, join(dir, "log.1.jsonl")); // rotate: ingest finishes the old file via log.1
    writeFileSync(log, events("n", 1).map(line).join(""));
    m.ingest(d, log);
    const ins = d.prepare("INSERT INTO note(scope,repo,kind,text,source,keywords,importance,category) VALUES('global',NULL,'fact',?,'user','k',3,'general')");
    ins.run("note one");
    ins.run("note two");
    return { dir, log, d };
  };
  const count = (d, tbl) => Number(d.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get().n);

  await t.test("dbInfo counts", async () => {
    const { log, d } = await mk();
    appendFileSync(log, "x".repeat(10));
    const info = m.dbInfo(d, { file: log });
    assert.equal(info.notes, 2);
    assert.equal(info.tables.find((x) => x.name === "dispatch").rows, 3);
    assert.equal(info.schemaVersion, 10);
    assert.equal(info.unreadLogBytes, 10);
    assert.ok(info.sizeBytes > 0);
    assert.ok(info.path.endsWith("crew.db"));
    assert.equal(typeof info.walBytes, "number");
  });

  await t.test("backupDb copies notes and refuses overwrite", async () => {
    const { dir, d } = await mk();
    const dest = m.backupDb(d);
    assert.ok(dest.includes("db-backups") && existsSync(dest));
    const copy = await m.openDb(dest);
    open.push(copy);
    assert.equal(count(copy, "note"), 2);
    const own = join(dir, "it's.db");
    assert.equal(m.backupDb(d, own), own);
    assert.throws(() => m.backupDb(d, own), /exists/);
  });

  await t.test("vacuumDb returns sizes", async () => {
    const { d } = await mk();
    const r = m.vacuumDb(d);
    assert.equal(typeof r.before, "number");
    assert.equal(typeof r.after, "number");
    assert.ok(r.after > 0 && r.after <= r.before);
  });

  await t.test("reindex keeps notes, rebuilds dispatches incl. log.1", async () => {
    const { log, d } = await mk();
    const notes = d.prepare("SELECT * FROM note ORDER BY id").all().map((r) => ({ ...r }));
    const r = m.reindex(d, { file: log });
    assert.equal(r.before.dispatch, 3);
    assert.equal(r.after.dispatch, 3);
    assert.ok(existsSync(r.backup));
    assert.deepEqual(d.prepare("SELECT * FROM note ORDER BY id").all().map((x) => ({ ...x })), notes);
    assert.equal(d.prepare("SELECT status FROM dispatch WHERE id='o1'").get().status, "done");
    assert.equal(d.prepare("PRAGMA user_version").get().user_version, 10);
    assert.equal(m.dbInfo(d, { file: log }).unreadLogBytes, 0);
  });

  await t.test("reindex failure during replay leaves the previous rows intact", async () => {
    const { log, d } = await mk();
    const offset = d.prepare("SELECT value FROM meta WHERE key='log_offset'").get().value;
    d.exec("CREATE TRIGGER boom BEFORE INSERT ON dispatch BEGIN SELECT RAISE(ABORT, 'boom'); END");
    assert.throws(() => m.reindex(d, { file: log }), /boom/);
    d.exec("DROP TRIGGER boom");
    assert.equal(count(d, "dispatch"), 3);
    assert.equal(count(d, "note"), 2);
    assert.equal(d.prepare("SELECT value FROM meta WHERE key='log_offset'").get().value, offset);
    // the connection is usable again (transaction was rolled back)
    d.exec("BEGIN IMMEDIATE");
    d.exec("ROLLBACK");
  });

  await t.test("resetDb clears dispatches, keeps notes, skips old events, always backs up", async () => {
    const { log, d } = await mk();
    const r = m.resetDb(d, { file: log });
    assert.ok(r.backup && existsSync(r.backup));
    assert.ok(r.cleared.includes("dispatch"));
    assert.ok(!r.cleared.includes("note"));
    assert.equal(count(d, "dispatch"), 0);
    assert.equal(count(d, "note"), 2);
    m.ingest(d, log);
    assert.equal(count(d, "dispatch"), 0);
    appendFileSync(log, line({ ts: ago(MIN), event: "dispatch", session_id: "S9", cwd: "/r/z", tool_use_id: "fresh", role: "crew-scout", model: "haiku", effort: "low", task: "new" }));
    m.ingest(d, log);
    assert.equal(count(d, "dispatch"), 1);
    assert.equal(d.prepare("SELECT id FROM dispatch").get().id, "fresh");
  });

  await t.test("resetDb includeNotes deletes notes and leaves a backup", async () => {
    const { log, d } = await mk();
    const r = m.resetDb(d, { includeNotes: true, file: log });
    assert.ok(r.cleared.includes("note"));
    assert.equal(count(d, "note"), 0);
    assert.ok(r.backup && existsSync(r.backup));
    const copy = await m.openDb(r.backup);
    open.push(copy);
    assert.equal(count(copy, "note"), 2);
  });
});
