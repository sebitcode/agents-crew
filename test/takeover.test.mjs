// Slow: a newer auto server replaces an older one, and `crew server restart` keeps the mode. Temp log dirs and random ports only.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { REPO, crewEnv, isAlive, rmTemp, runHook, sleep, sqliteAvailable, tempDir } from "./helpers.mjs";

const skip = (await sqliteAvailable()) ? false : "node:sqlite unavailable (needs Node 22.13+)";
const SERVER = join(REPO, "scripts", "dashboard", "server.mjs");
const VERSION = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version;

// A port the OS hands out: a random number can fall in a range Windows reserves (EACCES).
const freePort = () =>
  new Promise((resolve) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// One sandbox per test. Every server it starts is killed after the test.
async function sandbox(t) {
  const logDir = tempDir("crew-take-");
  const dash = join(logDir, "dashboard");
  mkdirSync(join(dash, "leases"), { recursive: true });
  writeFileSync(join(dash, "leases", "s-keep"), ""); // a live chat: auto servers stay up
  const port = await freePort();
  const env = crewEnv(logDir, { AGENTS_CREW_UI: undefined, AGENTS_CREW_UI_PORT: String(port) });
  const children = [];
  const pids = new Set();
  const sb = {
    dash,
    port,
    info(name = "server.json") {
      try {
        return JSON.parse(readFileSync(join(dash, name), "utf8"));
      } catch {
        return null;
      }
    },
    start(args = ["--auto"], nodeArgs = []) {
      const child = spawn(process.execPath, [...nodeArgs, SERVER, ...args, "--port", String(port)], { env, stdio: "ignore", windowsHide: true });
      children.push(child);
      return child;
    },
    async health() {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000), headers: { connection: "close" } });
        return await r.json();
      } catch {
        return null;
      }
    },
    async waitFor(fn, ms = 30000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (await fn()) return true;
        await sleep(100);
      }
      return false;
    },
    // Starts a server and rewrites its info file as another plugin version would have written it.
    async running(version, args, name = "server.json") {
      const child = sb.start(args);
      assert.ok(await sb.waitFor(async () => (await sb.health())?.pid === child.pid && sb.info(name)?.pid === child.pid), "server did not start");
      const info = sb.info(name);
      if (version === undefined) delete info.version;
      else info.version = version;
      writeFileSync(join(dash, name), JSON.stringify(info));
      return child;
    },
    // What a chat of this plugin version does on a prompt.
    hook() {
      const r = runHook("user-prompt.mjs", { session_id: "keep", prompt: "hello there" }, env);
      assert.equal(r.status, 0);
      const spawned = sb.info("spawn.json") !== null;
      return { ...r, spawned };
    },
    restart() {
      const r = spawnSync(process.execPath, [join(REPO, "scripts", "crew.mjs"), "server", "restart", "--port", String(port)], { env, encoding: "utf8", windowsHide: true, timeout: 60000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return r.stdout;
    },
    // The server a hook spawned: wait for it, and remember it for cleanup.
    async successor(oldPid) {
      let pid;
      assert.ok(
        await sb.waitFor(async () => {
          pid = (await sb.health())?.pid;
          return pid && pid !== oldPid && sb.info()?.pid === pid;
        }),
        "no new server took over",
      );
      pids.add(pid);
      return pid;
    },
  };
  t.after(async () => {
    const last = (await sb.health())?.pid;
    // Only a pid that a real server also recorded: never kill a made-up one.
    if (last && (last === sb.info()?.pid || last === sb.info("server-manual.json")?.pid)) pids.add(last);
    for (const c of children) if (c.exitCode === null) c.kill();
    for (const p of pids) if (isAlive(p)) process.kill(p);
    await sb.waitFor(() => children.every((c) => !isAlive(c.pid)) && [...pids].every((p) => !isAlive(p)), 5000);
    rmTemp(logDir);
  });
  return sb;
}

const exited = (child) => new Promise((r) => (child.exitCode !== null ? r(child.exitCode) : child.once("exit", r)));

describe("dashboard takeover", { skip }, () => {
  for (const [label, version] of [["older version", "0.0.1"], ["missing version", undefined]]) {
    test(`${label}: a hook replaces the auto server`, { timeout: 90000 }, async (t) => {
      const sb = await sandbox(t);
      const old = await sb.running(version);
      const h = sb.hook();
      assert.ok(h.spawned, "hook spawned nothing");
      assert.ok(h.ms < 5000, `hook took ${h.ms}ms`);
      const pid = await sb.successor(old.pid);
      await exited(old);
      assert.equal(sb.info().version, VERSION);
      assert.equal(sb.info().pid, pid);
    });
  }

  for (const [label, version] of [["equal", VERSION], ["newer", "999.0.0"]]) {
    test(`${label} version: left alone`, { timeout: 60000 }, async (t) => {
      const sb = await sandbox(t);
      const old = await sb.running(version);
      assert.equal(sb.hook().spawned, false);
      assert.equal(await exited(sb.start()), 0); // even a server started by hand-off gives up
      assert.equal((await sb.health())?.pid, old.pid);
      assert.equal(sb.info().pid, old.pid);
    });
  }

  test("manual server: left alone", { timeout: 60000 }, async (t) => {
    const sb = await sandbox(t);
    const old = await sb.running(undefined, [], "server-manual.json");
    assert.equal(sb.hook().spawned, false);
    assert.equal(await exited(sb.start()), 0);
    assert.equal((await sb.health())?.pid, old.pid);
  });

  test("two simultaneous takeovers: exactly one new server", { timeout: 90000 }, async (t) => {
    const sb = await sandbox(t);
    const old = await sb.running("0.0.1");
    const both = [sb.start(), sb.start()];
    await exited(old);
    const loser = await Promise.race(both.map(async (c) => ({ c, code: await exited(c) })));
    assert.equal(loser.code, 0);
    const winner = both.find((c) => c !== loser.c);
    assert.ok(await sb.waitFor(async () => (await sb.health())?.pid === winner.pid && sb.info()?.pid === winner.pid));
    assert.equal(winner.exitCode, null);
  });

  for (const [label, args, name, lease, mode] of [
    ["auto with a live lease stays auto", ["--auto"], "server.json", true, "auto"],
    ["auto without a lease becomes manual", ["--auto"], "server.json", false, "manual"],
    ["manual stays manual", [], "server-manual.json", true, "manual"],
  ]) {
    test(`restart: ${label}`, { timeout: 90000 }, async (t) => {
      const sb = await sandbox(t);
      const old = await sb.running(VERSION, args, name);
      // The running auto server keeps its own lease check at 15s, far longer than this takes.
      if (!lease) rmSync(join(sb.dash, "leases", "s-keep"));
      const stdout = sb.restart();
      await exited(old);
      const file = mode === "auto" ? "server.json" : "server-manual.json";
      const pid = (await sb.health())?.pid;
      assert.ok(pid && pid !== old.pid, "no new server");
      assert.ok(await sb.waitFor(() => sb.info(file)?.pid === pid), `not a ${mode} server`);
      assert.equal(sb.info(file).auto, mode === "auto");
      assert.equal(stdout.includes("It runs until `crew server stop`."), mode === "manual");
    });
  }

  test("new server cannot open the db: old server stays, no retry for a while", { timeout: 60000 }, async (t) => {
    const sb = await sandbox(t);
    const old = await sb.running("0.0.1");
    const broken = join(sb.dash, "broken-sqlite.cjs");
    writeFileSync(broken, 'require("node:sqlite").DatabaseSync = class { constructor() { throw new Error("broken db"); } };\nrequire("node:module").syncBuiltinESMExports();\n');
    assert.equal(await exited(sb.start(["--auto"], ["--require", broken])), 1);
    assert.equal((await sb.health())?.pid, old.pid);
    assert.equal(sb.info().pid, old.pid);
    assert.equal(sb.info("takeover-failed.json").pid, old.pid);
    assert.equal(sb.hook().spawned, false);
  });

  test("failed takeover: holder untouched, no retry for a while", { timeout: 60000 }, async (t) => {
    const sb = await sandbox(t);
    // The port answers as a dashboard with another pid, so stopServer must refuse. It also stands for a foreign process.
    let shutdowns = 0;
    const holder = createServer((req, res) => {
      if (req.url === "/api/shutdown") shutdowns++;
      res.end(JSON.stringify({ ok: true, app: "agents-crew-dashboard", pid: 2147480000 }));
    });
    await new Promise((r) => holder.listen(sb.port, "127.0.0.1", r));
    t.after(() => {
      holder.closeAllConnections();
      holder.close();
    });
    const info = { pid: process.pid, port: sb.port, auto: true, token: "x".repeat(32) };
    writeFileSync(join(sb.dash, "server.json"), JSON.stringify(info));
    assert.equal(await exited(sb.start()), 0);
    assert.equal(shutdowns, 0);
    assert.deepEqual(sb.info(), info);
    assert.equal(sb.info("takeover-failed.json").pid, process.pid);
    assert.equal(sb.hook().spawned, false);
    assert.ok(!existsSync(join(sb.dash, "spawn.json")));
  });
});
