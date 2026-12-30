import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, crewEnv, rmTemp, runNode, sqliteAvailable, tempDir } from "./helpers.mjs";

const noSqlite = (await sqliteAvailable()) ? false : "node:sqlite missing";
const base = tempDir();
const logDir = join(base, "log");
// Everything in this process uses temp folders, and no git config of the machine.
Object.assign(process.env, { AGENTS_CREW_LOG_DIR: logDir, GIT_CONFIG_GLOBAL: join(base, "nogit"), GIT_CONFIG_NOSYSTEM: "1" });
const { run } = await import("../scripts/cli/assets.mjs");
const { stopServer } = await import("../scripts/dashboard/lifecycle.mjs");
after(() => rmTemp(base));

const VERSION = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version;
const CODE = "c".repeat(43);
const HOSTILE = '-shots/a "b" & \'c\'/--help.png';
const root = join(base, "proj");
const transcript = join(base, "s1.jsonl");
mkdirSync(join(root, "out"), { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: root });
writeFileSync(join(root, "out", "a.png"), "x");
const line = (content, cwd = join(root, "out")) => JSON.stringify({ cwd, timestamp: "2026-01-01T00:00:00Z", message: { content } });
writeFileSync(transcript, `${line([{ type: "tool_use", id: "t1", name: "Write", input: { file_path: join(root, "out", "a.png") } }])}\n`);

// Runs the command in this process with a fake opener.
async function crew(argv) {
  const calls = [];
  const printed = [];
  const { write } = process.stdout;
  const error = process.stderr.write;
  const log = console.log;
  console.log = (...a) => printed.push(`${a.join(" ")}\n`);
  // Only text is ours: the test runner reports through stdout in binary.
  const taking = (real, stream) => (s, ...rest) => (typeof s === "string" ? (printed.push(s), true) : real.call(stream, s, ...rest));
  process.stdout.write = taking(write, process.stdout);
  process.stderr.write = taking(error, process.stderr);
  let code;
  try {
    code = await run(argv, (cmd, args) => (calls.push([cmd, ...args]), { on() {}, unref() {} }));
  } finally {
    console.log = log;
    process.stdout.write = write;
    process.stderr.write = error;
  }
  return { code, calls, printed: printed.join("") };
}

// A stand-in dashboard in its own process. It logs the body of each code request and answers it with
// answer.json when there is one.
const STAND_IN = `
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, version, stubborn] = process.argv.slice(2);
const token = "a".repeat(43);
const server = createServer((req, res) => {
  const answer = (status, body) => (res.writeHead(status, { "Content-Type": "application/json", Connection: "close" }), res.end(JSON.stringify(body)));
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/api/health") return answer(200, { ok: true, app: "agents-crew-dashboard", pid: process.pid });
    if (req.url === "/api/shutdown" && req.headers["x-crew-token"] === token && !stubborn) {
      res.on("finish", () => process.exit(0));
      return answer(200, { ok: true });
    }
    if (req.url !== "/api/open-code") return answer(404, { error: "not found" });
    appendFileSync(join(dir, "bodies.txt"), body + "\\n");
    const file = join(dir, "answer.json");
    if (existsSync(file)) return answer(...JSON.parse(readFileSync(file, "utf8")));
    answer(200, { code: "c".repeat(43), ...(body.includes('"open"') ? { target: true } : {}) });
  });
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  mkdirSync(join(dir, "dashboard"), { recursive: true });
  writeFileSync(join(dir, "dashboard", "server-manual.json"), JSON.stringify({ pid: process.pid, port, token, auto: false, version, startedAt: new Date().toISOString() }));
  console.log(port);
});
`;

async function withStandIn(version, fn, extra = []) {
  const dir = tempDir();
  const script = join(dir, "stand-in.mjs");
  writeFileSync(script, STAND_IN);
  process.env.AGENTS_CREW_LOG_DIR = dir;
  const child = spawn(process.execPath, [script, dir, version, ...extra], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise((resolve, reject) => {
      child.stdout.once("data", (d) => resolve(Number(d)));
      child.once("exit", () => reject(new Error("the stand-in did not start")));
    });
    process.env.AGENTS_CREW_UI_PORT = String(port); // never the port of a real dashboard
    const bodies = () => (existsSync(join(dir, "bodies.txt")) ? readFileSync(join(dir, "bodies.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
    await fn({ dir, child, port, url: `http://127.0.0.1:${port}/`, bodies });
  } finally {
    child.kill();
    await stopServer();
    delete process.env.AGENTS_CREW_UI_PORT;
    process.env.AGENTS_CREW_LOG_DIR = logDir;
    rmTemp(dir);
  }
}

test("crew assets chat: JSON, and one line each, with no server and no DB", async () => {
  const env = crewEnv(join(base, "chatlog"), { GIT_CONFIG_GLOBAL: join(base, "nogit") });
  const crewMjs = join(REPO, "scripts", "crew.mjs");
  const json = await runNode([crewMjs, "assets", "chat", "--transcript", transcript, "--json"], { env });
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), [{ name: "a.png", path: "out/a.png" }]);
  const text = await runNode([crewMjs, "assets", "chat", `--transcript=${transcript}`], { env });
  assert.equal(text.stdout, "out/a.png\n");
  assert.ok(!existsSync(join(base, "chatlog", "crew.db")) && !existsSync(join(base, "chatlog", "dashboard")));
});

test("crew assets: bad input is refused before any request", async () => {
  await withStandIn(VERSION, async ({ bodies }) => {
    const bad = [
      ["open"],
      ["open", "--path=a.png", "--ref=1.0"],
      ["open", "--ref=1.0"],
      ["open", `--transcript=${transcript}`, "--ref=../1"],
      ["open", "--transcript=s1.jsonl", "--ref=1.0"],
      ["open", "--transcript=\\\\host\\share\\s1.jsonl", "--ref=1.0"],
      ["open", "--path=a.png", "--repo=\\\\host\\share"],
      ["chat"],
    ];
    for (const argv of bad) {
      const res = await crew(argv);
      assert.equal(res.code, 2, `${argv.join(" ")}: ${res.printed}`);
      assert.equal(res.calls.length, 0);
    }
    const gone = await crew(["open", `--transcript=${join(base, "none.jsonl")}`, "--path=a.png"]);
    assert.equal(gone.code, 1, gone.printed);
    assert.deepEqual(bodies(), []);
  });
});

test("crew assets open: the target goes in the body, and only the code in the URL", async () => {
  await withStandIn(VERSION, async ({ url, bodies }) => {
    const cases = [
      // The root is that of the chat, though this folder is another repo and --repo names a third one.
      [[`--transcript=${transcript}`, `--path=${HOSTILE}`, `--repo=${base}`], { repo: root, path: HOSTILE, transcript }],
      [[`--repo=${root}`, "--path=out/a.png"], { repo: root, path: "out/a.png" }],
      [["--path=out/a.png"], { repo: REPO, path: "out/a.png" }],
      [[`--transcript=${transcript}`, "--ref=9.8.7"], { transcript, ref: "9.8.7" }],
    ];
    const saved = process.cwd();
    process.chdir(REPO);
    try {
      for (const [argv, open] of cases) {
        const res = await crew(["open", ...argv]);
        assert.equal(res.code, 0, res.printed);
        assert.equal(res.calls.length, 1);
        assert.equal(res.calls[0].at(-1), `${url}#c=${CODE}`);
        assert.doesNotMatch(res.calls[0].join(" "), /a\.png|help\.png|9\.8\.7|jsonl|aaaa/);
        assert.doesNotMatch(res.printed, /a\.png|help\.png|9\.8\.7|jsonl|cccc|aaaa/);
        const sent = bodies().at(-1).open;
        assert.deepEqual(Object.keys(sent), Object.keys(open));
        for (const [key, value] of Object.entries(open)) {
          if (key === "repo") assert.equal(realpathSync.native(sent[key]), realpathSync.native(value));
          else assert.equal(sent[key], value);
        }
      }
    } finally {
      process.chdir(saved);
    }
  });
});

test("crew assets open: an error answer is printed and nothing is opened", async () => {
  await withStandIn(VERSION, async ({ dir, child, bodies }) => {
    const answer = (status, error, code) => writeFileSync(join(dir, "answer.json"), JSON.stringify([status, { error, code }]));
    for (const [status, text, code] of [[404, "no such file", "NOT_FOUND"], [403, "a secret name", "HIDDEN"], [503, "git is not on PATH", "GIT_FAILED"]]) {
      answer(status, text, code);
      const res = await crew(["open", `--repo=${root}`, "--path=a.png"]);
      assert.equal(res.code, 1);
      assert.equal(res.calls.length, 0);
      assert.equal(res.printed, `crew assets: ${text}\n`);
    }
    answer(404, "not a listed repo", "UNKNOWN_REPO");
    const res = await crew(["open", `--repo=${root}`, "--path=a.png"]);
    assert.equal(res.code, 1);
    assert.match(res.printed, /does not know the repo .*proj yet\..*backed up.*dispatch.*crew todo add/);
    assert.equal(bodies().length, 4, "asked once each");
    assert.equal(child.exitCode, null, "the server is not restarted");
  });
});

test("crew assets open: a server older than the plugin is restarted", { skip: noSqlite, timeout: 60000 }, async () => {
  await withStandIn("0.6.0", async ({ dir, child, url, bodies }) => {
    const res = await crew(["open", `--transcript=${transcript}`, "--ref=9.8.7"]);
    assert.ok(child.exitCode !== null || child.signalCode !== null, "the old server is gone");
    assert.deepEqual(bodies(), [], "the old server was not asked for a code");
    assert.match(res.printed, /Restarted the dashboard server: the running one was older than the plugin/);
    const info = JSON.parse(readFileSync(join(dir, "dashboard", "server-manual.json"), "utf8"));
    assert.equal(info.version, VERSION);
    if (res.code === 0) assert.match(res.calls[0].at(-1), new RegExp(`^${url}#c=[A-Za-z0-9_-]{16,}$`));
  });
});

const NO_TARGET = JSON.stringify([200, { code: CODE }]);

test("crew assets open: a server that ignores the target is restarted once", { skip: noSqlite, timeout: 60000 }, async () => {
  await withStandIn(VERSION, async ({ dir, url, bodies }) => {
    writeFileSync(join(dir, "answer.json"), NO_TARGET);
    const res = await crew(["open", `--transcript=${transcript}`, "--path=out/a.png"]);
    assert.equal(bodies().length, 1, "the old server was asked once");
    assert.equal(res.code, 0, res.printed);
    assert.match(res.printed, /Restarted the dashboard server: the running one could not show this file/);
    assert.equal(res.calls.length, 1);
    assert.match(res.calls[0].at(-1), new RegExp(`^${url}#c=[A-Za-z0-9_-]{16,}$`));
    assert.ok(!res.calls[0].at(-1).endsWith(CODE), "the code of the new server");
  });
});

test("crew assets open: when the target stays ignored, an error and no browser", { timeout: 60000 }, async () => {
  await withStandIn(VERSION, async ({ dir, bodies }) => {
    writeFileSync(join(dir, "answer.json"), NO_TARGET);
    const res = await crew(["open", `--transcript=${transcript}`, "--path=out/a.png"]);
    assert.equal(res.code, 1, res.printed);
    assert.equal(res.calls.length, 0);
    assert.match(res.printed, /does not take a file to show.*crew server restart/);
    assert.equal(bodies().length, 1);
  }, ["stubborn"]);
});

test("crew server open: a server that replaced the one seen at the start is used, not stopped", { timeout: 60000 }, async () => {
  await withStandIn(VERSION, async ({ child, url }) => {
    const { openDashboard } = await import("../scripts/cli/server.mjs");
    const calls = [];
    const log = console.log;
    console.log = () => {};
    try {
      // Seen at the start: another process, whose key the server on the port does not take.
      await openDashboard({ url, pid: 999999 }, (cmd, args) => (calls.push([cmd, ...args]), { on() {}, unref() {} }));
    } finally {
      console.log = log;
    }
    assert.ok(child.exitCode === null && child.signalCode === null, "not stopped");
    assert.equal(calls[0].at(-1), `${url}#c=${CODE}`);
  });
});

test("crew assets open: the real server takes the target, also of a repo it does not know", { skip: noSqlite, timeout: 60000 }, async () => {
  const dir = tempDir();
  process.env.AGENTS_CREW_LOG_DIR = dir;
  const { createDashboardServer } = await import("../scripts/dashboard/server.mjs");
  const { openDb } = await import("../scripts/lib/crew-db.mjs");
  let db;
  const server = createDashboardServer({});
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    mkdirSync(join(dir, "dashboard"), { recursive: true });
    writeFileSync(join(dir, "dashboard", "server-manual.json"), JSON.stringify({ pid: process.pid, port, token: server.token, auto: false, version: VERSION }));
    // No database yet, then one: the command waits for it.
    setTimeout(async () => server.setDb((db = await openDb(join(dir, "crew.db")))), 700);
    const redeemed = async (res) => {
      assert.equal(res.code, 0, res.printed);
      const code = res.calls[0].at(-1).split("#c=")[1];
      const answer = await fetch(`http://127.0.0.1:${port}/api/open-code/redeem`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
      return (await answer.json()).open;
    };
    const first = await redeemed(await crew(["open", `--transcript=${transcript}`, "--path=out/a.png"]));
    assert.deepEqual([first.path, first.name, first.repo], ["out/a.png", "a.png", undefined]);

    // Without a transcript the repo must be known.
    const argv = ["open", `--repo=${root}`, "--path=out/a.png"];
    const unknown = await crew(argv);
    assert.equal(unknown.code, 1, unknown.printed);
    assert.match(unknown.printed, /does not know the repo/);

    // What the message advises.
    execFileSync(process.execPath, [join(REPO, "scripts", "crew.mjs"), "todo", "add", "look at the shots"], { cwd: root, env: crewEnv(dir), stdio: "pipe" });
    assert.equal((await redeemed(await crew(argv))).path, "out/a.png");
  } finally {
    server.close();
    server.closeAllConnections();
    db?.close();
    process.env.AGENTS_CREW_LOG_DIR = logDir;
    rmTemp(dir);
  }
});
