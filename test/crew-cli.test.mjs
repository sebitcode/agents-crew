// Tests for the `crew` dispatcher and the server / update subcommands.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { REPO, crewEnv, randomPort, rmTemp, runNode, sqliteAvailable, tempDir } from "./helpers.mjs";

const CREW = join(REPO, "scripts", "crew.mjs");
const noSqlite = (await sqliteAvailable()) ? false : "node:sqlite missing";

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
    assert.ok(r.stdout.includes(REPO.replace(/[\\/]+$/, "")));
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

// Runs openDashboard with a fake opener; gives back what the opened program got and what was printed.
async function opened(info, port) {
  const { openDashboard } = await import("../scripts/cli/server.mjs");
  const calls = [];
  const printed = [];
  const log = console.log;
  const write = process.stdout.write;
  console.log = (...a) => printed.push(a.join(" "));
  process.stdout.write = (s) => (printed.push(String(s)), true);
  let error;
  try {
    await openDashboard(info, (cmd, args) => (calls.push([cmd, ...args]), { on() {}, unref() {} }), port);
  } catch (e) {
    error = e;
  } finally {
    console.log = log;
    process.stdout.write = write;
  }
  return { calls, printed: printed.join("\n"), error };
}

test("crew server open: the opened program gets a one-time code, never the token", async () => {
  const dir = tempDir();
  const saved = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = dir;
  const { createDashboardServer } = await import("../scripts/dashboard/server.mjs");
  const server = createDashboardServer({});
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const { calls, printed, error } = await opened({ url, token: server.token });
    assert.equal(error, undefined);
    assert.equal(calls.length, 1);
    const link = calls[0].at(-1);
    assert.ok(link.startsWith(`${url}#c=`), link);
    assert.doesNotMatch(calls[0].join(" "), /#t=/);
    assert.ok(!calls[0].join(" ").includes(server.token));
    const code = link.split("#c=")[1];
    assert.ok(!printed.includes(code) && !printed.includes(server.token), printed);
    const res = await fetch(url + "api/open-code/redeem", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    assert.deepEqual(await res.json(), { token: server.token });

    for (const bad of [undefined, "x".repeat(43)]) {
      const refused = await opened({ url, token: bad });
      assert.equal(refused.calls.length, 0, "never opened without a code");
      assert.match(refused.error.message, /no key for.*crew server open --port <n>/);
    }
  } finally {
    server.close();
    server.closeAllConnections();
    if (saved === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = saved;
    rmTemp(dir);
  }
});

// A stand-in server in its own process (it may get killed), with no key-giving route unless said. It writes
// the info file a server leaves and logs the requests it gets.
//   ours: an older dashboard. foreign: not a dashboard. faker: its health names another process (pid).
//   busy: drops every code request. flaky: drops the first one only. deaf: accepts the shutdown and stays.
const STAND_IN = `
import { createServer } from "node:http";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [dir, kind, other] = process.argv.slice(2);
const pid = Number(other) || process.pid;
const token = "a".repeat(43);
let asked = 0;
const server = createServer((req, res) => {
  appendFileSync(join(dir, "requests.txt"), req.method + " " + req.url + "\\n");
  const answer = (status, body) => (res.writeHead(status, { "Content-Type": "application/json", Connection: "close" }), res.end(JSON.stringify(body)));
  if (kind === "foreign") return answer(404, { error: "not found" });
  if (req.url === "/api/health") return answer(200, { ok: true, app: "agents-crew-dashboard", pid });
  if (req.url === "/api/open-code" && (kind === "busy" || kind === "flaky")) {
    return kind === "busy" || ++asked === 1 ? req.socket.destroy() : answer(200, { code: "c".repeat(43) });
  }
  if (kind === "imposter" && req.url === "/api/open-code") return answer(200, { code: "c".repeat(43) });
  if (kind !== "faker" && req.url === "/api/shutdown" && req.headers["x-crew-token"] === token) {
    if (kind !== "deaf") res.on("finish", () => process.exit(0));
    return answer(200, { ok: true });
  }
  answer(404, { error: "not found" });
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  mkdirSync(join(dir, "dashboard"), { recursive: true });
  writeFileSync(join(dir, "dashboard", "server-manual.json"), JSON.stringify({ pid, port, token, auto: false, version: "0.6.0", startedAt: new Date().toISOString() }));
  console.log(port);
});
`;

// Runs fn with a stand-in server and its own data folder, then stops whatever server is left there.
async function withStandIn(kind, fn, other = "") {
  const dir = tempDir();
  const script = join(dir, "stand-in.mjs");
  writeFileSync(script, STAND_IN);
  const saved = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = dir;
  const child = spawn(process.execPath, [script, dir, kind, String(other)], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise((resolve, reject) => {
      child.stdout.once("data", (d) => resolve(Number(d)));
      child.once("exit", () => reject(new Error("the stand-in did not start")));
    });
    await fn({ dir, child, url: `http://127.0.0.1:${port}/`, token: "a".repeat(43) });
  } finally {
    const { stopServer } = await import("../scripts/dashboard/lifecycle.mjs");
    child.kill(); // first: a stand-in that stays after a shutdown request would be waited for
    await stopServer();
    if (saved === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = saved;
    rmTemp(dir);
  }
}

test("crew server open: an old server is replaced and the page opens with a code", { skip: noSqlite, timeout: 60000 }, async () => {
  await withStandIn("ours", async ({ dir, child, url, token }) => {
    const { calls, printed, error } = await opened({ url, token });
    assert.equal(error, undefined);
    assert.ok(child.exitCode !== null || child.signalCode !== null, "the old server is gone");
    assert.ok(calls[0].at(-1).startsWith(`${url}#c=`), calls[0].at(-1));
    assert.deepEqual(printed.match(/Restarted[^\n]*/g)?.length, 1, printed);
    assert.doesNotMatch(printed, /crew server restart/);
    const info = JSON.parse(readFileSync(join(dir, "dashboard", "server-manual.json"), "utf8"));
    assert.notEqual(info.pid, child.pid);
    assert.ok(!calls[0].join(" ").includes(info.token));
    const res = await fetch(url + "api/open-code/redeem", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: calls[0].at(-1).split("#c=")[1] }) });
    assert.deepEqual(await res.json(), { token: info.token });
  });
});

const requests = (dir) => readFileSync(join(dir, "requests.txt"), "utf8");
const running = (child) => child.exitCode === null && child.signalCode === null;

test("crew server open: a process that is not our dashboard is left alone, and never opened", { timeout: 60000 }, async () => {
  await withStandIn("foreign", async ({ dir, child, url, token }) => {
    // The info file claims this port and pid; the health check still says it is not ours.
    for (const key of [token, undefined]) {
      const { calls, error } = await opened({ url, token: key });
      assert.equal(calls.length, 0);
      assert.match(error.message, /no key for.*crew server open --port <n>/);
    }
    assert.ok(running(child));
    assert.doesNotMatch(requests(dir), /shutdown/);
  });
});

test("crew server open: the process a faked health check names is not killed", { timeout: 60000 }, async () => {
  const victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await withStandIn(
      "faker",
      async ({ url, token }) => {
        const { calls, error } = await opened({ url, token });
        assert.equal(calls.length, 0);
        assert.match(error.message, /no key for/);
        assert.ok(running(victim));
        process.kill(victim.pid, 0); // throws when it is gone
      },
      victim.pid,
    );
  } finally {
    victim.kill();
  }
});

test("crew server open: a server of ours that stays after the shutdown request is not killed", { timeout: 60000 }, async () => {
  await withStandIn("deaf", async ({ dir, child, url, token }) => {
    const { calls, error } = await opened({ url, token });
    assert.equal(calls.length, 0);
    assert.match(error.message, /no key for|did not stop/);
    assert.match(requests(dir), /shutdown/);
    assert.ok(running(child));
    assert.ok(existsSync(join(dir, "dashboard", "server-manual.json")), "its key is kept");
  });
});

test("crew server open: no answer is retried once and never restarts the server", { timeout: 60000 }, async () => {
  await withStandIn("flaky", async ({ dir, child, url, token }) => {
    const { calls, error } = await opened({ url, token });
    assert.equal(error, undefined);
    assert.equal(calls[0].at(-1), `${url}#c=${"c".repeat(43)}`);
    assert.ok(running(child));
    assert.doesNotMatch(requests(dir), /shutdown/);
  });
  await withStandIn("busy", async ({ dir, child, url, token }) => {
    const { calls, error } = await opened({ url, token });
    assert.equal(calls.length, 0);
    assert.match(error.message, /did not answer/);
    assert.equal(requests(dir).match(/POST \/api\/open-code/g).length, 2);
    assert.ok(running(child));
    assert.doesNotMatch(requests(dir), /shutdown/);
  });
});

// A leftover info file plus a server that repeats its pid: the old key must not reach it.
async function refusesImposter(pid) {
  await withStandIn(
    "imposter",
    async ({ dir, url }) => {
      const { ensureStarted, openDashboard } = await import("../scripts/cli/server.mjs");
      const info = await ensureStarted(Number(new URL(url).port));
      assert.equal(info.token, undefined);
      const { calls, error } = await opened(info);
      assert.equal(calls.length, 0);
      assert.match(error.message, /no key for/);
      assert.doesNotMatch(requests(dir), /POST/, "nothing that carries the key");
    },
    pid,
  );
}

test("crew server open: a leftover file with a dead pid does not make a server ours", { skip: noSqlite, timeout: 60000 }, async () => {
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => gone.once("exit", resolve));
  await refusesImposter(gone.pid);
});

test("crew server open: the pid of another user's process does not make a server ours", { skip: noSqlite, timeout: 60000 }, async () => {
  const theirs = 999999;
  const kill = process.kill;
  process.kill = (pid, signal) => {
    if (pid !== theirs) return kill.call(process, pid, signal);
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  };
  try {
    await refusesImposter(theirs);
  } finally {
    process.kill = kill;
  }
});

test("crew server open --port: gets past a server it cannot use", { skip: noSqlite, timeout: 60000 }, async () => {
  await withStandIn("foreign", async ({ dir, child, url, token }) => {
    // A dead auto server's file must not hide the key of the new server.
    const left = { pid: child.pid, port: Number(new URL(url).port), token, auto: true, version: "0.6.0" };
    writeFileSync(join(dir, "dashboard", "server.json"), JSON.stringify(left));
    utimesSync(join(dir, "dashboard", "server.json"), new Date(0), new Date(0));
    const port = await new Promise((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const free = probe.address().port;
        probe.close(() => resolve(free));
      });
    });
    const { stopServer } = await import("../scripts/dashboard/lifecycle.mjs");
    try {
      const { calls, error } = await opened({ url, token }, port);
      assert.equal(error, undefined);
      assert.ok(calls[0].at(-1).startsWith(`http://127.0.0.1:${port}/#c=`), calls[0].at(-1));
      assert.ok(running(child));
    } finally {
      await stopServer({ match: (info) => info.port === port });
    }
  });
});

test("crew server start --auto is auto only with a live chat", async (t) => {
  if (!(await sqliteAvailable())) return t.skip("node:sqlite missing");
  const dir = tempDir();
  const env = crewEnv(dir, { AGENTS_CREW_UI: undefined });
  const lease = join(dir, "dashboard", "leases", "s-chat");
  const auto = async (...args) => {
    const port = String(await randomPort());
    const start = await crew(["server", "start", ...args, "--port", port], env);
    assert.equal(start.code, 0, start.stderr);
    const { running, auto } = JSON.parse((await crew(["server", "status", "--json"], env)).stdout);
    assert.equal((await crew(["server", "stop"], env)).code, 0);
    assert.equal(running, true);
    return auto === true;
  };
  try {
    assert.equal(await auto("--auto"), false); // no chat: it must not exit at once
    mkdirSync(dirname(lease), { recursive: true });
    writeFileSync(lease, "");
    assert.equal(await auto("--auto"), true);
    assert.equal(await auto(), false);
  } finally {
    await crew(["server", "stop"], env);
    rmTemp(dir);
  }
});

// The panel starts node in its own folder and names the repo, so that the repo cannot plant a program.
test("crew --cwd=<folder> as the first argument works from that folder", async () => {
  const dir = tempDir();
  try {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const env = crewEnv(join(dir, "data"));
    const r = await crew([`--cwd=${repo}`, "config", "path", "--repo"], env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), join(repo, ".agents-crew.json"));
  } finally {
    rmTemp(dir);
  }
});

test("crew --cwd refuses what is not an absolute existing folder", async () => {
  const dir = tempDir();
  try {
    const env = crewEnv(join(dir, "data"));
    const file = join(dir, "file");
    writeFileSync(file, "x");
    for (const bad of ["", ".", "sub", join(dir, "missing"), file]) {
      const r = await crew([`--cwd=${bad}`, "version"], env);
      assert.equal(r.code, 2, `${bad}: ${r.stdout}`);
      assert.match(r.stderr, /--cwd needs an absolute existing folder/);
      assert.equal(r.stdout, "");
    }
  } finally {
    rmTemp(dir);
  }
});

test("crew --cwd: a data folder inside that repo is still refused", async () => {
  const dir = tempDir();
  try {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    // Run from the test runner's folder, which the data folder is not inside of: only the repo can refuse it.
    const r = await crew([`--cwd=${repo}`, "log"], crewEnv(join(repo, "data")));
    assert.match(r.stderr, /inside this repo or the current folder/);
    assert.equal(existsSync(join(repo, "data")), false);
  } finally {
    rmTemp(dir);
  }
});
