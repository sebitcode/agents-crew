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
    const port = randomPort();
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
    const port = randomPort();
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
