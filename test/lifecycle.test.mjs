// Slow: the dashboard server is spawned by the hooks and watched by a 15s watchdog.
// Run alone with `pnpm test:lifecycle`; `pnpm test:fast` skips this file.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { REPO, crewEnv, isAlive, randomPort, repoUrl, rmTemp, runHook, sleep, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS_SQLITE = await sqliteAvailable();
const skip = HAS_SQLITE ? false : "node:sqlite unavailable (needs Node 22.13+)";

// One isolated sandbox per test: temp log dir, own port, tracked pids.
async function sandbox(t, { port } = {}) {
  port ??= await randomPort();
  const logDir = tempDir("crew-life-");
  const dash = join(logDir, "dashboard");
  const pids = new Set();
  const env = crewEnv(logDir, { AGENTS_CREW_UI: undefined, AGENTS_CREW_UI_PORT: String(port) });
  const sb = {
    logDir,
    dash,
    port,
    env,
    pids,
    hook: (name, input, extra = {}) => runHook(name, input, { ...env, ...extra }),
    info() {
      try {
        return JSON.parse(readFileSync(join(dash, "server.json"), "utf8"));
      } catch {
        return null;
      }
    },
    async health() {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
        const j = r.ok ? await r.json() : null;
        if (j?.pid) pids.add(j.pid);
        return j;
      } catch {
        return null;
      }
    },
    async waitHealth(ms = 30000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const h = await sb.health();
        if (h) return h;
        await sleep(100);
      }
      return null;
    },
    async waitFor(fn, ms = 30000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (fn()) return true;
        await sleep(100);
      }
      return false;
    },
    leases() {
      try {
        return readdirSync(join(dash, "leases"));
      } catch {
        return [];
      }
    },
  };
  // Kill only pids that came from this sandbox's server.json or its health endpoint.
  t.after(() => {
    const i = sb.info();
    if (i?.pid) pids.add(i.pid);
    for (const p of pids) {
      if (p !== process.pid && isAlive(p)) {
        try {
          process.kill(p);
        } catch {}
      }
    }
    rmTemp(logDir);
  });
  return sb;
}

describe("dashboard lifecycle", { skip }, () => {
  test("one server for two sessions; exits only after the last session ends", { timeout: 120000 }, async (t) => {
    const sb = await sandbox(t);
    const a = sb.hook("session-start.mjs", { session_id: "sess-A", cwd: REPO, source: "startup" });
    assert.equal(a.status, 0);
    assert.ok(a.ms < 5000, `hook took ${a.ms}ms`); // never waits for the server
    assert.ok(a.json.systemMessage.includes(`http://127.0.0.1:${sb.port}/`), a.json.systemMessage);
    assert.ok(a.json.hookSpecificOutput.additionalContext.includes(`Dashboard: http://127.0.0.1:${sb.port}/ (auto, closes when last chat ends).`));

    const h = await sb.waitHealth();
    assert.ok(h?.ok && h.app === "agents-crew-dashboard", "server did not come up");
    const pid = h.pid;
    assert.ok(await sb.waitFor(() => sb.info()?.pid === pid), "server.json missing");
    assert.equal(sb.info().port, sb.port);

    const b = sb.hook("session-start.mjs", { session_id: "sess-B", cwd: REPO, source: "startup" });
    assert.equal(b.status, 0);
    await sleep(1500);
    assert.equal(sb.info().pid, pid, "second session replaced the server");
    assert.equal((await sb.health()).pid, pid);
    assert.equal(sb.hook("user-prompt.mjs", { session_id: "sess-B", prompt: "x" }).stdout, "");
    assert.equal(sb.leases().length, 2);

    const ea = sb.hook("session-end.mjs", { session_id: "sess-A" });
    assert.equal(ea.status, 0);
    assert.equal(ea.stdout, "");
    await sleep(20000); // longer than the watchdog interval
    assert.ok(isAlive(pid) && (await sb.health()), "server exited while a session was still live");

    sb.hook("session-end.mjs", { session_id: "sess-B" });
    assert.ok(await sb.waitFor(() => !isAlive(pid), 30000), "server still alive after last session ended");
    assert.ok(await sb.waitFor(() => !existsSync(join(sb.dash, "server.json")), 3000), "server.json remains");
  });

  test("stale server.json with a live unrelated pid causes a respawn; watchdog refreshes it", { timeout: 120000 }, async (t) => {
    const sb = await sandbox(t);
    mkdirSync(sb.dash, { recursive: true });
    const sj = join(sb.dash, "server.json");
    writeFileSync(sj, JSON.stringify({ pid: process.pid, port: sb.port, startedAt: new Date().toISOString() }));
    const old = new Date(Date.now() - 120000);
    utimesSync(sj, old, old);

    sb.hook("user-prompt.mjs", { session_id: "sess-S", prompt: "hello there" });
    assert.ok(existsSync(join(sb.dash, "spawn.json")), "stale server.json did not trigger a spawn");
    const h = await sb.waitHealth();
    assert.ok(h?.ok, "respawned server not healthy");
    assert.notEqual(h.pid, process.pid);
    assert.ok(await sb.waitFor(() => sb.info()?.pid === h.pid), "server.json not rewritten by the new server");

    await sleep(16000);
    assert.ok(Date.now() - statSync(sj).mtimeMs < 20000, "server.json mtime not refreshed by the watchdog");

    // {} stdin: no lease, no spawn.
    const spawnBefore = readFileSync(join(sb.dash, "spawn.json"), "utf8");
    const l0 = sb.leases().length;
    sb.hook("session-start.mjs", {});
    sb.hook("user-prompt.mjs", {});
    assert.equal(sb.leases().length, l0, "{} created a lease");
    assert.equal(readFileSync(join(sb.dash, "spawn.json"), "utf8"), spawnBefore, "{} triggered a spawn");

    // subagent-start refreshes the lease heartbeat.
    const lf = join(sb.dash, "leases", "s-sess-S");
    assert.ok(existsSync(lf));
    const older = new Date(Date.now() - 60000);
    utimesSync(lf, older, older);
    const m0 = statSync(lf).mtimeMs;
    const sa = sb.hook("subagent-start.mjs", { session_id: "sess-S", agent_type: "general-purpose", cwd: REPO });
    assert.equal(sa.status, 0);
    assert.ok(statSync(lf).mtimeMs > m0 + 30000, "subagent-start did not touch the lease");
  });

  test("{} stdin means no lease and no spawn on a clean dir", async (t) => {
    const sb = await sandbox(t);
    for (const h of ["session-start.mjs", "user-prompt.mjs", "subagent-start.mjs", "session-end.mjs"]) {
      assert.equal(sb.hook(h, {}).status, 0, h);
    }
    await sleep(1000);
    assert.deepEqual(sb.leases(), []);
    assert.ok(!existsSync(join(sb.dash, "spawn.json")));
    assert.equal(await sb.health(), null);
  });

  test("lease expiry, pruning and id sanitising", async (t) => {
    const sb = await sandbox(t);
    const lc = await import(repoUrl("scripts/dashboard/lifecycle.mjs"));
    const saved = process.env.AGENTS_CREW_LOG_DIR;
    process.env.AGENTS_CREW_LOG_DIR = sb.logDir; // no awaits below: nothing else sees this
    try {
      assert.equal(lc.touchLease("old"), true);
      assert.equal(lc.touchLease("new"), true);
      const old = new Date(Date.now() - 3 * 3600 * 1000);
      utimesSync(join(sb.dash, "leases", "s-old"), old, old);
      assert.equal(lc.liveLeaseCount(), 1);
      assert.equal(lc.liveLeaseCount({ prune: true }), 1);
      assert.ok(!existsSync(join(sb.dash, "leases", "s-old")), "expired lease not pruned");
      assert.equal(lc.touchLease("../../evil id!"), true);
      assert.ok(existsSync(join(sb.dash, "leases", "s-evilid")));
      assert.equal(lc.touchLease("!!!"), false);
      assert.equal(lc.touchLease(undefined), false);
      lc.removeLease("new");
      assert.ok(!existsSync(join(sb.dash, "leases", "s-new")));
    } finally {
      if (saved === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
      else process.env.AGENTS_CREW_LOG_DIR = saved;
    }
  });

  test("busy port: reported, no respawn; recovers after the port frees", { timeout: 60000 }, async (t) => {
    const sb = await sandbox(t);
    const holder = net.createServer((s) => s.destroy());
    await new Promise((r) => holder.listen(sb.port, "127.0.0.1", r));
    t.after(() => holder.close());

    const input = { session_id: "busytest", cwd: REPO, source: "startup", hook_event_name: "SessionStart" };
    sb.hook("session-start.mjs", input);
    const busyFile = join(sb.dash, "port-busy.json");
    assert.ok(await sb.waitFor(() => existsSync(busyFile), 30000), "port-busy.json not written");
    assert.notEqual(JSON.parse(readFileSync(busyFile, "utf8")).ours, true); // foreign holder

    const spawn1 = readFileSync(join(sb.dash, "spawn.json"), "utf8");
    const o = sb.hook("session-start.mjs", input);
    assert.match(o.json.systemMessage, new RegExp(`dashboard \\(port ${sb.port} busy`));
    assert.equal(readFileSync(join(sb.dash, "spawn.json"), "utf8"), spawn1, "respawned while busy");
    assert.equal(sb.info(), null);

    // Free the port, clear the marker, bypass the spawn throttle: a server comes up.
    await new Promise((r) => holder.close(r));
    await sleep(100);
    rmSync(busyFile, { force: true });
    writeFileSync(join(sb.dash, "spawn.json"), JSON.stringify({ lastSpawnAt: 0 }));
    sb.hook("session-start.mjs", input);
    const h = await sb.waitHealth(30000);
    assert.ok(h?.ok, "server did not start after the port freed");
    sb.hook("session-end.mjs", { session_id: "busytest" });
    assert.ok(await sb.waitFor(() => !isAlive(h.pid), 30000), "server did not exit after the last session ended");
  });

  test("manual-mode dashboard on the port counts as ours", { timeout: 60000 }, async (t) => {
    const sb = await sandbox(t);
    const man = spawn(process.execPath, [join(REPO, "scripts", "dashboard", "server.mjs"), "--port", String(sb.port)], {
      env: sb.env,
      stdio: "ignore",
      windowsHide: true,
    });
    t.after(() => {
      try {
        man.kill();
      } catch {}
    });
    assert.ok(await sb.waitHealth(30000), "manual server did not start");

    // The manual server's own info file (fresh heartbeat) means: ours, nothing to spawn.
    assert.ok(await sb.waitFor(() => existsSync(join(sb.dash, "server-manual.json"))), "server-manual.json not written");
    assert.ok(!existsSync(join(sb.dash, "server.json")), "manual server must not write server.json");

    sb.hook("user-prompt.mjs", { session_id: "m1", prompt: "hello there friend" });
    const o = sb.hook("session-start.mjs", { session_id: "m1", cwd: REPO, source: "startup" });
    await sleep(1500);
    assert.ok(!existsSync(join(sb.dash, "spawn.json")), "spawned despite a manual dashboard");
    assert.match(o.json.systemMessage, new RegExp(`\\[on\\] dashboard http://127\\.0\\.0\\.1:${sb.port}/`));
  });

  test("fresh server-manual.json with a live pid: ensureServer does not spawn", async (t) => {
    const sb = await sandbox(t);
    mkdirSync(sb.dash, { recursive: true });
    writeFileSync(join(sb.dash, "server-manual.json"), JSON.stringify({ pid: process.pid, port: sb.port, startedAt: new Date().toISOString(), auto: false, token: "x" }));
    const o = sb.hook("session-start.mjs", { session_id: "mf1", cwd: REPO, source: "startup" });
    await sleep(1000);
    assert.ok(!existsSync(join(sb.dash, "spawn.json")), "spawned despite a fresh manual server");
    assert.match(o.json.systemMessage, new RegExp(`\\[on\\] dashboard http://127\\.0\\.0\\.1:${sb.port}/`));
    // Stale file: the old behaviour applies again.
    const old = new Date(Date.now() - 120000);
    utimesSync(join(sb.dash, "server-manual.json"), old, old);
    sb.hook("session-start.mjs", { session_id: "mf1", cwd: REPO, source: "startup" });
    assert.ok(await sb.waitFor(() => existsSync(join(sb.dash, "spawn.json")), 10000), "stale manual file should not block a spawn");
    assert.ok(await sb.waitHealth(), "the spawned server never answered"); // learns its pid, so cleanup stops it
  });

  test("AGENTS_CREW_UI=off: nothing spawned, no lease, no dashboard dir", async (t) => {
    const sb = await sandbox(t);
    const off = { AGENTS_CREW_UI: "off" };
    const s = sb.hook("session-start.mjs", { session_id: "sess-C", cwd: REPO }, off);
    assert.ok(s.json.systemMessage.includes("[off] dashboard (AGENTS_CREW_UI=off)"));
    sb.hook("user-prompt.mjs", { session_id: "sess-Z", prompt: "hello there", cwd: REPO }, off);
    sb.hook("subagent-start.mjs", { session_id: "sess-Z", agent_type: "x" }, off);
    sb.hook("crew-track.mjs", { session_id: "sess-Z", hook_event_name: "SubagentStop" }, off);
    await sleep(2000);
    assert.equal(await sb.health(), null);
    assert.ok(!existsSync(join(sb.dash, "server.json")));
    assert.deepEqual(sb.leases(), []);
  });
});

describe("dashboard status", () => {
  const status = (env, ...args) => spawnSync(process.execPath, [join(REPO, "scripts", "dashboard", "status.mjs"), ...args], { env, encoding: "utf8" }).stdout;

  test("--help prints usage, not the status", (t) => {
    const logDir = tempDir("crew-help-");
    t.after(() => rmTemp(logDir));
    const out = status(crewEnv(logDir), "--help");
    assert.match(out, /^Usage: crew dashboard/);
    assert.doesNotMatch(out, /^Dashboard:/m);
  });

  test("a server that crashes at start: its stderr is kept and named", { skip, timeout: 60000 }, async (t) => {
    const sb = await sandbox(t);
    writeFileSync(join(sb.logDir, "crew.db"), "not a database ".repeat(200));
    sb.hook("session-start.mjs", { session_id: "crash", cwd: REPO, source: "startup" });
    const log = join(sb.dash, "server-stderr.log");
    const env = crewEnv(sb.logDir, { AGENTS_CREW_UI: undefined, AGENTS_CREW_UI_PORT: String(sb.port) });
    assert.ok(await sb.waitFor(() => status(env).includes(log)), status(env));
    assert.match(status(env), /not running; the last start wrote errors to /);
  });
});
