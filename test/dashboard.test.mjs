import assert from "node:assert/strict";
import http from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS_SQLITE = await sqliteAvailable();

test("dashboard server", async (t) => {
  if (!HAS_SQLITE) {
    t.skip("node:sqlite unavailable (needs Node 22.13+)");
    return;
  }
  const dir = tempDir("crew-dash-");
  const savedLogDir = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = dir; // the server ingests from here; never the real log
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));

  const ts = new Date(Date.now() - 600_000).toISOString();
  writeFileSync(
    join(dir, "log.jsonl"),
    [
      { ts, event: "dispatch", session_id: "D1", cwd: "/r/d", tool_use_id: "d1", role: "crew-scout", model: "haiku", effort: "low", task: "x" },
      { ts, event: "done", session_id: "D1", tool_use_id: "d1", resolved_model: "m", duration_ms: 1000, tokens: 42 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );

  const db = await openDb(join(dir, "crew.db"));
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { address, port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((res) => {
      server.close(res);
      server.closeAllConnections();
    });
    db.close();
    if (savedLogDir === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = savedLogDir;
    rmTemp(dir);
  });

  // Raw request: lets the test set Host and Sec-Fetch-Site, which fetch() forbids.
  const raw = (path, { method = "GET", host, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path, method, headers: { ...(host ? { Host: host } : {}), ...headers } },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });

  await t.test("binds to loopback only", () => assert.equal(address, "127.0.0.1"));

  await t.test("GET / serves html with security headers and no CORS", async () => {
    const r = await fetch(base + "/");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/html/);
    assert.match(await r.text(), /Agents Crew/);
    assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(r.headers.get("access-control-allow-origin"), null);
  });

  await t.test("CSP has no unsafe-inline for scripts and forbids framing, base, forms", async () => {
    const csp = (await fetch(base + "/")).headers.get("content-security-policy");
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), csp);
    for (const d of ["frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) assert.ok(csp.includes(d), d);
  });

  await t.test("index.html has no inline script, loads /app.js", async () => {
    const html = await (await fetch(base + "/")).text();
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>\s*\S/i.test(html), "inline script code present");
    assert.match(html, /<script src="\/app\.js">/);
  });

  await t.test("/app.js is served as javascript", async () => {
    const r = await fetch(base + "/app.js");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^text\/javascript/);
    assert.ok((await r.text()).length > 500);
  });

  await t.test("/api/health", async () => {
    const j = await (await fetch(base + "/api/health")).json();
    assert.deepEqual({ ok: j.ok, app: j.app, pid: j.pid }, { ok: true, app: "agents-crew-dashboard", pid: process.pid });
  });

  await t.test("Sec-Fetch-Site: cross-site and same-site refused; same-origin and none allowed", async () => {
    assert.equal((await raw("/api/summary", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await raw("/api/summary", { headers: { "Sec-Fetch-Site": "same-site" } })).status, 403);
    assert.equal((await raw("/api/summary", { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 200);
    assert.equal((await raw("/api/summary", { headers: { "Sec-Fetch-Site": "none" } })).status, 200);
  });

  await t.test("Host check", async () => {
    const bad = await raw("/api/summary", { host: "evil.example:" + port });
    assert.equal(bad.status, 403);
    assert.ok(JSON.parse(bad.body).error);
    assert.equal((await raw("/api/summary", { host: "evil.example" })).status, 403);
    assert.equal((await raw("/api/summary", { host: "127.0.0.1:" + (port + 1) })).status, 403);
    assert.equal((await raw("/api/summary", { host: "localhost:" + port })).status, 200);
  });

  await t.test("every endpoint answers with the right JSON shape", async () => {
    const shapes = { summary: "object", roles: "array", models: "array", sessions: "array", dispatches: "array", repos: "array", daily: "array" };
    for (const [name, kind] of Object.entries(shapes)) {
      const r = await fetch(`${base}/api/${name}`);
      assert.equal(r.status, 200, name);
      assert.match(r.headers.get("content-type"), /application\/json/);
      const j = await r.json();
      if (kind === "array") assert.ok(Array.isArray(j), name);
      else for (const k of ["sessions", "dispatches", "done", "blocked", "running", "tokens", "duration_ms"]) assert.equal(typeof j[k], "number", k);
    }
  });

  await t.test("data from the log reaches the API", async () => {
    const s = await (await fetch(base + "/api/summary")).json();
    assert.deepEqual({ sessions: s.sessions, dispatches: s.dispatches, done: s.done, tokens: s.tokens }, { sessions: 1, dispatches: 1, done: 1, tokens: 42 });
    const d = await (await fetch(base + "/api/dispatches?role=crew-scout&session=D1&limit=5")).json();
    assert.equal(d.length, 1);
    assert.equal(d[0].id, "d1");
  });

  await t.test("since accepts an offset", async () => {
    const r = await fetch(base + "/api/summary?since=" + encodeURIComponent("2025-01-01T00:00:00+02:00"));
    assert.equal(r.status, 200);
  });

  await t.test("daily takes since and repo", async () => {
    const day = async (q) => (await (await fetch(base + "/api/daily" + q)).json()).reduce((n, r) => n + r.dispatches, 0);
    assert.equal(await day(""), 1);
    assert.equal(await day("?since=" + encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())), 1);
    assert.equal(await day("?since=" + encodeURIComponent(new Date(Date.now() - 60_000).toISOString())), 0);
    assert.equal(await day("?repo=" + encodeURIComponent("/r/other")), 0);
    assert.equal((await fetch(base + "/api/daily?since=nope")).status, 400);
  });

  await t.test("sessions carry first_task", async () => {
    const s = await (await fetch(base + "/api/sessions")).json();
    assert.equal(s.length, 1);
    assert.equal(s[0].first_task, "x");
  });

  await t.test("valid query params 200", async () => {
    const r = await fetch(`${base}/api/dispatches?since=2020-01-01&limit=5&repo=x&role=y&session=z`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), []);
  });

  await t.test("non-GET is 405 with Allow", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const r = await fetch(base + "/api/summary", { method });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.get("allow"), "GET");
    }
  });

  await t.test("unknown path and traversal are 404 json", async () => {
    const r = await raw("/../package.json");
    assert.equal(r.status, 404);
    assert.ok(JSON.parse(r.body).error);
    assert.equal((await fetch(base + "/nope")).status, 404);
    assert.equal((await raw("/..%2f..%2fpackage.json")).status, 404);
    assert.equal((await raw("/%2e%2e/package.json")).status, 404);
    assert.equal((await fetch(base + "/__proto__")).status, 404);
    assert.equal((await fetch(base + "/constructor")).status, 404);
    assert.equal((await fetch(base + "/server.mjs")).status, 404);
  });

  await t.test("bad params are 400 with a clean error", async () => {
    for (const q of ["limit=abc", "limit=0", "limit=1001", "limit=-1", "limit=1.5", "since=nope", "since=notadate", "repo=" + "a".repeat(501), "role=" + "a".repeat(501)]) {
      const r = await fetch(`${base}/api/dispatches?${q}`);
      assert.equal(r.status, 400, q);
      const j = await r.json();
      assert.ok(j.error, q);
      assert.ok(!/\.mjs|\bat\s+\S+:\d+/.test(JSON.stringify(j)), "stack trace leaked for " + q);
    }
    assert.equal((await fetch(base + "/api/summary?since=nope")).status, 400);
    assert.equal((await fetch(`${base}/api/dispatches?limit=1000`)).status, 200);
    assert.equal((await fetch(`${base}/api/dispatches?limit=1`)).status, 200);
  });
});
