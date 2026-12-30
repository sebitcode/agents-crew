// Dashboard write API: token guard, agents routes, shutdown, and lifecycle stop/start. Temp dirs only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { REPO, crewEnv, isAlive, randomPort, repoUrl, rmTemp, sleep, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS_SQLITE = await sqliteAvailable();
const skip = HAS_SQLITE ? false : "node:sqlite unavailable (needs Node 22.13+)";

const root = tempDir("crew-dash-write-");
const saved = { log: process.env.AGENTS_CREW_LOG_DIR, claude: process.env.CLAUDE_CONFIG_DIR };
// Set before any import so nothing touches the real log or the real ~/.claude.
const logDir = join(root, "log");
const claudeDir = join(root, "claude");
process.env.AGENTS_CREW_LOG_DIR = logDir;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
after(() => {
  for (const [k, v] of [["AGENTS_CREW_LOG_DIR", saved.log], ["CLAUDE_CONFIG_DIR", saved.claude]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(root);
});

// Raw request: lets the test set Host, Origin and Sec-Fetch-Site, which fetch() forbids.
function raw(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("dashboard write API (in process)", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const server = createDashboardServer({});
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const token = server.token;
  after(async () => {
    await new Promise((res) => {
      server.close(res);
      server.closeAllConnections();
    });
  });

  const json = (obj) => JSON.stringify(obj);
  const write = (path, { method = "POST", body, headers = {}, auth = true } = {}) =>
    raw(port, path, {
      method,
      body,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(auth ? { "X-Crew-Token": token } : {}),
        ...headers,
      },
    });
  const good = { id: "crew-mine", description: "My helper. Use for tests.", tools: "Read, Grep", body: "You are mine." };

  test("token is long and random", () => {
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(createDashboardServer({}).token, token);
  });

  test("GET / never carries the token, no-store", async () => {
    for (const path of ["/", "/index.html", "/app.js", "/api/health", "/api/agents"]) {
      const r = await raw(port, path);
      assert.equal(r.status, 200, path);
      assert.ok(!r.text.includes(token), `token must not appear in ${path}`);
      assert.ok(!r.text.includes("crew-token\" content"), `no token meta tag in ${path}`);
    }
    for (const path of ["/", "/index.html"]) {
      const r = await raw(port, path);
      assert.equal(r.headers["cache-control"], "no-store");
      assert.match(r.headers["content-security-policy"], /default-src 'self'/);
    }
  });

  test("a write without the header is refused even though the page is readable", async () => {
    const r = await write("/api/agents", { body: json(good), auth: false });
    assert.equal(r.status, 403);
  });

  test("guard: missing token, wrong token, bad origin, cross-site, bad host", async () => {
    const body = json(good);
    const cases = [
      { name: "no token", auth: false },
      { name: "wrong token", headers: { "X-Crew-Token": "x".repeat(token.length) } },
      { name: "short token", headers: { "X-Crew-Token": token.slice(1) } },
      { name: "evil origin", headers: { Origin: "http://evil.example" } },
      { name: "other port origin", headers: { Origin: `http://127.0.0.1:${port + 1}` } },
      { name: "null origin", headers: { Origin: "null" } },
      { name: "cross-site", headers: { "Sec-Fetch-Site": "cross-site" } },
      { name: "same-site", headers: { "Sec-Fetch-Site": "same-site" } },
      { name: "none", headers: { "Sec-Fetch-Site": "none" } },
      { name: "bad host", headers: { Host: "evil.example" } },
    ];
    for (const c of cases) {
      const r = await write("/api/agents", { body, auth: c.auth ?? true, headers: c.headers ?? {} });
      assert.equal(r.status, 403, c.name);
      assert.equal(typeof r.json?.error, "string", c.name);
    }
    for (const path of ["/api/shutdown", "/api/agents/crew-builder/disable", "/api/nope"]) {
      assert.equal((await write(path, { auth: false })).status, 403, path);
    }
    assert.equal(existsSync(join(logDir, "agents", "crew-mine.md")), false, "a refused request must not write");
    assert.equal(server.listening, true, "a refused shutdown must not stop the server");
  });

  test("good origins pass the guard", async () => {
    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
      const r = await write("/api/agents/crew-builder/enable", { headers: { Origin: origin, "Sec-Fetch-Site": "same-origin" } });
      assert.equal(r.status, 200, origin + " " + r.text);
    }
  });

  test("body checks: 415, 413, 400", async () => {
    const r1 = await write("/api/agents", { body: json(good), headers: { "Content-Type": "text/plain" } });
    assert.equal(r1.status, 415);
    const big = json({ ...good, body: "x".repeat(70 * 1024) });
    let r2;
    try {
      r2 = await write("/api/agents", { body: big });
    } catch (e) {
      r2 = { status: e.code };
    }
    assert.equal(r2.status, 413);
    const r3 = await write("/api/agents", { body: "{not json" });
    assert.equal(r3.status, 400);
    const r4 = await write("/api/agents", { body: "[1,2]" });
    assert.equal(r4.status, 400);
    assert.equal(existsSync(join(logDir, "agents", "crew-mine.md")), false);
  });

  test("bad id is 400, bad encoding is 400, unknown routes 404, wrong method 405", async () => {
    const r1 = await write("/api/agents", { body: json({ ...good, id: "../evil" }) });
    assert.equal(r1.status, 400);
    assert.equal(r1.json.code, "BAD_ID");
    assert.equal((await write("/api/agents/%E0%A4%A", { method: "PUT", body: "{}" })).status, 400);
    assert.equal((await write("/api/agents/Bad%20Id", { method: "PUT", body: json({ body: "x" }) })).status, 400);
    assert.equal((await write("/api/nope")).status, 404);
    assert.equal((await write("/api/agents/a/b/c")).status, 404);
    assert.equal((await write("/api/agents/crew-builder/explode")).status, 404);
    const r405 = await write("/api/agents", { method: "PUT", body: "{}" });
    assert.equal(r405.status, 405);
    assert.equal(r405.headers.allow, "GET, POST");
    assert.equal((await write("/api/shutdown", { method: "DELETE" })).status, 405);
    // Read-only routes stay 405, with or without a token.
    assert.equal((await write("/api/summary")).status, 405);
    assert.equal((await write("/api/health", { auth: false })).status, 405);
    assert.equal((await raw(port, "/api/agents/crew-builder/enable")).status, 405);
  });

  test("add, list, get, edit, delete", async () => {
    const add = await write("/api/agents", { body: json(good) });
    assert.equal(add.status, 201, add.text);
    assert.equal(add.json.id, "crew-mine");
    assert.equal(add.json.restartNeeded, true);
    assert.ok(add.json.sync && typeof add.json.sync === "object", "sync result included");
    assert.ok(existsSync(join(claudeDir, "agents", "crew-mine.md")), "synced to CLAUDE_CONFIG_DIR");

    const dup = await write("/api/agents", { body: json(good) });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, "EXISTS");

    const list = await raw(port, "/api/agents");
    assert.equal(list.status, 200);
    assert.ok(list.json.some((a) => a.id === "crew-mine"), "listed");
    assert.ok(list.json.some((a) => a.id === "crew-builder"), "plugin agents listed");

    const one = await raw(port, "/api/agents/crew-mine");
    assert.equal(one.status, 200);
    assert.equal(one.json.id, "crew-mine");
    assert.equal((await raw(port, "/api/agents/crew-nobody")).status, 404);

    const edit = await write("/api/agents/crew-mine", { method: "PUT", body: json({ body: "You are edited." }) });
    assert.equal(edit.status, 200, edit.text);
    assert.equal(edit.json.restartNeeded, true);
    assert.match(readFileSync(join(logDir, "agents", "crew-mine.md"), "utf8"), /You are edited\./);
    const badEdit = await write("/api/agents/crew-mine", { method: "PUT", body: json({ name: "x" }) });
    assert.equal(badEdit.status, 400);

    const del = await write("/api/agents/crew-mine", { method: "DELETE" });
    assert.equal(del.status, 200, del.text);
    assert.equal(del.json.restartNeeded, true);
    assert.equal(existsSync(join(logDir, "agents", "crew-mine.md")), false);
    assert.equal((await write("/api/agents/crew-mine", { method: "DELETE" })).status, 404);
  });

  test("protected role: 409 PROTECTED, force passes; enable and reset", async () => {
    const r1 = await write("/api/agents/crew-builder/disable", { body: "{}" });
    assert.equal(r1.status, 409);
    assert.equal(r1.json.code, "PROTECTED");
    const r1b = await write("/api/agents/crew-builder/disable");
    assert.equal(r1b.status, 409, "no body is the same as {}");
    const r2 = await write("/api/agents/crew-builder/disable", { body: json({ force: true }) });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.json.disabled, true);
    assert.equal(r2.json.restartNeeded, true);
    const r3 = await write("/api/agents/crew-builder/enable");
    assert.equal(r3.status, 200);
    assert.equal(r3.json.disabled, false);

    const del = await write("/api/agents/crew-builder", { method: "DELETE" });
    assert.equal(del.status, 409);
    assert.equal(del.json.code, "PROTECTED");
    const delForce = await write("/api/agents/crew-builder?force=1", { method: "DELETE" });
    assert.equal(delForce.status, 200, delForce.text);
    assert.equal((await write("/api/agents/crew-builder/enable")).status, 200);

    const ov = await write("/api/agents/crew-builder", { method: "PUT", body: json({ description: "Overridden builder. Use for tests." }) });
    assert.equal(ov.status, 200, ov.text);
    assert.equal(ov.json.source, "override");
    const reset = await write("/api/agents/crew-builder/reset");
    assert.equal(reset.status, 200, reset.text);
    assert.equal(reset.json.source, "plugin");
    assert.equal((await write("/api/agents/crew-builder/reset")).status, 404, "no override left");
  });

  test("errors carry no stack or path", async () => {
    const r = await write("/api/agents/crew-builder/disable", { body: "{}" });
    assert.ok(!r.text.includes(REPO) && !r.text.includes(logDir) && !/\bat \w+ \(/.test(r.text), r.text);
  });

  test("shutdown answers, then closes the server", async () => {
    let called = 0;
    const s2 = createDashboardServer({ token: "t".repeat(32), onShutdown: () => called++ });
    await new Promise((r) => s2.listen(0, "127.0.0.1", r));
    const p2 = s2.address().port;
    assert.equal(s2.token, "t".repeat(32));
    const bad = await raw(p2, "/api/shutdown", { method: "POST", headers: { "X-Crew-Token": token } });
    assert.equal(bad.status, 403);
    const ok = await raw(p2, "/api/shutdown", { method: "POST", headers: { "X-Crew-Token": "t".repeat(32) } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { ok: true });
    await sleep(100);
    assert.equal(called, 1);
    await new Promise((res) => {
      s2.close(res);
      s2.closeAllConnections();
    });

    // Default: no onShutdown, the server closes itself.
    const s3 = createDashboardServer({});
    await new Promise((r) => s3.listen(0, "127.0.0.1", r));
    const p3 = s3.address().port;
    const closed = new Promise((r) => s3.on("close", r));
    assert.equal((await raw(p3, "/api/shutdown", { method: "POST", headers: { "X-Crew-Token": s3.token } })).status, 200);
    await closed;
    assert.equal(s3.listening, false);
  });
});

describe("dashboard project write API", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const todos = await import(repoUrl("scripts/lib/todos.mjs"));
  const mem = await import(repoUrl("scripts/lib/memories.mjs"));
  const file = join(root, "project.db");
  const db = await openDb(file);
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  after(async () => {
    await new Promise((res) => {
      server.close(res);
      server.closeAllConnections();
    });
    db.close();
  });

  const repo = join(root, "repo");
  const todo = todos.addTodo(db, { repo, text: "write the docs" }).id;
  const memory = mem.addMemory(db, { repo, kind: "gotcha", rule: "run the linter first", why: "w", triggers: [{ type: "always" }] }).id;
  const call = (path, { method = "POST", body, headers = {}, auth = true } = {}) =>
    raw(port, path, {
      method,
      body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(auth ? { "X-Crew-Token": server.token } : {}),
        ...headers,
      },
    });
  const put = (id, body, o = {}) => call(`/api/todos/${id}`, { method: "PUT", body, ...o });
  const routes = () => [
    [`/api/todos/${todo}`, "PUT", { status: "done" }],
    [`/api/memories/${memory}/retire`, "POST", {}],
    [`/api/memories/${memory}/restore`, "POST", {}],
  ];

  test("guard, body checks and wrong method on every route", async () => {
    for (const [path, method, body] of routes()) {
      for (const o of [{ auth: false }, { headers: { Origin: "http://evil.example" } }, { headers: { Host: "evil.example" } }, { headers: { "Sec-Fetch-Site": "cross-site" } }]) {
        assert.equal((await call(path, { method, body, ...o })).status, 403, path);
      }
      assert.equal((await call(path, { method, body, headers: { "Content-Type": "text/plain" } })).status, 415, path);
      assert.equal((await call(path, { method, body: "{nope" })).status, 400, path);
      for (const bad of ["GET", "DELETE"]) {
        const r = await call(path, { method: bad });
        assert.equal(r.status, 405, path);
        assert.equal(r.headers.allow, method, path);
      }
    }
    assert.equal(todos.getTodo(db, todo).status, "open");
    assert.equal(mem.getMemory(db, memory).superseded_by, null);
  });

  test("a locked database gives a quick 503, then the write works", async () => {
    const other = await openDb(file);
    try {
      other.exec("BEGIN IMMEDIATE");
      const t0 = Date.now();
      const r = await put(todo, { status: "doing" });
      const ms = Date.now() - t0;
      other.exec("ROLLBACK");
      assert.equal(r.status, 503, r.text);
      assert.equal(r.json.code, "BUSY");
      assert.ok(ms < 2500, `took ${ms} ms`); // the default wait is 5000
      assert.equal(Number(Object.values(db.prepare("PRAGMA busy_timeout").get())[0]), 5000);
      assert.equal((await put(todo, { status: "open" })).status, 200);
    } finally {
      other.close();
    }
  });

  test("PUT todo: success, 400, 404, 409", async () => {
    for (const status of ["doing", "blocked", "done"]) {
      const r = await put(todo, { status });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.status, status);
      assert.equal(r.json.overdue, false);
      assert.ok(!("source" in r.json));
    }
    assert.ok(todos.getTodo(db, todo).done_at);
    for (const [id, body] of [["x", { status: "open" }], ["0", { status: "open" }], [todo, {}], [todo, { status: "gone" }], [todo, { status: "open", text: "changed" }]]) {
      const r = await put(id, body);
      assert.equal(r.status, 400, r.text);
      assert.equal(typeof r.json.error, "string");
    }
    assert.equal(todos.getTodo(db, todo).text, "write the docs");
    assert.equal((await put(999, { status: "open" })).status, 404);
    const twin = todos.addTodo(db, { repo, text: "write the docs" }).id;
    const clash = await put(todo, { status: "open" });
    assert.equal(clash.status, 409);
    assert.match(clash.json.error, new RegExp(`same text already in todo T${twin}`));
  });

  test("retire and restore: round trip and every refusal", async () => {
    const act = (id, action, body = {}) => call(`/api/memories/${id}/${action}`, { body });
    const r = await act(memory, "retire");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { id: memory, retired: true });
    assert.equal(mem.getMemory(db, memory).superseded_by, 0);
    assert.equal((await act(memory, "retire")).status, 409);
    const back = await act(memory, "restore");
    assert.equal(back.status, 200, back.text);
    assert.equal(back.json.rule, "run the linter first");
    assert.ok(!("superseded_by" in back.json) && !("source" in back.json));
    assert.equal((await act(memory, "restore")).status, 409);
    for (const action of ["retire", "restore"]) {
      assert.equal((await act(999, action)).status, 404);
      assert.equal((await act("abc", action)).status, 400);
      assert.equal((await act(memory, action, { rule: "x" })).status, 400);
    }
    const next = mem.addMemory(db, { repo, kind: "gotcha", rule: "format before commit", why: "w", triggers: [{ type: "always" }], force: true }).id;
    mem.supersede(db, memory, next);
    assert.equal((await act(memory, "restore")).status, 409);
  });

  test("busy database is 503; no database is 503; no tables is 404", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    db.exec("PRAGMA busy_timeout=50");
    const locker = new DatabaseSync(file);
    locker.exec("BEGIN IMMEDIATE");
    try {
      const r = await put(todo, { status: "doing" });
      assert.equal(r.status, 503, r.text);
      assert.equal(r.headers["retry-after"], "1");
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
    const bare = new DatabaseSync(":memory:");
    try {
      server.setDb(bare);
      for (const [path, method, body] of routes()) assert.equal((await call(path, { method, body })).status, 404, path);
      server.setDb(null);
      for (const [path, method, body] of routes()) assert.equal((await call(path, { method, body })).status, 503, path);
    } finally {
      server.setDb(db);
      bare.close();
    }
  });
});

describe("lifecycle stop/start (child process)", { skip }, async () => {
  const lc = await import(repoUrl("scripts/dashboard/lifecycle.mjs"));
  const dash = join(logDir, "dashboard");
  const pids = new Set();
  after(() => {
    for (const p of pids) {
      if (p !== process.pid && isAlive(p)) {
        try {
          process.kill(p);
        } catch {}
      }
    }
  });

  async function waitHealth(port, ms = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const h = await lc.probeHealth(port);
      if (h) return h;
      await sleep(100);
    }
    return null;
  }

  test("manual server writes server-manual.json with a token; stopServer stops it", { timeout: 60000 }, async () => {
    const port = await randomPort();
    const env = crewEnv(logDir, { CLAUDE_CONFIG_DIR: claudeDir });
    const child = spawn(process.execPath, [join(REPO, "scripts", "dashboard", "server.mjs"), "--port", String(port)], {
      env,
      stdio: "ignore",
      windowsHide: true,
    });
    pids.add(child.pid);
    const h = await waitHealth(port);
    assert.ok(h, "server did not start");
    assert.equal(h.pid, child.pid);

    const infoPath = join(dash, "server-manual.json");
    const t0 = Date.now();
    while (!existsSync(infoPath) && Date.now() - t0 < 5000) await sleep(50);
    const info = JSON.parse(readFileSync(infoPath, "utf8"));
    assert.equal(info.pid, child.pid);
    assert.equal(info.port, port);
    assert.equal(info.auto, false);
    assert.match(info.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(existsSync(join(dash, "server.json")), false, "manual mode must not write the auto server's file");
    if (process.platform !== "win32") assert.equal(statSync(infoPath).mode & 0o777, 0o600);
    assert.deepEqual(lc.readServerInfo(), info);

    // The token from the file works against the live server; the page itself never carries it.
    const page = await raw(port, "/");
    assert.ok(!page.text.includes(info.token));
    const probe = await raw(port, "/api/agents", { method: "POST", body: "{}", headers: { "Content-Type": "application/json", "X-Crew-Token": info.token } });
    assert.notEqual(probe.status, 403);

    // server.json naming this test's pid on the live server's port: health pid mismatch, refuse.
    mkdirSync(dash, { recursive: true });
    const sj = join(dash, "server.json");
    writeFileSync(sj, JSON.stringify({ pid: process.pid, port, token: info.token }));
    const refused = await lc.stopServer({ timeoutMs: 2000 });
    assert.equal(refused.stopped, false);
    assert.equal(refused.pid, process.pid);
    assert.match(refused.reason, /not/);
    assert.ok(isAlive(child.pid), "the real server must be untouched");
    assert.ok(existsSync(sj), "a refused stop must not remove server.json");

    // Same pid, a port nobody serves: health fails, refuse.
    writeFileSync(sj, JSON.stringify({ pid: process.pid, port: port === 65535 ? port - 1 : port + 1 }));
    const refused2 = await lc.stopServer({ timeoutMs: 2000 });
    assert.equal(refused2.stopped, false);
    assert.ok(refused2.reason);
    rmSync(sj, { force: true });

    const exited = new Promise((r) => child.on("exit", (code) => r(code)));
    const res = await lc.stopServer({ timeoutMs: 8000 });
    assert.deepEqual(res, { stopped: true, pid: child.pid });
    assert.equal(await exited, 0, "clean exit through /api/shutdown");
    assert.equal(isAlive(child.pid), false);
    assert.equal(existsSync(infoPath), false, "server-manual.json removed");
    assert.equal(lc.readServerInfo(), null);
    assert.deepEqual(await lc.stopServer(), { stopped: false, pid: null, reason: "not running" });
  });

  test("startServer starts a manual server; stopServer stops it", { timeout: 60000 }, async () => {
    const port = await randomPort();
    const started = await lc.startServer({ port });
    if (started.pid) pids.add(started.pid);
    assert.equal(started.state, "running", JSON.stringify(started));
    assert.equal(started.url, `http://127.0.0.1:${port}/`);
    assert.ok(Number.isInteger(started.pid));
    const again = await lc.startServer({ port });
    assert.deepEqual(again, started, "second start reuses the running server");
    const t0 = Date.now();
    while (lc.readServerInfo()?.pid !== started.pid && Date.now() - t0 < 5000) await sleep(50);
    assert.equal(lc.readServerInfo()?.auto, false);
    const res = await lc.stopServer({ timeoutMs: 8000 });
    assert.deepEqual(res, { stopped: true, pid: started.pid });
    assert.equal(await lc.probeHealth(port), null);
  });
});

describe("dashboard ideas API", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const ideas = await import(repoUrl("scripts/lib/ideas.mjs"));
  const db = await openDb(join(root, "ideas.db"));
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  after(async () => {
    await new Promise((res) => {
      server.close(res);
      server.closeAllConnections();
    });
    db.close();
  });

  const repo = join(root, "ideas-repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const idea = (n) => ({ name: `Idea ${n}`, level: "dream", scene: "Una escena con “comillas”.", breaks: "La regla." });
  const [a, b] = ideas.saveIdeas(db, { topic: "Tema", ideas: [idea(1), idea(2)] }, { repo }).saved;
  ideas.saveOpinions(db, { opinions: [{ idea: a.id, agent: "crew-pedant", verdict: "against", reason: "No." }] });
  // Content-Length as a browser sends it: node adds none to a DELETE, and the body would be lost.
  const call = (path, { method = "PUT", body = {}, headers = {}, auth = true } = {}) => {
    const data = JSON.stringify(body);
    return raw(port, path, {
      method,
      body: data,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...(auth ? { "X-Crew-Token": server.token } : {}), ...headers },
    });
  };
  const listed = async (q = "") => (await raw(port, "/api/ideas" + q)).json;

  test("GET lists rounds and ideas of a repo plus global", async () => {
    const all = await listed();
    assert.deepEqual(Object.keys(all), ["repos", "rounds", "ideas"]);
    assert.deepEqual(Object.keys(all.rounds[0]), ["id", "repo", "topic", "wish", "created"]);
    assert.deepEqual(Object.keys(all.ideas[0]), ["id", "round_id", "name", "level", "scene", "breaks", "seed", "status", "updated", "opinions"]);
    assert.deepEqual(Object.keys(all.ideas[0].opinions[0]), ["agent", "verdict", "reason", "created"]);
    assert.equal(all.repos.length, 1);
    assert.equal((await listed(`?repo=${encodeURIComponent(repo)}`)).ideas.length, 2);
    assert.deepEqual((await listed(`?repo=${encodeURIComponent(join(root, "other"))}`)).ideas, []);
  });

  test("status and the user's own opinion are written; delete removes", async () => {
    const liked = await call(`/api/ideas/${a.id}`, { body: { status: "liked" } });
    assert.equal(liked.status, 200, liked.text);
    assert.equal(liked.json.status, "liked");
    const said = await call(`/api/ideas/${a.id}/opinion`, { body: { verdict: "for", reason: "Me gustó." } });
    assert.equal(said.status, 200, said.text);
    assert.deepEqual(said.json.opinions.map((o) => o.agent).sort(), ["crew-pedant", "user"]);
    const gone = await call(`/api/ideas/${a.id}/opinion`, { method: "DELETE" });
    assert.deepEqual(gone.json.opinions.map((o) => o.agent), ["crew-pedant"]);
    assert.equal((await call(`/api/ideas/${a.id}/opinion`, { method: "DELETE" })).status, 404);
    assert.deepEqual((await call(`/api/ideas/${b.id}`, { method: "DELETE" })).json, { id: b.id, deleted: true });
    assert.equal(ideas.getIdea(db, b.id), null);
  });

  test("token, origin, bad fields, agent in the body and missing ideas are refused", async () => {
    const path = `/api/ideas/${a.id}`;
    const before = JSON.stringify(ideas.getIdea(db, a.id));
    const good = { status: "done" };
    assert.equal((await call(path, { body: good, auth: false })).status, 403);
    assert.equal((await call(path, { body: good, headers: { "X-Crew-Token": "x".repeat(43) } })).status, 403);
    assert.equal((await call(path, { body: good, headers: { Origin: "http://evil.example" } })).status, 403);
    assert.equal((await call(path, { body: good, headers: { Host: "evil.example" } })).status, 403);
    assert.equal((await call(path, { method: "DELETE", auth: false })).status, 403);
    for (const [p, body] of [
      [path, {}],
      [path, { status: "loved" }],
      [path, { status: "done", scene: "new text" }],
      [`${path}/opinion`, { verdict: "for", reason: "x", agent: "crew-pedant" }],
      [`${path}/opinion`, { verdict: "maybe", reason: "x" }],
      [`${path}/opinion`, { verdict: "for" }],
      [`${path}/opinion`, { verdict: "for", reason: "r".repeat(401) }],
    ]) {
      const r = await call(p, { body });
      assert.equal(r.status, 400, `${JSON.stringify(body)} ${r.text}`);
      assert.equal(r.json.code, "BAD_INPUT");
    }
    assert.equal((await call(path, { method: "DELETE", body: { agent: "crew-pedant" } })).status, 400);
    assert.equal((await call("/api/ideas/x", { body: good })).json.code, "BAD_ID");
    for (const [p, o] of [["/api/ideas/999", { body: good }], ["/api/ideas/999", { method: "DELETE" }], ["/api/ideas/999/opinion", { body: { verdict: "for", reason: "x" } }]]) {
      const r = await call(p, o);
      assert.equal(r.status, 404, p);
      assert.equal(r.json.code, "NOT_FOUND");
    }
    assert.equal((await raw(port, path)).status, 405);
    assert.equal((await call("/api/ideas", { method: "POST" })).status, 405);
    assert.equal(JSON.stringify(ideas.getIdea(db, a.id)), before);
  });
});

describe("dashboard repo filter", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const db = await openDb(join(root, "filter.db"));
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  after(async () => {
    await new Promise((res) => {
      server.close(res);
      server.closeAllConnections();
    });
    db.close();
  });

  test("a network or device path is refused at once; a local folder is not", async () => {
    for (const path of ["/api/ideas", "/api/project", "/api/summary", "/api/sessions"]) {
      for (const repo of ["//10.255.255.1/share/x", "\\\\10.255.255.1\\share\\x", "\\\\?\\UNC\\10.255.255.1\\share"]) {
        const t0 = Date.now();
        const r = await raw(port, `${path}?repo=${encodeURIComponent(repo)}`);
        assert.equal(r.status, 400, `${path} ${repo} ${r.text}`);
        assert.equal(r.json.code, "BAD_INPUT");
        assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
      }
      assert.equal((await raw(port, `${path}?repo=${encodeURIComponent(root)}`)).status, 200, path);
    }
  });
});

describe("dashboard rules API", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const rules = await import(repoUrl("scripts/lib/rules.mjs"));
  const todos = await import(repoUrl("scripts/lib/todos.mjs"));
  const mem = await import(repoUrl("scripts/lib/memories.mjs"));
  const file = join(root, "rules.db");
  const db = await openDb(file);
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  after(async () => {
    await new Promise((res) => {
      server.close(res);
      server.closeAllConnections();
    });
    db.close();
  });

  const repo = join(root, "rules-repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  todos.addTodo(db, { repo, text: "so that the repo is listed" });
  // Content-Length as a browser sends it: node adds none to a DELETE, and the body would be lost.
  const call = (path, { method = "POST", body, headers = {}, auth = true } = {}) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    return raw(port, path, {
      method,
      body: data,
      headers: {
        ...(data !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
        ...(auth ? { "X-Crew-Token": server.token } : {}),
        ...headers,
      },
    });
  };
  const post = (body, o) => call("/api/rules", { body, ...o });
  const put = (id, body, o) => call(`/api/rules/${id}`, { method: "PUT", body, ...o });
  const del = (id, body, o) => call(`/api/rules/${id}`, { method: "DELETE", body, ...o });
  const listed = async (q = "") => (await raw(port, "/api/project" + q)).json;
  const good = { text: "Never commit without asking.", audience: "all", scope: "global" };
  const count = () => db.prepare("SELECT COUNT(*) AS n FROM rule").get().n;

  test("POST, approve, off, on, edit and delete", async () => {
    const add = await post({ ...good, scope: "repo", repo, why: "it happened" });
    assert.equal(add.status, 201, add.text);
    assert.deepEqual(Object.keys(add.json), ["id", "scope", "repo", "text", "why", "audience", "audience_state", "status", "created", "updated", "rev"]);
    assert.equal(add.json.status, "active");
    assert.equal(add.json.audience_state, "ok");

    const pending = rules.addRule(db, { repo, text: "Waits for approval." });
    const all = await listed();
    assert.deepEqual(all.rules.map((r) => [r.id, r.status]), [[add.json.id, "active"], [pending.id, "pending"]]);
    assert.ok(all.repos.includes(add.json.repo));
    const approved = await put(pending.id, { rev: pending.rev, status: "active" });
    assert.equal(approved.status, 200, approved.text);
    assert.equal(approved.json.status, "active");

    const off = await put(pending.id, { rev: approved.json.rev, status: "off" });
    assert.equal(off.json.status, "off", off.text);
    assert.deepEqual((await listed(`?repo=${encodeURIComponent(repo)}`)).rules.map((r) => r.status), ["active", "off"]);
    const on = await put(pending.id, { rev: off.json.rev, status: "active" });
    assert.equal(on.json.status, "active", on.text);
    const edited = await put(pending.id, { rev: on.json.rev, text: "Ask before a push.", why: "", audience: "crew-builder" });
    assert.equal(edited.status, 200, edited.text);
    assert.deepEqual([edited.json.text, edited.json.why, edited.json.audience], ["Ask before a push.", null, "crew-builder"]);

    const gone = await del(pending.id, { rev: edited.json.rev });
    assert.equal(gone.status, 200, gone.text);
    assert.deepEqual(gone.json, { id: pending.id, deleted: true });
    assert.equal(rules.getRule(db, pending.id), null);
    assert.equal((await del(add.json.id, { rev: add.json.rev })).status, 200);
  });

  test("refusals: 403, 400, 404, 405 write nothing", async () => {
    const rule = rules.addRule(db, { repo, text: "Stays as it is." });
    const before = count();
    for (const o of [{ auth: false }, { headers: { "X-Crew-Token": "x".repeat(server.token.length) } }, { headers: { Origin: "http://evil.example" } }, { headers: { Host: "evil.example" } }]) {
      assert.equal((await post(good, o)).status, 403, JSON.stringify(o));
      assert.equal((await put(rule.id, { rev: rule.rev, status: "active" }, o)).status, 403, JSON.stringify(o));
      assert.equal((await del(rule.id, { rev: rule.rev }, o)).status, 403, JSON.stringify(o));
    }
    const bad = [
      { ...good, text: "" },
      { ...good, text: "x".repeat(161) },
      { ...good, text: 5 },
      { ...good, why: "x".repeat(201) },
      { ...good, audience: "crew-nobody" },
      { ...good, scope: "team" },
      { ...good, status: "pending" },
      { text: "No audience.", scope: "global" },
      { ...good, scope: "repo" },
      { ...good, scope: "repo", repo: join(root, "not-listed") },
      { ...good, scope: "repo", repo: "relative/path" },
      { ...good, text: "token ghp_" + "A1b2".repeat(10) },
    ];
    for (const body of bad) {
      const r = await post(body);
      assert.equal(r.status, 400, `${JSON.stringify(body)}: ${r.text}`);
      assert.equal(r.json.code, "BAD_INPUT");
    }
    for (const body of [{}, { status: "off" }, { rev: rule.rev }, { rev: rule.rev, status: "pending" }, { rev: rule.rev, scope: "global" }, { rev: 1, status: "off" }]) {
      assert.equal((await put(rule.id, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await del(rule.id, {})).status, 400);
    assert.equal((await del(rule.id, { rev: rule.rev, text: "x" })).status, 400);
    assert.equal((await put("abc", { rev: rule.rev, status: "off" })).json.code, "BAD_ID");
    for (const r of [await put(9999, { rev: rule.rev, status: "off" }), await del(9999, { rev: rule.rev })]) {
      assert.equal(r.status, 404, r.text);
      assert.equal(r.json.code, "NOT_FOUND");
    }
    const get = await raw(port, "/api/rules");
    assert.deepEqual([get.status, get.headers.allow], [405, "POST"]);
    assert.equal((await call("/api/rules", { method: "PUT", body: {} })).status, 405);
    assert.equal(count(), before);
    assert.equal(rules.getRule(db, rule.id).rev, rule.rev);
  });

  test("409: stale rev, duplicate and cap; 503 when locked", async () => {
    db.exec("DELETE FROM rule");
    const first = (await post(good)).json;
    const off = await put(first.id, { rev: first.rev, status: "off" });
    for (const r of [await put(first.id, { rev: first.rev, status: "active" }), await del(first.id, { rev: first.rev })]) {
      assert.equal(r.status, 409, r.text);
      assert.equal(r.json.code, "CONFLICT");
    }
    const dup = await post(good);
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, "DUPLICATE");
    for (let i = 0; i < rules.RULE_CAP; i++) assert.equal((await post({ ...good, text: `Rule number ${i}.` })).status, 201);
    const over = await post({ ...good, text: "One too many." });
    assert.equal(over.status, 409);
    assert.equal(over.json.code, "LIMIT");
    assert.match(over.json.error, /max 10/);
    assert.equal((await put(first.id, { rev: off.json.rev, status: "active" })).status, 409);

    const other = await openDb(file);
    try {
      other.exec("BEGIN IMMEDIATE");
      const busy = await del(first.id, { rev: off.json.rev });
      other.exec("ROLLBACK");
      assert.equal(busy.status, 503, busy.text);
      assert.equal(busy.json.code, "BUSY");
    } finally {
      other.close();
    }
  });

  test("a session memory is listed, approved, retired and restored", async () => {
    const id = mem.addMemory(db, { repo, kind: "preference", rule: "Ask before a big refactor", why: "w", triggers: [{ type: "session" }], source: "lead" }).id;
    const found = (await listed()).pending.find((m) => m.id === id);
    assert.deepEqual(found.triggers, [{ type: "session" }]);
    for (const [action, body] of [["approve", { rev: found.rev }], ["retire", {}], ["restore", {}]]) {
      const r = await call(`/api/memories/${id}/${action}`, { body });
      assert.equal(r.status, 200, `${action}: ${r.text}`);
    }
  });
});

describe("dashboard findings API (in process)", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const findings = await import(repoUrl("scripts/lib/findings.mjs"));
  const { canonRepo } = await import(repoUrl("scripts/lib/notes.mjs"));

  const data = tempDir("crew-fdash-");
  const repoA = join(data, "repo-a");
  const repoB = join(data, "repo-b");
  for (const r of [repoA, repoB]) mkdirSync(join(r, ".git"), { recursive: true });
  const db = await openDb(join(data, "crew.db"));
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const token = server.token;
  after(async () => {
    await new Promise((res) => {
      server.close(res);
      server.closeAllConnections();
    });
    db.close();
    rmTemp(data);
  });

  const item = (extra) => ({ title: "SECRETTITLE", severity: "low", path: "a.mjs", scenario: "SECRETSCENARIO", reproduced: true, reproduction: ["SECRETSTEP"], fix: "SECRETFIX", ...extra });
  const save = (repo, items) => findings.saveFindings(db, { found_by: "crew-hacker", findings: items }, { repo });
  save(repoA, [item({}), item({ path: "b.mjs", severity: "critical" })]);
  save(repoB, [item({ title: "other repo", severity: "high" })]);

  const call = async (path, { method = "GET", body, headers = {}, auth = token } = {}) => {
    const res = await raw(port, path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(JSON.stringify(body)) }), ...(auth ? { "X-Crew-Token": auth } : {}), ...headers },
    });
    return res;
  };
  const list = async (q = "") => (await call("/api/findings" + q)).json;
  const one = async (id) => (await list()).findings.find((f) => f.id === id);
  const put = async (id, body) => call(`/api/findings/${id}`, { method: "PUT", body: { rev: (await one(id)).rev, ...body } });
  const rows = () => db.prepare("SELECT * FROM finding ORDER BY id").all().map((r) => ({ ...r }));

  test("without the token, with a wrong one or from elsewhere: refused, with no finding text", async () => {
    const before = rows();
    const rev = (await one(1)).rev;
    const cases = [
      [{ auth: null }, "missing token"],
      [{ auth: "x".repeat(token.length) }, "bad token"],
      [{ headers: { Host: "evil.example" } }, "forbidden host"],
      [{ headers: { Origin: "http://evil.example" } }, "forbidden origin"],
      [{ headers: { "Sec-Fetch-Site": "cross-site" } }, "cross-site request refused"],
    ];
    for (const [opts, error] of cases) {
      for (const [path, method, body] of [["/api/findings", "GET"], ["/api/findings/1", "GET"], ["/api/findings/1", "PUT", { rev, status: "fixed" }], ["/api/findings/1", "DELETE", { rev }]]) {
        const r = await call(path, { method, body, ...opts });
        assert.equal(r.status, 403, `${method} ${path} ${error}`);
        assert.deepEqual(r.json, { error });
        assert.doesNotMatch(r.text, /SECRET|other repo/);
      }
    }
    assert.deepEqual(rows(), before);
    // The other reads need no token: none of them gives away a finding, nor a repo that has only findings.
    for (const path of ["/api/project", "/api/ideas", "/api/tables", "/api/table?name=finding", "/api/table.csv?name=finding", "/api/context?repo=" + encodeURIComponent(canonRepo(repoA))]) {
      const r = await call(path, { auth: null });
      assert.doesNotMatch(r.text, /SECRET|other repo/, path);
    }
    for (const path of ["/api/project", "/api/ideas"]) assert.deepEqual((await call(path, { auth: null })).json.repos, [], path);
    assert.equal((await call("/api/context?repo=" + encodeURIComponent(canonRepo(repoA)), { auth: null })).status, 400);
  });

  test("GET: full shape, order, counts and the repo filter", async () => {
    const all = await list();
    assert.deepEqual(Object.keys(all), ["repos", "counts", "findings"]);
    assert.deepEqual(all.repos, [canonRepo(repoA), canonRepo(repoB)].sort());
    assert.deepEqual((await list("?repo=" + encodeURIComponent(canonRepo(repoB)))).repos, all.repos, "the picker keeps every repo");
    assert.deepEqual(all.counts, { open: 3, fixed: 0, verified: 0, accepted: 0, false_positive: 0 });
    assert.deepEqual(all.findings.map((f) => f.id), [2, 3, 1]);
    assert.deepEqual(Object.keys(all.findings[0]), ["id", "repo", "title", "severity", "reproduced", "category", "path", "line", "status", "found_by", "reopened", "created", "updated", "last_seen", "scenario", "reproduction", "fix", "reason", "kind", "rev"]);
    assert.deepEqual([all.findings[0].category, all.findings[0].line, all.findings[0].reason, all.findings[0].reproduction], [null, null, null, ["SECRETSTEP"]]);
    const b = await list("?repo=" + encodeURIComponent(canonRepo(repoB)));
    assert.deepEqual([b.findings.map((f) => f.id), b.counts.open], [[3], 1]);
    assert.equal((await call("/api/findings?repo=//host/share")).status, 400);
    assert.equal((await call("/api/findings", { method: "POST", body: {} })).status, 405);
    assert.equal((await call("/api/findings/1")).status, 405);
  });

  test("PUT: input, reason rules, verified only from fixed, stale rev", async () => {
    const { rev } = await one(1);
    const refused = async (body, status, code, id = 1) => {
      const before = rows();
      const r = await call(`/api/findings/${id}`, { method: "PUT", body });
      assert.deepEqual([r.status, r.json.code], [status, code], JSON.stringify(body));
      assert.deepEqual(rows(), before, "nothing changed");
    };
    for (const status of ["accepted", "false_positive"]) {
      assert.equal((await call("/api/findings/1", { method: "PUT", body: { rev, status } })).json.error, "a reason is required");
    }
    for (const body of [{}, { status: "fixed" }, { rev }, { rev, status: "closed" }, { rev, status: "verified" }, { rev, status: "accepted" }, { rev, status: "false_positive" }, { rev, status: "fixed", reason: "no" }, { rev, status: "accepted", reason: 5 }, { rev, status: "accepted", reason: "password=hunter2hunter2" }, { rev, status: "fixed", title: "x" }]) {
      await refused(body, 400, "BAD_INPUT");
    }
    await refused({ rev, status: "fixed" }, 400, "BAD_ID", "F1");
    await refused({ rev, status: "fixed" }, 404, "NOT_FOUND", 99);

    const fixed = await put(1, { status: "fixed" });
    assert.deepEqual([fixed.status, fixed.json.status, fixed.json.scenario], [200, "fixed", "SECRETSCENARIO"]);
    assert.deepEqual(fixed.json, await one(1));
    await refused({ rev, status: "open" }, 409, "CONFLICT");
    assert.equal((await put(1, { status: "verified" })).json.status, "verified");
    const accepted = await put(1, { status: "accepted", reason: "Local tool only" });
    assert.deepEqual([accepted.json.status, accepted.json.reason], ["accepted", "Local tool only"]);
    assert.deepEqual([(await put(1, { status: "open" })).json.reason, (await put(1, { status: "false_positive", reason: "Not reachable" })).json.status], [null, "false_positive"]);
  });

  test("DELETE: a stale rev keeps the finding, the current one removes it", async () => {
    const del = (id, body) => call(`/api/findings/${id}`, { method: "DELETE", body });
    const { rev } = await one(3);
    assert.equal((await del(3)).json.code, "BAD_INPUT");
    await put(3, { status: "fixed" });
    const stale = await del(3, { rev });
    assert.deepEqual([stale.status, stale.json.code, rows().length], [409, "CONFLICT", 3]);
    const gone = await del(3, { rev: (await one(3)).rev });
    assert.deepEqual([gone.status, gone.json, rows().length], [200, { id: 3, deleted: true }, 2]);
    assert.equal((await del(3, { rev })).status, 404);
  });

  test("no finding table: empty list, writes are NOT_FOUND", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const bare = new DatabaseSync(":memory:");
    server.setDb(bare);
    try {
      assert.deepEqual(await list(), { repos: [], counts: { open: 0, fixed: 0, verified: 0, accepted: 0, false_positive: 0 }, findings: [] });
      for (const method of ["PUT", "DELETE"]) {
        const r = await call("/api/findings/1", { method, body: method === "PUT" ? { rev: "x", status: "fixed" } : { rev: "x" } });
        assert.equal(r.json.code, "NOT_FOUND", method);
      }
    } finally {
      server.setDb(db);
      bare.close();
    }
  });
});

describe("dashboard one-time code (in process)", { skip }, async () => {
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const servers = [];
  after(() => {
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
  });
  const start = async (opts) => {
    const server = createDashboardServer(opts);
    servers.push(server);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    const post = (path, { body = {}, headers = {} } = {}) => {
      const text = JSON.stringify(body);
      return raw(port, path, { method: "POST", body: text, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), ...headers } });
    };
    const create = (headers = { "X-Crew-Token": server.token }) => post("/api/open-code", { headers });
    const redeem = (code, headers) => post("/api/open-code/redeem", { body: { code }, headers });
    return { server, port, create, redeem };
  };

  test("creating needs the token; a code works once", async () => {
    const { server, port, create, redeem } = await start();
    for (const headers of [{}, { "X-Crew-Token": "x".repeat(server.token.length) }]) {
      const r = await create(headers);
      assert.equal(r.status, 403);
      assert.equal(r.json.code, undefined);
    }
    const made = await create();
    assert.equal(made.status, 200);
    assert.deepEqual(Object.keys(made.json), ["code"]);
    assert.match(made.json.code, /^[A-Za-z0-9_-]{43}$/);
    const first = await redeem(made.json.code);
    assert.deepEqual([first.status, first.json], [200, { token: server.token }]);
    for (const code of [made.json.code, "x".repeat(43), "", 5, undefined]) {
      const r = await redeem(code);
      assert.equal(r.status, 403, String(code));
      assert.equal(typeof r.json.error, "string");
      assert.equal(r.json.token, undefined);
    }
    for (const path of ["/api/open-code", "/api/open-code/redeem"]) assert.equal((await raw(port, path)).status, 405, path);
  });

  test("a foreign Host, Origin or site is refused and does not spend the code", async () => {
    const { server, create, redeem } = await start();
    const { code } = (await create()).json;
    for (const headers of [{ Host: "evil.example" }, { Origin: "http://evil.example" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }]) {
      const r = await redeem(code, headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.equal(r.json.token, undefined);
      assert.equal((await create({ "X-Crew-Token": server.token, ...headers })).status, 403, JSON.stringify(headers));
    }
    assert.equal((await redeem(code)).status, 200);
  });

  test("a code expires; only a few are live at a time", async () => {
    const short = await start({ codeTtlMs: 20 });
    const { code } = (await short.create()).json;
    await sleep(60);
    assert.equal((await short.redeem(code)).status, 403);

    const many = await start();
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await many.create()).json.code);
    assert.equal((await many.redeem(codes[0])).status, 403, "the oldest is dropped");
    for (const c of codes.slice(1)) assert.equal((await many.redeem(c)).status, 200);
  });
});
