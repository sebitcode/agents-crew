import assert from "node:assert/strict";
import http from "node:http";
import { runInNewContext } from "node:vm";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { validateConfigData } from "../scripts/hooks/lib.mjs";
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
  const ts2 = new Date(Date.now() - 598_000).toISOString();
  writeFileSync(
    join(dir, "log.jsonl"),
    [
      { ts, event: "dispatch", session_id: "D1", cwd: "/r/d", tool_use_id: "d1", role: "crew-scout", model: "haiku", effort: "low", task: "x" },
      { ts, event: "done", session_id: "D1", tool_use_id: "d1", resolved_model: "m", duration_ms: 1000, tokens: 42 },
      // Escalated retry of d1 (haiku -> sonnet, 2 s later) with a priced breakdown: 1M input tokens = $2.00.
      { ts: ts2, event: "dispatch", session_id: "D1", cwd: "/r/d", tool_use_id: "d2", role: "crew-scout", model: "sonnet", effort: "medium", task: "y" },
      {
        ts: ts2, event: "done", session_id: "D1", tool_use_id: "d2", resolved_model: "claude-sonnet-5-5", duration_ms: 1000, tokens: 1000,
        input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cache_write_5m_tokens: 0, cache_write_1h_tokens: 0,
      },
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

  await t.test("/api/project: empty, shape, order, repo filter and isolation", async () => {
    const todos = await import(repoUrl("scripts/lib/todos.mjs"));
    const mem = await import(repoUrl("scripts/lib/memories.mjs"));
    const { canonRepo } = await import(repoUrl("scripts/lib/notes.mjs"));
    const get = async (q = "") => {
      const r = await fetch(base + "/api/project" + q);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      return r.json();
    };
    assert.deepEqual(await get(), { repos: [], todos: [], memories: [], pending: [], rules: [] });

    const a = join(dir, "repo-a");
    const b = join(dir, "repo-b");
    const todo = (text, o = {}) => todos.addTodo(db, { repo: a, text, ...o }).id;
    const late = todo("late one", { due: "2020-01-01" });
    const doing = todo("being done");
    todos.setTodoStatus(db, doing, "doing");
    const finished = todo("finished one");
    todos.setTodoStatus(db, finished, "done");
    const old = todo("finished long ago");
    todos.setTodoStatus(db, old, "done");
    db.prepare("UPDATE todo SET done_at=? WHERE id=?").run(new Date(Date.now() - 40 * 86_400_000).toISOString(), old);
    const other = todo("other repo", { repo: b });
    const global = todo("everywhere", { scope: "global" });
    const memory = (rule, o = {}) => mem.addMemory(db, { repo: a, kind: "gotcha", rule, why: "w", triggers: [{ type: "always" }], force: true, ...o }).id;
    const low = memory("alpha rule", { importance: 1 });
    const high = memory("bravo rule", { importance: 5 });
    const elsewhere = memory("charlie rule", { repo: b });
    const gmem = memory("delta rule", { scope: "global" });
    const gone = memory("echo rule");
    mem.retireMemory(db, gone);
    memory("foxtrot rule", { expires: "2020-01-01" });

    const all = await get();
    assert.deepEqual(all.repos, [canonRepo(a), canonRepo(b)].sort());
    assert.equal(all.todos[0].id, doing);
    assert.equal(all.todos[1].id, late);
    assert.equal(all.todos.at(-1).id, finished);
    assert.deepEqual(all.todos.map((x) => x.id).sort(), [late, doing, finished, other, global].sort());
    assert.deepEqual(Object.keys(all.todos[0]), ["id", "scope", "repo", "text", "status", "priority", "due", "overdue", "keywords", "category", "created", "updated", "done_at"]);
    assert.equal(all.todos[1].overdue, true);
    assert.deepEqual(all.memories.map((m) => m.id), [high, gmem, elsewhere, low]);
    assert.deepEqual(Object.keys(all.memories[0]), ["id", "scope", "repo", "kind", "rule", "why", "triggers", "importance", "keywords", "category", "created", "updated", "last_used", "hits", "rev"]);

    const only = await get("?repo=" + encodeURIComponent(b));
    assert.deepEqual(only.repos, all.repos);
    assert.deepEqual(only.todos.map((x) => x.id).sort(), [other, global].sort());
    assert.deepEqual(only.memories.map((m) => m.id), [gmem, elsewhere]);

    for (let i = 0; i < 55; i++) todos.setTodoStatus(db, todo("bulk " + i), "done");
    assert.equal((await get()).todos.filter((x) => x.status === "done").length, 50);

    assert.equal((await fetch(base + "/api/project?repo=" + "a".repeat(501))).status, 400);
    assert.equal((await raw("/api/project", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await raw("/api/project", { host: "evil.example" })).status, 403);
    const post = await raw("/api/project", { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET");
  });

  await t.test("/api/project without tables is empty; without a database 503", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const bare = new DatabaseSync(":memory:");
    const s = createDashboardServer({ db: bare });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${s.address().port}/api/project`;
    try {
      assert.deepEqual(await (await fetch(url)).json(), { repos: [], todos: [], memories: [], pending: [], rules: [] });
      s.setDb(null);
      const r = await fetch(url);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "1");
    } finally {
      s.close();
      s.closeAllConnections();
      bare.close();
    }
  });

  await t.test("Rules: what the Project and Context tabs read", async () => {
    const rules = await import(repoUrl("scripts/lib/rules.mjs"));
    const repo = join(dir, "repo-rules");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const active = rules.addRule(db, { repo, text: "<img src=x onerror=alert(1)>", audience: "all", status: "active" });
    const waiting = rules.addRule(db, { repo, text: "waiting rule" });
    try {
      const j = await (await fetch(base + "/api/project?repo=" + encodeURIComponent(repo))).json();
      assert.deepEqual(j.rules.map((r) => [r.id, r.status, r.audience, r.audience_state]), [[active.id, "active", "all", "ok"], [waiting.id, "pending", "lead", "ok"]]);
      for (const k of ["scope", "repo", "text", "why", "rev"]) assert.ok(k in j.rules[0], k);
      assert.equal(j.rules[0].text, "<img src=x onerror=alert(1)>", "sent as typed: the page writes it as text");
      const c = await (await fetch(base + "/api/context?moment=session&repo=" + encodeURIComponent(j.rules[0].repo))).json(); // as stored
      assert.equal(c.blocks[0].id, "rules");
      assert.deepEqual(c.blocks[0].items.map((x) => [x.kind, x.id, x.trigger]), [["rule", active.id, "all"]]);
    } finally {
      for (const r of [active, waiting]) rules.removeRule(db, r.id, r.rev);
    }
  });

  await t.test("Project markup: Needs you comes first, then the closed lines; form fields are labelled", async () => {
    const html = await (await fetch(base + "/")).text();
    const view = html.slice(html.indexOf('id="view-project"'), html.indexOf('id="view-chats"'));
    const at = ["needs", "n-rules", "n-memories", "n-findings", "n-todos", "ln-files", "ln-findings", "ln-rules", "ln-memories", "ln-ideas", "ln-notes", "ln-done"].map((id) => view.indexOf(`id="${id}"`));
    assert.ok(at[0] > 0);
    assert.deepEqual(at, [...at].sort((a, b) => a - b));
    // Said once, next to the form that it is about.
    assert.equal(html.split("instruction to agents, not enforcement").length, 2);
    assert.ok(view.indexOf("instruction to agents, not enforcement") > view.indexOf('id="r-form"'));
    // The line is the heading of what it opens.
    assert.equal((view.match(/<h2/g) ?? []).length, 2, "Needs you and the title of the image viewer");
    for (const id of ["r-text", "r-why", "r-aud", "r-scope"]) assert.ok(view.includes(`for="${id}"`), id);
    assert.match(view, /id="r-text"[^>]*maxlength="160"/);
    assert.match(view, /id="r-why"[^>]*maxlength="200"/);
  });

  await t.test("app.js names memory triggers by who receives them, and never parses text as HTML", async () => {
    const js = await (await fetch(base + "/app.js")).text();
    const fn = (name) => new RegExp(`\n  function ${name}\\([\\s\\S]*?(?=\\n  (?://|function |var ))`).exec(js)[0];
    const [trigger, list, audience] = new Function(fn("pjTrigger") + fn("pjTriggerList") + fn("pjAudience") + "return [pjTrigger, pjTriggerList, pjAudience];")();
    assert.deepEqual(["session", "always"].map((type) => trigger({ type })), ["Orchestrator", "Orchestrator + agents"]);
    assert.deepEqual([["role", "crew-ui"], ["topic", "price"], ["path", "src/*.js"]].map(([type, value]) => trigger({ type, value })), ["Agent: crew-ui", "On topic: price", "On file: src/*.js"]);
    assert.equal(list("always, role:crew-ui"), "Orchestrator + agents, Agent: crew-ui");
    assert.deepEqual(["lead", "all", "crew-ui"].map(audience), ["Orchestrator", "Orchestrator + agents", "Agent: crew-ui"]);
    assert.match(js, /\["session", "Orchestrator", PJ_WHEN\.session\]/, "session memories have their own group");
    assert.ok(!/(inner|outer)HTML\s*=(?!=)|insertAdjacentHTML|document\.write/.test(js));
  });

  await t.test("Rules in app.js: conflict and cap wording, badge, next focus, and an unsaved edit is kept", async () => {
    const js = (await (await fetch(base + "/app.js")).text()).replace(/\r\n/g, "\n");
    const take = (name) => new RegExp(`\n  function ${name}\\(.*(?:\\}(?=\n)|[\\s\\S]*?\n  \\}(?=\n))`).exec(js)[0];
    const load = (names, scope = {}) => new Function(...Object.keys(scope), names.map(take).join("") + `\nreturn { ${names.join(", ")} };`)(...Object.values(scope));
    const full = "15 of 15 active. Turn one off or delete one first.";
    const app = load(["pjAudience", "rlSavedText", "rlNext", "rlWarning", "rlBadge", "pjWriteError"], { RL_FULL: full, RL_STATUS: { active: ["Active", "done"], off: ["Off", "off"] } });

    // A conflict never reads as a success, and it is announced.
    assert.match(app.rlSavedText({ text: "new text", audience: "all" }), /^Not saved\. Current saved version: new text \(Orchestrator \+ agents\)\./);
    assert.match(take("rlSave"), /rlSavedText\(now\);[\s\S]*pjSay\(e\.saved\.textContent, true\)/);

    // After delete or turn off: the next rule, else the previous.
    assert.deepEqual(["o-R1", "o-R2", "o-R3"].map((k) => app.rlNext(["o-R1", "o-R2", "o-R3"], k)), ["o-R2", "o-R3", "o-R2"]);
    assert.equal(app.rlNext(["o-R1"], "o-R1"), null);
    for (const name of ["rlDelete", "rlSetStatus"]) assert.match(take(name), /pjNeighbor\(/, name);

    // An active rule that loads for nobody is not plain "Active".
    assert.deepEqual(app.rlBadge({ status: "active", audience: "crew-x", audience_state: "disabled" }), ["Active, not loading", "running"]);
    assert.deepEqual(app.rlBadge({ status: "active", audience: "all", audience_state: "ok" }), ["Active", "done"]);
    assert.match(app.rlWarning({ audience: "crew-x", audience_state: "disabled" }), /Enable it in Crew, under Agents, or change the audience/);

    // The cap is told by its code; its text names the folder of the repo and is never shown.
    assert.equal(app.pjWriteError({ status: 409, code: "LIMIT", message: "10 rules already active in c:/users/someone/repo" }), full);
    assert.equal(app.pjWriteError({ status: 409, code: "CONFLICT", message: "this rule changed; read it again" }), "this rule changed; read it again");

    // Leaving the view (another repo, an id link of What a new chat gets) keeps an edit with changes.
    const field = (value) => ({ value });
    const edit = (text) => ({ id: 4, text: field(text), why: field(""), aud: field("lead"), base: { text: "old", why: "", audience: "lead" } });
    const said = [], pj = { edit: edit("typed"), confirm: { id: 4 } };
    const { rlLeave } = load(["rlDirty", "rlLeave"], { pj, pjSay: (text) => said.push(text) });
    rlLeave();
    assert.equal(pj.edit.text.value, "typed");
    assert.equal(pj.confirm, null);
    assert.match(said[0], /R4 are kept/);
    pj.edit = edit("old");
    rlLeave();
    assert.equal(pj.edit, null);
    for (const name of ["pjSetRepo", "cxToItem"]) assert.match(take(name), /rlLeave\(\);/, name);
  });

  await t.test("Rules in app.js: a conflict is resolved also when the rule left the view", async () => {
    const js = (await (await fetch(base + "/app.js")).text()).replace(/\r\n/g, "\n");
    const take = (name) => new RegExp(`\n  function ${name}\\(.*(?:\\}(?=\n)|[\\s\\S]*?\n  \\}(?=\n))`).exec(js)[0];
    const control = (value) => ({ value, hidden: false, textContent: "", setAttribute() {}, removeAttribute() {}, focus() {} });
    const e = { id: 3, rev: "old-rev", text: control("typed text"), why: control(""), aud: control("lead"), err: control(""), saved: control(""), first: control(""), save: control(""), base: { text: "before", why: "", audience: "lead" } };
    const sent = [];
    const scope = {
      pj: { edit: e, epoch: 0, sig: "" },
      pjSay: () => {},
      rlDropToast: () => {},
      pjLoad: () => Promise.resolve(),
      rlFind: () => null, // not in the view of the chosen repo
      pjById: (list, id) => list.find((r) => r.id === id) ?? null,
      pjWriteError: (x) => x.message,
      pjAudience: (a) => a,
      agApi: (method, path, body) => {
        sent.push([method, path, body]);
        if (method === "GET") return Promise.resolve({ rules: [{ id: 3, rev: "new-rev", text: "changed elsewhere", audience: "lead" }] });
        return Promise.reject({ status: 409, code: "CONFLICT", message: "this rule changed; read it again" });
      },
    };
    const save = new Function(...Object.keys(scope), take("rlSavedText") + take("rlSave") + "\nreturn rlSave;")(...Object.values(scope));
    save();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(e.rev, "new-rev");
    assert.equal(e.text.value, "typed text", "what was typed stays");
    assert.match(e.saved.textContent, /Current saved version: changed elsewhere/);
    assert.equal(e.saved.hidden, false);
    assert.deepEqual(sent.map((s) => s.slice(0, 2)), [["PUT", "/api/rules/3"], ["GET", "/api/project"]]);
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
    assert.equal(j.version, JSON.parse(readFileSync(new URL(repoUrl("package.json")), "utf8")).version);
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
    const shapes = { summary: "object", roles: "array", models: "array", sessions: "array", dispatches: "array", repos: "array", daily: "array", chains: "array" };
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
    assert.deepEqual({ sessions: s.sessions, dispatches: s.dispatches, done: s.done, tokens: s.tokens }, { sessions: 1, dispatches: 2, done: 2, tokens: 1042 });
    const d = await (await fetch(base + "/api/dispatches?role=crew-scout&session=D1&limit=5")).json();
    assert.equal(d.length, 2);
    assert.ok(d.some((x) => x.id === "d1"));
  });

  await t.test("since accepts an offset", async () => {
    const r = await fetch(base + "/api/summary?since=" + encodeURIComponent("2025-01-01T00:00:00+02:00"));
    assert.equal(r.status, 200);
  });

  await t.test("daily takes since and repo", async () => {
    const day = async (q) => (await (await fetch(base + "/api/daily" + q)).json()).reduce((n, r) => n + r.dispatches, 0);
    assert.equal(await day(""), 2);
    assert.equal(await day("?since=" + encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())), 2);
    assert.equal(await day("?since=" + encodeURIComponent(new Date(Date.now() - 60_000).toISOString())), 0);
    assert.equal(await day("?repo=" + encodeURIComponent("/r/other")), 0);
    assert.equal((await fetch(base + "/api/daily?since=nope")).status, 400);
  });

  await t.test("prices come from the user's config, not from the folder the server runs in", async (s2) => {
    const here = process.cwd();
    const folder = tempDir("crew-cwd-");
    s2.after(() => {
      process.chdir(here);
      rmTemp(folder);
    });
    const price = { in: 999, out: 999, cr: 999, cw5m: 999, cw1h: 999 };
    writeFileSync(join(folder, ".agents-crew.json"), JSON.stringify({ pricing: { haiku: price, sonnet: price, opus: price, fable: price } }));
    process.chdir(folder);
    assert.equal((await (await fetch(base + "/api/summary")).json()).cost_usd, 2);
  });

  await t.test("summary has cost, savings, retries and no budget when none is configured", async () => {
    const s = await (await fetch(base + "/api/summary")).json();
    assert.equal(s.cost_usd, 2);
    assert.equal(s.opus_equiv_usd, 4);
    assert.equal(s.savings_usd, 2);
    assert.equal(s.cost_known_runs, 1);
    assert.equal(s.cost_unknown_runs, 1);
    assert.equal(s.retries, 1);
    assert.equal(s.escalations, 1);
    assert.equal(s.budget, undefined);
  });

  await t.test("cost reaches roles, models, sessions and dispatches", async () => {
    const [roles, models, sessions, ds] = await Promise.all(
      ["roles", "models", "sessions", "dispatches"].map(async (n) => (await fetch(base + "/api/" + n)).json()),
    );
    assert.equal(roles[0].cost_usd, 2);
    assert.equal(models.find((m) => m.model === "sonnet").cost_usd, 2);
    assert.equal(sessions[0].cost_usd, 2);
    const d2 = ds.find((d) => d.id === "d2");
    assert.equal(d2.cost_usd, 2);
    assert.equal(d2.retry_of, "d1");
    assert.equal(ds.find((d) => d.id === "d1").cost_usd, null);
  });

  await t.test("/api/chains lists retry chains and validates params", async () => {
    const c = await (await fetch(base + "/api/chains?limit=10")).json();
    assert.equal(c.length, 1);
    assert.equal(c[0].role, "crew-scout");
    assert.deepEqual(c[0].steps.map((x) => x.id), ["d1", "d2"]);
    assert.equal(c[0].steps[1].cost_usd, 2);
    assert.equal((await (await fetch(base + "/api/chains?role=crew-builder")).json()).length, 0);
    for (const q of ["limit=0", "limit=1001", "limit=abc", "since=nope", "role=" + "a".repeat(501)]) {
      assert.equal((await fetch(base + "/api/chains?" + q)).status, 400, q);
    }
  });

  await t.test("budget is exposed when configured, without paths or warnings", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ budget: { daily_usd: 10, session_usd: 4, warn_at: 0.5, bogus: 1 } }));
    try {
      const s = await (await fetch(base + "/api/summary")).json();
      assert.ok(s.budget);
      assert.equal(s.budget.daily_usd, 10);
      assert.equal(s.budget.session_usd, 4);
      assert.equal(s.budget.warn_at, 0.5);
      assert.equal(s.budget.session_spent_usd, 2);
      assert.equal(typeof s.budget.today_usd, "number");
      assert.ok(!JSON.stringify(s).includes(dir), "path leaked");
      assert.ok(!("warnings" in s) && !("warnings" in s.budget));
    } finally {
      rmSync(join(dir, "config.json"));
    }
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

  // ---- Data tab: raw table browser ----
  const counts = () => Object.fromEntries(["session", "dispatch", "meta", "agent_map"].map((n) => [n, db.prepare(`SELECT COUNT(*) AS n FROM ${n}`).get().n]));
  const before = counts();

  await t.test("/api/tables lists only allow-listed tables", async () => {
    const r = await fetch(base + "/api/tables");
    assert.equal(r.status, 200);
    const j = await r.json();
    const names = j.map((x) => x.name).sort();
    assert.deepEqual(names, ["agent_map", "dispatch", "idea", "idea_round", "memory", "meta", "note", "opinion", "rule", "session", "todo"]);
    const d = j.find((x) => x.name === "dispatch");
    assert.equal(d.rows, before.dispatch);
    assert.ok(d.columns.some((c) => c.name === "ts" && typeof c.type === "string"));
  });

  await t.test("/api/table paging and sort", async () => {
    const r = await fetch(base + "/api/table?name=dispatch&limit=1&offset=1&sort=ts&dir=desc");
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.limit, 1);
    assert.equal(j.offset, 1);
    assert.equal(j.total, 2);
    assert.equal(j.rows.length, 1);
    assert.equal(j.rows[0].length, j.columns.length);
    const asc = await (await fetch(base + "/api/table?name=dispatch&sort=ts&dir=asc")).json();
    const desc = await (await fetch(base + "/api/table?name=dispatch&sort=ts&dir=desc")).json();
    assert.deepEqual(asc.rows.map((x) => x[0]), desc.rows.map((x) => x[0]).reverse());
  });

  await t.test("/api/table rejects bad params with 400", async () => {
    for (const q of [
      "name=sqlite_master", "name=", "", "name=dispatch;drop", "name=dispatch&sort=bogus", "name=dispatch&sort=ts;drop",
      "name=dispatch&dir=sideways", "name=dispatch&limit=501", "name=dispatch&limit=0", "name=dispatch&limit=abc",
      "name=dispatch&offset=-1", "name=dispatch&q=" + "a".repeat(201),
    ]) {
      const r = await fetch(base + "/api/table?" + q);
      assert.equal(r.status, 400, q);
      assert.ok((await r.json()).error, q);
    }
    assert.equal((await fetch(base + "/api/table.csv?name=dispatch&limit=5001")).status, 400);
    assert.equal((await fetch(base + "/api/table.csv?name=dispatch&limit=5000")).status, 200);
  });

  await t.test("/api/table q escapes % and _ and is case-insensitive", async () => {
    const q = async (v) => (await (await fetch(base + "/api/table?name=dispatch&q=" + encodeURIComponent(v))).json()).total;
    assert.equal(await q("%"), 0);
    assert.equal(await q("_"), 0);
    assert.equal(await q("\\"), 0);
    assert.equal(await q("CREW-SCOUT"), 2);
    assert.equal(await q("zzz-no-match"), 0);
  });

  await t.test("data routes keep Host and Sec-Fetch-Site checks", async () => {
    assert.equal((await raw("/api/tables", { host: "evil.example" })).status, 403);
    assert.equal((await raw("/api/table?name=dispatch", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await raw("/api/table.csv?name=dispatch", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  });

  await t.test("/api/table.csv header, quoting, formula neutralising, disposition", async () => {
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("csv-1", 'a,b "c"');
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("csv-2", "=1+1");
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("csv-3", "@cmd");
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("csv-4", "-5");
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("csv-5", "\tx");
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("csv-6", null);
    try {
      const r = await fetch(base + "/api/table.csv?name=meta&q=csv-&sort=key");
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type"), /^text\/csv; charset=utf-8/);
      assert.equal(r.headers.get("content-disposition"), 'attachment; filename="meta.csv"');
      const lines = (await r.text()).split("\r\n");
      assert.equal(lines[0], "key,value");
      assert.equal(lines[1], 'csv-1,"a,b ""c"""');
      assert.equal(lines[2], "csv-2,'=1+1");
      assert.equal(lines[3], "csv-3,'@cmd");
      assert.equal(lines[4], "csv-4,'-5");
      assert.equal(lines[5], "csv-5,'\tx");
      assert.equal(lines[6], "csv-6,");
    } finally {
      db.prepare("DELETE FROM meta WHERE key LIKE 'csv-%'").run();
    }
  });

  await t.test("data routes left the database unchanged", () => {
    assert.deepEqual(counts(), before);
  });

  // ---- Sessions tab: brotli transcript backups ----
  const bk = await import(repoUrl("scripts/lib/backup.mjs"));
  const projDir = join(dir, "proj");
  mkdirSync(projDir, { recursive: true });
  const mkTranscript = (name, start, title, extra = 0) => {
    let n = Date.parse(start);
    const rows = [];
    const row = (o) => rows.push(JSON.stringify({ timestamp: new Date((n += 1000)).toISOString(), cwd: "/work/" + name, ...o }));
    row({ type: "user", message: { role: "user", content: title } });
    row({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "<b>hi</b>" }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } });
    row({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: "a.txt" }] }] } });
    for (let i = 0; i < extra; i++) row({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "m" + i }] } });
    const path = join(projDir, name + ".jsonl");
    writeFileSync(path, rows.join("\n") + "\n");
    return path;
  };
  const settings = { enabled: true, keepDays: 100000, maxMb: 500 };
  const srcA = mkTranscript("alpha", "2026-12-01T10:00:00Z", "refactor the parser", 9);
  const srcB = mkTranscript("beta", "2026-12-05T10:00:00Z", "write release notes");
  bk.runBackup({ settings, current: { path: srcA, id: "sess-alpha" } });
  bk.runBackup({ settings, current: { path: srcB, id: "sess-beta" } });

  await t.test("/api/backups lists newest first without paths, filters by q, pages", async () => {
    const j = await (await fetch(base + "/api/backups")).json();
    assert.equal(j.total, 2);
    assert.deepEqual(j.items.map((i) => i.id), ["sess-beta", "sess-alpha"]);
    for (const k of ["bytes_raw", "bytes_br", "first_ts", "last_ts", "cwd", "title", "messages"]) assert.ok(k in j.items[0], k);
    assert.equal(j.items[0].file, undefined);
    assert.equal(j.items[0].source, undefined);
    assert.equal(JSON.stringify(j).includes(projDir.replace(/\\/g, "\\\\")), false, "no source path leaks");
    const q = await (await fetch(base + "/api/backups?q=PARSER")).json();
    assert.deepEqual(q.items.map((i) => i.id), ["sess-alpha"]);
    assert.deepEqual((await (await fetch(base + "/api/backups?q=/work/beta")).json()).items.map((i) => i.id), ["sess-beta"]);
    const page = await (await fetch(base + "/api/backups?limit=1&offset=1")).json();
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map((i) => i.id), ["sess-alpha"]);
    for (const bad of ["limit=0", "limit=1001", "limit=x", "offset=-1", "offset=1.5", "q=" + "a".repeat(201)]) {
      assert.equal((await fetch(base + "/api/backups?" + bad)).status, 400, bad);
    }
  });

  await t.test("/api/backup pages normalised entries", async () => {
    const j = await (await fetch(base + "/api/backup?id=sess-alpha&limit=4")).json();
    assert.equal(j.id, "sess-alpha");
    assert.equal(j.total, 14); // user, thinking, text, tool_use, tool_result, 9 more
    assert.equal(j.offset, 0);
    assert.equal(j.limit, 4);
    assert.deepEqual(j.entries.map((e) => [e.i, e.role, e.kind, e.name]), [
      [0, "user", "text", undefined],
      [1, "assistant", "thinking", undefined],
      [1, "assistant", "text", undefined], // i is the JSONL line number; one line can hold several entries
      [1, "tool", "tool_use", "Bash"],
    ]);
    assert.equal(j.entries[0].text, "refactor the parser");
    assert.equal(j.entries[2].text, "<b>hi</b>", "text is returned verbatim; the UI renders it as text");
    assert.ok(j.entries[0].ts);
    assert.equal(j.file, undefined);
    assert.equal(j.source, undefined);
    const next = await (await fetch(base + "/api/backup?id=sess-alpha&offset=4&limit=2")).json();
    assert.deepEqual(next.entries.map((e) => [e.i, e.kind, e.name]), [[2, "tool_result", "Bash"], [3, "text", undefined]]);
    assert.equal(next.entries[0].text, "a.txt");
    const dflt = await (await fetch(base + "/api/backup?id=sess-alpha")).json();
    assert.equal(dflt.limit, 200);
    assert.equal(dflt.entries.length, 14);
    assert.equal((await fetch(base + "/api/backup?id=sess-alpha&limit=1001")).status, 400);
    assert.equal((await fetch(base + "/api/backup?id=sess-alpha&offset=-1")).status, 400);
  });

  await t.test("/api/backup: unknown id is 404, traversal and bad ids are refused", async () => {
    assert.equal((await fetch(base + "/api/backup?id=nope")).status, 404);
    for (const bad of ["../x", "..%2F..%2Fetc%2Fpasswd", "a/b", "a\\b", "x".repeat(101), "", "a%00b", "C%3A%5Cx"]) {
      const st = (await fetch(base + "/api/backup?id=" + bad)).status;
      assert.ok(st === 400 || st === 404, bad + " -> " + st);
      assert.equal((await fetch(base + "/api/backup.jsonl?id=" + bad)).status === 200, false, bad);
    }
    assert.equal((await fetch(base + "/api/backup")).status, 400);
  });

  await t.test("/api/backup.jsonl downloads the decompressed file", async () => {
    const r = await fetch(base + "/api/backup.jsonl?id=sess-beta");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/x-ndjson/);
    assert.equal(r.headers.get("content-disposition"), 'attachment; filename="sess-beta.jsonl"');
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("access-control-allow-origin"), null);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(readFileSync(srcB)));
  });

  await t.test("/api/backup/outline: one short item per entry, maps to /api/backup offsets", async () => {
    const get = async (q) => (await fetch(base + "/api/backup/outline?" + q)).json();
    const j = await get("id=sess-alpha");
    assert.deepEqual([j.id, j.total, j.all, j.offset, j.limit, j.items.length], ["sess-alpha", 14, 14, 0, 10000, 14]);
    assert.deepEqual(j.items[3], { n: 3, cat: "tool_use", ts: j.items[3].ts, name: "Bash", call: "tu1", text: "ls" });
    assert.deepEqual([j.items[4].cat, j.items[4].call, j.items[4].text], ["tool_result", "tu1", "a.txt"]);
    const page = await get("id=sess-alpha&offset=3&limit=2");
    assert.deepEqual(page.items.map((i) => i.n), [3, 4]);
    const some = await get("id=sess-alpha&kinds=user,tool_result");
    assert.deepEqual([some.total, some.items.map((i) => i.n)], [2, [0, 4]]);
    const full = await (await fetch(base + "/api/backup?id=sess-alpha&kinds=user,tool_result&offset=1&limit=1")).json();
    assert.equal(full.entries[0].call, some.items[1].call);
    assert.equal((await fetch(base + "/api/backup/outline?id=nope")).status, 404);
    for (const bad of ["", "id=../x", "id=sess-alpha&limit=0", "id=sess-alpha&limit=20001", "id=sess-alpha&offset=-1", "id=sess-alpha&kinds=nope"]) {
      assert.equal((await fetch(base + "/api/backup/outline?" + bad)).status, 400, bad);
    }
    assert.equal((await raw("/api/backup/outline?id=sess-alpha", { host: "evil.example" })).status, 403);
    assert.equal((await raw("/api/backup/outline?id=sess-alpha", { method: "POST" })).status, 405);
  });

  await t.test("/api/backup/find: hits by outline position, bad queries", async () => {
    const get = async (q) => (await fetch(base + "/api/backup/find?" + q)).json();
    const j = await get("id=sess-alpha&q=REFACTOR");
    assert.deepEqual(j, { id: "sess-alpha", q: "REFACTOR", total: 1, offset: 0, limit: 200, more: false, hits: [{ n: 0, cat: "user", snippet: "refactor the parser" }] });
    const some = await get("id=sess-alpha&q=m&limit=2");
    assert.equal(some.more, true);
    assert.equal(some.hits.length, 2);
    assert.ok(some.total > 2);
    assert.equal((await get("id=sess-alpha&q=a.txt&kinds=tool_result")).hits[0].n, 4);
    assert.equal((await get("id=sess-alpha&q=zzz")).total, 0);
    assert.equal((await fetch(base + "/api/backup/find?id=nope&q=a")).status, 404);
    for (const bad of ["id=sess-alpha", "id=sess-alpha&q=", "id=sess-alpha&q=%20%20", "id=sess-alpha&q=" + "a".repeat(201), "id=../x&q=a", "id=sess-alpha&q=a&limit=0", "id=sess-alpha&q=a&limit=1001", "id=sess-alpha&q=a&kinds=nope"]) {
      assert.equal((await fetch(base + "/api/backup/find?" + bad)).status, 400, bad);
    }
    assert.equal((await raw("/api/backup/find?id=sess-alpha&q=a", { host: "evil.example" })).status, 403);
    assert.equal((await raw("/api/backup/find?id=sess-alpha&q=a", { method: "POST" })).status, 405);
  });

  await t.test("backup routes keep the Host and Sec-Fetch-Site checks", async () => {
    for (const path of ["/api/backups", "/api/backup?id=sess-beta", "/api/backup.jsonl?id=sess-beta"]) {
      assert.equal((await raw(path, { host: "evil.example" })).status, 403, path);
      assert.equal((await raw(path, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403, path);
      assert.equal((await raw(path, { method: "POST" })).status, 405, path);
    }
  });

  await t.test("a backup above the size limit gets 413", async () => {
    const small = createDashboardServer({ db, maxRawBytes: 100 });
    await new Promise((r) => small.listen(0, "127.0.0.1", r));
    const b2 = "http://127.0.0.1:" + small.address().port;
    try {
      assert.equal((await fetch(b2 + "/api/backup?id=sess-alpha")).status, 413);
      assert.equal((await fetch(b2 + "/api/backup.jsonl?id=sess-alpha")).status, 413);
      assert.equal((await fetch(b2 + "/api/backups")).status, 200);
    } finally {
      await new Promise((res) => {
        small.close(res);
        small.closeAllConnections();
      });
    }
  });

  await t.test("a long entry is cut at 20 KB and flagged", async () => {
    const p = join(projDir, "long.jsonl");
    writeFileSync(p, JSON.stringify({ type: "assistant", timestamp: "2026-12-06T10:00:00Z", message: { content: [{ type: "text", text: "z".repeat(50000) }] } }) + "\n");
    bk.runBackup({ settings, current: { path: p, id: "sess-long" } });
    const j = await (await fetch(base + "/api/backup?id=sess-long")).json();
    assert.equal(j.entries[0].truncated, true);
    assert.equal(j.entries[0].text.length, 20 * 1024);
  });

  await t.test("images: listed without data, served by ref with safe headers; kinds= filters", async () => {
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
    const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const img = (type, buf) => ({ type: "image", source: { type: "base64", media_type: type, data: buf.toString("base64") } });
    const rows = [
      { type: "user", timestamp: "2026-12-07T10:00:00Z", message: { role: "user", content: [{ type: "text", text: "look at this" }, img("image/png", PNG)] } },
      { type: "assistant", timestamp: "2026-12-07T10:00:01Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "Read", input: {} }] } },
      { type: "user", timestamp: "2026-12-07T10:00:02Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: [{ type: "text", text: "shot" }, img("image/jpeg", JPG)] }] } },
      { type: "user", timestamp: "2026-12-07T10:00:03Z", message: { role: "user", content: [img("image/svg+xml", SVG)] } },
      { type: "user", timestamp: "2026-12-07T10:00:04Z", isMeta: true, message: { role: "user", content: "injected" } },
      { type: "user", timestamp: "2026-12-07T10:00:05Z", message: { role: "user", content: "<system-reminder>x</system-reminder>" } },
    ];
    const p = join(projDir, "img.jsonl");
    writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    bk.runBackup({ settings, current: { path: p, id: "sess-img" } });
    assert.equal((await (await fetch(base + "/api/backups?q=look")).json()).items[0].images, 3);
    const j = await (await fetch(base + "/api/backup?id=sess-img")).json();
    const ims = j.entries.filter((e) => e.kind === "image");
    assert.deepEqual(ims.map((e) => [e.i, e.role, e.media_type, e.ref, e.bytes]), [
      [0, "user", "image/png", "0.1", PNG.length],
      [2, "tool", "image/jpeg", "2.0.1", JPG.length],
      [3, "user", "image/svg+xml", "3.0", SVG.length],
    ]);
    assert.equal(JSON.stringify(j).includes(PNG.toString("base64")), false, "no base64 in /api/backup");
    assert.equal(j.entries.find((e) => e.text === "injected").meta, true);
    assert.equal(j.entries.find((e) => e.text?.startsWith("<system-reminder>")).meta, true);
    assert.equal(j.entries.find((e) => e.text === "look at this").meta, undefined);
    assert.deepEqual(j.counts, { user: 1, assistant: 0, thinking: 0, tool_use: 1, tool_result: 1, images: 3, system: 2 });

    const get = (ref, id = "sess-img") => fetch(base + "/api/backup/image?id=" + id + "&ref=" + ref);
    for (const [ref, type, buf, ext] of [["0.1", "image/png", PNG, "png"], ["2.0.1", "image/jpeg", JPG, "jpg"]]) {
      const r = await get(ref);
      assert.equal(r.status, 200, ref);
      assert.equal(r.headers.get("content-type"), type);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("content-disposition"), `inline; filename="sess-img-${ref}.${ext}"`);
      assert.equal(r.headers.get("cache-control"), "private, max-age=3600");
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(buf), ref);
    }
    assert.equal((await get("3.0")).status, 415, "svg is never served");
    for (const bad of ["x", "1", "1.2.3.4", "../1.0", "0.1%00", "12345678.0", "1.12345"]) assert.equal((await get(bad)).status, 400, bad);
    assert.equal((await get("0.5")).status, 404);
    assert.equal((await get("0.0")).status, 404, "a text block is not an image");
    assert.equal((await get("99.0")).status, 404);
    assert.equal((await get("0.1", "nope")).status, 404);
    assert.equal((await fetch(base + "/api/backup/image?ref=0.1")).status, 400);
    assert.equal((await raw("/api/backup/image?id=sess-img&ref=0.1", { host: "evil.example" })).status, 403);
    assert.equal((await raw("/api/backup/image?id=sess-img&ref=0.1", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);

    const only = await (await fetch(base + "/api/backup?id=sess-img&kinds=images")).json();
    assert.equal(only.total, 3);
    assert.equal(only.all, j.total);
    assert.ok(only.entries.every((e) => e.kind === "image"));
    const page2 = await (await fetch(base + "/api/backup?id=sess-img&kinds=user,images&offset=2&limit=5")).json();
    assert.equal(page2.total, 4);
    assert.equal(page2.entries.length, 2);
    const sys = await (await fetch(base + "/api/backup?id=sess-img&kinds=system")).json();
    assert.deepEqual(sys.entries.map((e) => e.text), ["injected", "<system-reminder>x</system-reminder>"]);
    for (const bad of ["bogus", "user,nope", "user,,", "USER"]) assert.equal((await fetch(base + "/api/backup?id=sess-img&kinds=" + bad)).status, 400, bad);
    assert.equal((await fetch(base + "/api/backup?id=sess-img&kinds=")).status, 200);
  });
});

// ---- Ideas tab: app.js run on a minimal DOM (no dependency), with the API answered from a fixture. ----

// Only what app.js touches. innerHTML can only be compared, setting it throws, so markup can only ever be text.
function fakeDom() {
  const byId = new Map(); // the ids of index.html
  const own = new Map(); // those that the page makes
  const made = [];
  const doc = { hidden: false, activeElement: null };
  class Node {
    constructor(tag) {
      Object.assign(this, { tagName: tag, childNodes: [], parentNode: null, attrs: {}, listeners: {}, style: {}, dataset: {}, className: "", own: "", value: "", checked: false, hidden: false, tabIndex: 0 });
      this.style.setProperty = () => {};
    }
    get textContent() { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join("") : this.own; }
    set textContent(v) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.own = String(v); }
    get innerHTML() { return this.childNodes.map((c) => c.textContent).join("|"); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes.at(-1) ?? null; }
    appendChild(n) { return this.insertBefore(n, null); }
    insertBefore(n, ref) {
      n.parentNode?.removeChild(n);
      this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, n);
      n.parentNode = this;
      return n;
    }
    removeChild(n) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parentNode = null; return n; }
    get id() { return this.attrs.id ?? ""; }
    set id(v) { this.setAttribute("id", v); }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") own.set(String(v), this); if (k === "value") this.value = String(v); if (k === "hidden") this.hidden = true; }
    getAttribute(k) { return this.attrs[k] ?? null; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    fire(type, extra) { for (const fn of this.listeners[type] ?? []) fn({ target: this, preventDefault() {}, ...extra }); }
    get cells() { return this.childNodes; }
    get children() { return this.childNodes; }
    get classList() { return { add() {}, remove() {}, toggle() {}, contains: () => false }; }
    getClientRects() { return [1]; }
    contains(n) { return n === this || this.childNodes.some((c) => c.contains(n)); }
    all() { return [this, ...this.childNodes.flatMap((c) => c.all())]; }
    getElementsByTagName(tag) { return this.all().slice(1).filter((n) => n.tagName === tag); }
    // Lists of tag.class[attr="value"]:not(...), with ancestors, ">" and ":scope". Anything else throws.
    is(s, scope) {
      if (s === ":scope") return this === scope;
      const [, tag, classes, attrs, not] = /^([\w-]*)((?:\.[\w-]+)*)((?:\[[^\]]+\])*)(?::not\(([^)]+)\))?$/.exec(s) ?? assert.fail("selector " + s);
      return (!tag || tag === this.tagName) && classes.split(".").filter(Boolean).every((c) => this.className.split(" ").includes(c)) && !(not && this.is(not))
        && [...attrs.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([, k, v]) => k in this.attrs && (v === undefined || this.attrs[k] === v));
    }
    matches(s, scope) {
      const up = (node, parts) => {
        if (!parts.length) return true;
        const near = parts.at(-1) === ">", rest = near ? parts.slice(0, -1) : parts;
        for (let n = node.parentNode; n; n = near ? null : n.parentNode) if (n.is(rest.at(-1), scope) && up(n, rest.slice(0, -1))) return true;
        return false;
      };
      return s.split(",").some((one) => {
        const parts = one.trim().split(/\s*(>)\s*|\s+/).filter(Boolean);
        return this.is(parts.at(-1), scope) && up(this, parts.slice(0, -1));
      });
    }
    closest(s) { let n = this; while (n && !n.matches(s)) n = n.parentNode; return n; }
    querySelector(s) { return this.querySelectorAll(s)[0] ?? null; }
    querySelectorAll(s) { return this.all().slice(1).filter((n) => n.matches(s, this)); }
    remove() { this.parentNode?.removeChild(this); }
    get isConnected() { return true; }
    // doc.rect: the layout of a test. Without one, and for what is hidden, everything is at 0.
    getBoundingClientRect() {
      for (let n = this; n; n = n.parentNode) if (n.hidden) return { top: 0, bottom: 0, height: 0 };
      return doc.rect?.(this) ?? { top: 0, bottom: 0, height: 0 };
    }
    click() { this.fire("click"); }
    focus() { doc.activeElement = this; }
    scrollIntoView() {}
  }
  const create = (tag) => { const n = new Node(tag); made.push(n); return n; };
  Object.assign(doc, {
    createElement: create,
    createElementNS: (_, tag) => create(tag),
    createTextNode: (text) => { const n = create("#text"); n.own = String(text); return n; },
    getElementById: (id) => own.get(id) ?? byId.get(id) ?? byId.set(id, create("div")).get(id),
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  doc.body = create("body");
  doc.documentElement = create("html");
  return { doc, made, create, byId };
}

async function openIdeasTab(ideas) {
  const { doc, made, create } = fakeDom();
  const rounds = [{ id: 1, repo: "c:/x", topic: "Round <b>one</b>", wish: null, created: "2026-01-01T10:00:00.000Z" }];
  const answer = { repos: ["c:/x"], rounds, ideas };
  const writes = [];
  const reply = (body) => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
  const fetch = (path, opts = {}) => {
    if (opts.method && opts.method !== "GET") {
      writes.push([opts.method, path, JSON.parse(opts.body)]);
      return reply({ ...answer.ideas.find((i) => path === `/api/ideas/${i.id}`), ...JSON.parse(opts.body) });
    }
    return reply(path.startsWith("/api/ideas") ? structuredClone(answer) : []);
  };
  const status = doc.getElementById("idea-status");
  for (const value of ["", "new", "liked", "building", "done", "discarded", "all"]) {
    const o = create("option");
    o.setAttribute("value", value);
    status.appendChild(o);
  }
  const window = { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, scrollTo() {}, scrollX: 0, scrollY: 0 };
  runInNewContext(readFileSync(new URL(repoUrl("scripts/dashboard/app.js")), "utf8"), {
    document: doc, window, fetch, console, URL, URLSearchParams, Intl, structuredClone,
    location: { hash: "", pathname: "/", search: "" },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => "token", setItem() {} },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: {},
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval() {},
  });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  await settle();
  doc.getElementById("ln-ideas").fire("click");
  await settle();
  const list = doc.getElementById("idea-list");
  const shown = () => list.all().filter((n) => n.tagName === "article");
  const button = (label) => list.all().find((n) => n.tagName === "button" && n.attrs["aria-label"] === label);
  return { doc, made, answer, writes, settle, list, shown, button, $: (id) => doc.getElementById(id), refresh: async () => { doc.getElementById("refresh").fire("click"); await settle(); } };
}

const fixtureIdea = (id, extra) => ({
  id, round_id: 1, name: `Idea ${id}`, level: "dream", scene: "A scene.", breaks: "A rule.", seed: null, status: "new", updated: "2026-01-01T10:00:00.000Z", opinions: [], ...extra,
});
const opinion = (agent, verdict) => ({ agent, verdict, reason: `${agent} says <i>${verdict}</i>`, created: "2026-01-01T10:00:00.000Z" });

test("dashboard Ideas tab: markup in ideas is shown as text", async () => {
  const scene = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  const ui = await openIdeasTab([fixtureIdea(1, { name: "<b>bold</b>", scene, seed: "<svg onload=alert(3)>", opinions: [opinion("user", "for")] })]);
  const texts = ui.list.all().map((n) => n.textContent);
  for (const text of [scene, "<b>bold</b>", "<svg onload=alert(3)>", "Round <b>one</b>", "user says <i>for</i>"]) assert.ok(texts.includes(text), text);
  assert.deepEqual(ui.made.filter((n) => ["img", "script"].includes(n.tagName)), [], "no element was made from the text");
});

test("dashboard Ideas tab: opinion order, filters and counts", async () => {
  const ui = await openIdeasTab([
    fixtureIdea(1, { opinions: [opinion("user", "for"), opinion("crew-ui", "against"), opinion("crew-architect", "doubts")] }),
    fixtureIdea(2, { level: "awake" }),
    fixtureIdea(3, { status: "discarded" }),
  ]);
  const chips = ui.list.all().filter((n) => n.className === "idea-chip").map((n) => n.childNodes[0].textContent);
  assert.deepEqual(chips, ["crew-architect", "crew-ui", "You"]);
  assert.equal(ui.shown().length, 2, "discarded is hidden by default");
  assert.equal(ui.$("idea-status").childNodes[0].textContent, "All but discarded (2)");
  ui.$("idea-clash").fire("click");
  assert.deepEqual(ui.shown().map((n) => n.attrs["aria-label"]), ["Idea 1"]);
  ui.$("idea-level").value = "delirium";
  ui.$("idea-level").fire("change");
  assert.equal(ui.shown().length, 0);
  assert.equal(ui.$("idea-nomatch").hidden, false);
  ui.$("idea-clear").fire("click");
  assert.equal(ui.shown().length, 3);
});

test("dashboard Ideas tab: a refresh keeps the form and the focus; Discard can be restored", async () => {
  const ui = await openIdeasTab([fixtureIdea(1, {}), fixtureIdea(2, {})]);
  ui.button("Give my opinion on Idea 1").fire("click");
  const reason = ui.list.all().find((n) => n.tagName === "textarea");
  reason.value = "half written";
  reason.focus();
  ui.answer.ideas = [fixtureIdea(1, { status: "discarded", opinions: [opinion("crew-ui", "for")] }), fixtureIdea(2, {})];
  await ui.refresh();
  assert.ok(ui.list.contains(reason), "the open form stays, even when a filter would now hide its idea");
  assert.equal(reason.value, "half written");
  assert.equal(ui.doc.activeElement, reason);

  ui.button("Discard Idea 2").fire("click");
  await ui.settle();
  assert.deepEqual(ui.writes.at(-1), ["PUT", "/api/ideas/2", { status: "discarded" }]);
  const restore = ui.button("Restore Idea 2");
  assert.ok(restore, "the discarded card stays until a filter changes");
  restore.fire("click");
  await ui.settle();
  assert.deepEqual(ui.writes.at(-1), ["PUT", "/api/ideas/2", { status: "new" }]);
});

test("dashboard Ideas tab: status, clash and open reasons at a glance", async () => {
  const ui = await openIdeasTab([fixtureIdea(1, { opinions: [opinion("crew-ui", "for"), opinion("user", "against")] }), fixtureIdea(2, { status: "done" })]);
  const [first, second] = ui.shown();
  const inside = (card, cls) => card.all().find((n) => n.className === cls);
  assert.equal(first.attrs["data-status"], "new");
  assert.ok(!inside(first, "idea-meta").textContent.includes("New"), "New goes without saying");
  assert.ok(inside(first, "idea-clashes").textContent.endsWith("They clash"));
  assert.equal(inside(second, "idea-clashes"), undefined);
  assert.equal(inside(second, "badge done").textContent, "Done");

  const why = inside(first, "idea-why");
  const chips = inside(first, "idea-chips");
  why.open = true;
  why.fire("toggle");
  assert.equal(chips.hidden, true);
  why.open = false;
  why.fire("toggle");
  assert.equal(chips.hidden, false);

  // The last opinion goes while "Reasons" holds the focus: the focus moves to what is still on screen.
  why.childNodes[0].focus();
  ui.answer.ideas = [fixtureIdea(1, {}), fixtureIdea(2, { status: "done" })];
  await ui.refresh();
  assert.equal(why.hidden, true);
  assert.equal(ui.doc.activeElement, first.childNodes[0]);

  ui.button("Delete Idea 1").fire("click");
  assert.ok(first.textContent.includes("Discard keeps it."));
});

test("dashboard Ideas tab: empty state", async () => {
  const ui = await openIdeasTab([]);
  assert.equal(ui.$("idea-empty").hidden, false);
  assert.equal(ui.$("idea-nomatch").hidden, true);
});

test("a read that keeps failing is logged once, again when the message changes", async (t) => {
  if (!(await sqliteAvailable())) return t.skip("node:sqlite missing");
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { DatabaseSync } = await import("node:sqlite");
  const empty = new DatabaseSync(":memory:");
  const closed = new DatabaseSync(":memory:");
  closed.close();
  const server = createDashboardServer({ db: empty });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const logged = [];
  const error = console.error;
  console.error = (line) => logged.push(String(line));
  t.after(() => {
    console.error = error;
    server.close();
    server.closeAllConnections();
    empty.close();
  });
  // Past the pause between two reads of the log.
  const read = async () => {
    await new Promise((r) => setTimeout(r, 2100));
    await (await fetch(`http://127.0.0.1:${server.address().port}/api/summary`)).text();
  };
  const ingests = () => logged.filter((l) => l.startsWith("ingest failed"));
  await read();
  await read();
  assert.equal(ingests().length, 1, logged.join("\n"));
  server.setDb(closed);
  await read();
  assert.equal(ingests().length, 2, logged.join("\n"));
});

test("app.js keeps its key unless the server refuses it", async () => {
  for (const [status, kept] of [[403, false], [null, true]]) {
    const { doc } = fakeDom();
    const stored = { "crew-token": "old" };
    const fetch = async (path) => {
      if (path === "/api/open-code/redeem") return { ok: false, status: 403, text: async () => "" };
      if (path === "/api/findings") {
        if (status === null) throw new Error("timeout");
        return { ok: false, status, text: async () => "" };
      }
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => [], text: async () => "[]" };
    };
    runInNewContext(readFileSync(new URL(repoUrl("scripts/dashboard/app.js")), "utf8"), {
      document: doc, window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, scrollTo() {} },
      fetch, console, URL, URLSearchParams, Intl, structuredClone, AbortController,
      location: { hash: "#c=abc", pathname: "/", search: "" }, history: { replaceState() {} },
      sessionStorage: { getItem: (k) => stored[k] ?? null, setItem() {} }, localStorage: { getItem: () => null, setItem() {} },
      navigator: {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(doc.getElementById("link-note").childNodes.length === 0, kept, String(status));
  }
});

test("budget follows the repo filter; CSV ignores offset; backups say when they are off", async (t) => {
  if (!(await sqliteAvailable())) return t.skip("node:sqlite missing");
  const dir = tempDir("crew-dash2-");
  const saved = { log: process.env.AGENTS_CREW_LOG_DIR, backup: process.env.AGENTS_CREW_BACKUP, cwd: process.cwd() };
  process.env.AGENTS_CREW_LOG_DIR = dir;
  delete process.env.AGENTS_CREW_BACKUP;
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const todos = await import(repoUrl("scripts/lib/todos.mjs"));
  const { canonRepo } = await import(repoUrl("scripts/lib/notes.mjs"));
  const db = await openDb(join(dir, "crew.db"));
  const server = createDashboardServer({ db });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    process.chdir(saved.cwd);
    server.close();
    server.closeAllConnections();
    db.close();
    for (const [key, value] of [["AGENTS_CREW_LOG_DIR", saved.log], ["AGENTS_CREW_BACKUP", saved.backup]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmTemp(dir);
  });
  const get = async (path) => (await fetch(base + path)).json();
  const config = (folder, name, data) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), JSON.stringify(data));
  };

  config(dir, "config.json", { budget: { daily_usd: 10, session_usd: 4 } });
  const listed = join(dir, "listed");
  const unlisted = join(dir, "unlisted");
  const elsewhere = join(dir, "elsewhere");
  for (const folder of [listed, unlisted, elsewhere]) config(folder, ".agents-crew.json", { budget: { daily_usd: folder === listed ? 2 : 99 } });
  todos.addTodo(db, { repo: listed, text: "so that it is listed" });
  process.chdir(elsewhere); // whatever folder the server happens to run in gives no budget

  const budget = async (repo) => {
    const s = await get("/api/summary" + (repo ? "?repo=" + encodeURIComponent(repo) : ""));
    return [s.budget.daily_usd, s.budget.session_usd];
  };
  assert.deepEqual(await budget(), [10, 4], "all repos: the user file");
  assert.deepEqual(await budget(canonRepo(listed)), [2, 4], "a repo file wins per field");
  assert.deepEqual(await budget(canonRepo(unlisted)), [10, 4], "an unlisted folder is not read");
  process.chdir(saved.cwd);

  const csv = async (q) => (await fetch(base + "/api/table.csv?name=todo" + q)).text();
  assert.equal(await csv("&offset=1"), await csv(""));
  assert.equal((await get("/api/table?name=todo&offset=1")).rows.length, 0, "the table itself still pages");
  assert.equal((await get("/api/table?name=todo")).total, 1);

  assert.equal((await get("/api/backups")).disabled, undefined);
  process.env.AGENTS_CREW_BACKUP = "off";
  assert.equal((await get("/api/backups")).disabled, true);
  delete process.env.AGENTS_CREW_BACKUP;
  config(dir, "config.json", { backup: { enabled: false } });
  assert.equal((await get("/api/backups")).disabled, true);
});

test("dashboard Findings tab: serious ones are in Needs you, the others in their line with a kind filter", async () => {
  const { doc } = fakeDom();
  const finding = (id, kind) => ({ id, kind, repo: "c:/x", title: `Finding ${id}`, severity: id > 9 ? "critical" : "low", status: "open", reproduced: false, category: kind, path: null, line: null, reproduction: [], rev: "r" });
  // The last one has no kind, as from an older crew: it counts as security.
  const answer = { repos: ["c:/x"], findings: [finding(1, "bug"), finding(2, "security"), finding(3, undefined), finding(10, "bug")] };
  const fetch = async (path) => {
    const body = path.startsWith("/api/findings") ? structuredClone(answer) : [];
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  runInNewContext(readFileSync(new URL(repoUrl("scripts/dashboard/app.js")), "utf8"), {
    document: doc, window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, scrollTo() {} },
    fetch, console, URL, URLSearchParams, Intl, structuredClone, AbortController,
    location: { hash: "", pathname: "/", search: "" }, history: { replaceState() {} },
    sessionStorage: { getItem: () => "token", setItem() {} }, localStorage: { getItem: () => null, setItem() {} },
    navigator: {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
  });
  const $ = (id) => doc.getElementById(id);
  const keys2 = (id) => $(id).all().map((n) => n.attrs["data-k"]).filter((k) => /^o-/.test(k ?? ""));
  const shown = () => $("find-list").all().filter((n) => n.className === "find-title").map((n) => n.textContent);
  const pick = (value) => { $("find-kind").value = value; $("find-kind").fire("change"); };
  $("find-status").value = "todo";
  await new Promise((r) => setTimeout(r, 20));
  $("ln-findings").fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal($("lc-findings").textContent, "3 open");
  // Security goes first at the same status and severity.
  assert.deepEqual(shown(), ["Finding 2", "Finding 3", "Finding 1"]);
  assert.equal(keys2("n-findings").join(), "o-F10");
  pick("bug");
  assert.deepEqual(shown(), ["Finding 1"]);
  pick("security");
  assert.deepEqual(shown(), ["Finding 2", "Finding 3"]);
  pick("docs");
  assert.deepEqual(shown(), []);
  assert.equal($("find-nomatch").hidden, false);
  $("find-clear").fire("click");
  assert.equal(shown().length, 3);
});

// The page on the fake DOM, answered by `server`, with the Files section open. stored: its localStorage.
const PROJECTS = [{ key: "c:/x", members: ["c:/x"], last: "2026-01-02T10:00:00.000Z" }, { key: "c:/y", members: ["C:\\y", "c:/y/sub"], last: null }];
async function openPage(server, { key = "token", hash = "", files = true, stored = {} } = {}) {
  const { doc, made, create, byId } = fakeDom();
  const calls = [], copied = [];
  const reply = (status, body) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
  const fetch = async (path, opts = {}) => {
    calls.push({ path, opts });
    const own = await server.handle?.(path, opts);
    if (typeof own === "number") return reply(own, { error: "refused" });
    if (own) return reply(200, own);
    if (path === "/api/projects") return reply(200, server.projects ?? PROJECTS);
    if (path === "/api/open-code/redeem") return reply(200, { token: "token", open: server.open });
    if (path.startsWith("/api/project?")) return reply(200, { repos: ["c:/x"] });
    if (path.startsWith("/api/chats?")) return reply(200, { items: [], total: 0 });
    if (path.startsWith("/api/context?")) return reply(200, { off: null, blocks: [], excluded: [], differs: [], config: { changed: [], files: [], warnings: [] }, text: "", chars: 0, tokens_estimate: 0 });
    if (path === "/api/assets/folder") return reply(400, { error: "That folder name is not allowed." });
    if (path.startsWith("/api/assets/text")) return reply(200, { text: "<b>hi</b>", cut: true });
    if (path.startsWith("/api/assets?")) {
      if (server.error) return reply(400, server.error);
      const items = server.items ?? [];
      const q = new URL(path, "http://x").searchParams, from = Number(q.get("offset"));
      return reply(200, { items: structuredClone(items.slice(from, from + Number(q.get("limit")))), folders: ["docs"], total: items.length, hidden: server.hidden ?? 0, truncated: !!server.truncated });
    }
    return reply(200, []);
  };
  let tick = () => {};
  const heard = {};
  const window = { isSecureContext: true, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener(type, fn) { (heard[type] ??= []).push(fn); }, innerWidth: 1280,
    resize(width) { window.innerWidth = width; (heard.resize ?? []).forEach((fn) => fn()); }, innerHeight: 800, scrollX: 0, scrollY: 0,
    scrollTo(x, y) { window.scrollY = y; }, scrollBy(x, y) { window.scrollY += y; } };
  runInNewContext(readFileSync(new URL(repoUrl("scripts/dashboard/app.js")), "utf8"), {
    document: doc, window, requestAnimationFrame: (fn) => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
    fetch, console, URL, URLSearchParams, Intl, structuredClone, AbortController,
    location: { hash, pathname: "/", search: "" }, history: { replaceState() {} },
    sessionStorage: { getItem: () => key, setItem() {} },
    localStorage: { getItem: (k) => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; } },
    getComputedStyle: () => ({}),
    navigator: { clipboard: { writeText: async (t) => { copied.push(t); } } },
    setTimeout, clearTimeout, setInterval: (fn) => { tick = fn; return 1; }, clearInterval() {},
  });
  const $ = (id) => doc.getElementById(id);
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const dlg = $("as-dialog");
  dlg.showModal = () => { dlg.open = true; };
  dlg.close = () => { dlg.open = false; dlg.fire("close"); };
  $("auto").checked = true;
  $("auto").fire("change", { target: { checked: true } });
  await settle();
  if (!hash && files) { $("ln-files").fire("click"); await settle(); }
  const cards = () => $("as-list").childNodes;
  const find = (root, tag) => root.all().filter((n) => n.tagName === tag);
  const button = (root, text) => find(root, "button").find((b) => b.textContent === text);
  const queries = () => calls.filter((c) => c.path.startsWith("/api/assets?")).map((c) => Object.fromEntries(new URL(c.path, "http://x").searchParams));
  // Its options are in index.html.
  $("sx-only").options = [{}, {}, {}, {}];
  $("sx-jump").options = [];
  return { $, doc, window, made, create, byId, stored, calls, copied, cards, find, button, queries, settle, dlg, auto: async () => { tick(); await settle(); } };
}
const paths = (ui, path) => ui.calls.filter((c) => c.path === path).length;
const click = async (ui, id) => { ui.$(id).fire("click"); await ui.settle(); };
const pickRepo = async (ui, key) => { ui.$("repo").value = key; ui.$("repo").fire("change"); await ui.settle(); };

test("dashboard: Refresh and auto-refresh reload the Agents section, and keep an open form", async () => {
  const ui = await openPage({ handle: (p) => (p === "/api/agents" ? [] : null) });
  await click(ui, "tab-crew");
  await click(ui, "ln-agents");
  let before = paths(ui, "/api/agents");
  await click(ui, "refresh");
  assert.equal(paths(ui, "/api/agents"), before + 1, "Refresh");
  await ui.auto();
  assert.equal(paths(ui, "/api/agents"), before + 2, "auto-refresh with no form");
  await click(ui, "a-new");
  ui.$("a-desc-in").value = "half typed";
  before = paths(ui, "/api/agents");
  await ui.auto();
  assert.equal(paths(ui, "/api/agents"), before, "auto-refresh waits while a form is open");
  await click(ui, "refresh");
  assert.equal(paths(ui, "/api/agents"), before + 1);
  assert.equal(ui.$("a-form").hidden, false);
  assert.equal(ui.$("a-desc-in").value, "half typed");
  // Closed is hidden, not cleared.
  await click(ui, "ln-agents");
  assert.equal(ui.$("lb-agents").hidden, true);
  await ui.auto();
  await click(ui, "ln-agents");
  assert.equal(ui.$("lb-agents").hidden, false);
  assert.equal(ui.$("a-form").hidden, false);
  assert.equal(ui.$("a-desc-in").value, "half typed");
});

const projectData = {
  repos: ["c:/x"], agents: [],
  todos: [{ id: 1, text: "A todo", status: "open", priority: 2, scope: "repo", repo: "c:/x", keywords: [], overdue: false }],
  memories: [{ id: 2, rule: "A memory", kind: "convention", importance: 2, scope: "repo", repo: "c:/x", triggers: [], hits: 0 }],
  pending: [{ id: 3, rule: "A waiting memory", kind: "convention", importance: 2, scope: "repo", repo: "c:/x", triggers: [], hits: 0 }],
  rules: [{ id: 4, rev: 1, text: "A waiting rule", status: "pending", audience: "all", scope: "global", repo: null }],
};
const projectServer = { handle: (p) => (p.startsWith("/api/project?") ? structuredClone(projectData) : null) };

test("dashboard: without the key, Project write buttons are disabled; with it they work", async () => {
  for (const key of ["", "token"]) {
    const ui = await openPage(projectServer, { key });
    const writes = ui.made.filter((n) => n.tagName === "button" && /^(tick|rm|ap|rj|uap|udel|ued)-/.test(n.attrs["data-k"] ?? ""));
    assert.ok(writes.length >= 6, `${writes.length} write buttons`);
    for (const b of writes) assert.equal(!!b.disabled, !key, b.attrs["data-k"]);
    assert.equal(!!ui.$("r-submit").disabled, !key, "Add rule");
    assert.equal(ui.$("ro-note").textContent.startsWith("Read-only."), !key);
    const drop = writes.filter((b) => /^(rj|udel)-/.test(b.attrs["data-k"]));
    assert.deepEqual(drop.map((b) => b.textContent), ["Discard", "Discard"]);
    for (const b of drop) assert.match(b.attrs["aria-label"], /^Discard /);
  }
});

test("dashboard: without the key, Ideas write controls are disabled", async () => {
  const idea = { id: 1, round_id: 1, name: "Idea 1", level: "dream", scene: "A scene.", breaks: "A rule.", status: "new", opinions: [] };
  const round = { id: 1, repo: "c:/x", topic: "Round", created: "2026-01-01T10:00:00.000Z" };
  for (const key of ["", "token"]) {
    const ui = await openPage({ handle: (p) => (p.startsWith("/api/ideas") ? { repos: ["c:/x"], rounds: [round], ideas: [{ ...idea }] } : null) }, { key });
    await click(ui, "ln-ideas");
    const card = ui.made.find((n) => n.tagName === "article");
    const controls = card.all().filter((n) => n.tagName === "button" || n.tagName === "select");
    assert.equal(controls.length, 5);
    for (const c of controls) assert.equal(!!c.disabled, !key, c.textContent);
  }
});

test("dashboard: Refresh and auto-refresh on Raw tables reload the table list", async () => {
  let rows = 1;
  const ui = await openPage({
    handle: (p) => {
      if (p === "/api/tables") return [{ name: "dispatch", rows }];
      if (p.startsWith("/api/table?")) return { columns: [{ name: "id" }], rows: [[1]], total: rows, offset: 0, limit: 100 };
      return null;
    },
  });
  await click(ui, "tab-crew");
  await click(ui, "ln-data");
  const count = () => ui.$("d-table").childNodes.map((o) => o.textContent);
  rows = 6000;
  await click(ui, "refresh");
  assert.deepEqual(count(), ["dispatch (6,000)"]);
  assert.match(ui.$("d-csv-note").textContent, /first 5,000 rows/);
  rows = 7;
  await ui.auto();
  assert.deepEqual(count(), ["dispatch (7)"]);
});

test("dashboard: a page older than its server asks for a reload", async () => {
  let version = "1.0.0";
  const ui = await openPage({ handle: (p) => (p === "/api/health" ? { ok: true, version } : null) });
  await ui.auto();
  assert.equal(ui.$("outdated").textContent, "");
  version = "1.0.1";
  await ui.auto();
  assert.match(ui.$("outdated").textContent, /dashboard was updated\. Reload the page\./);
});

const asset = (path, type, src) => ({ path, type, size: 2048, mtime: Date.UTC(2026, 0, 2), ...(src ? { src } : {}) });

test("assets: hostile names stay text, a foreign src is refused, @path is quoted", async () => {
  const hostile = "docs/<img src=x onerror=alert(1)> a.png";
  const ui = await openPage({ items: [asset(hostile, "image", "/api/assets/file/t1"), asset("b.png", "image", "https://evil.example/b.png"), asset("n.md", "text")], hidden: 2, truncated: true });
  const [first, second, third] = ui.cards();
  const [img] = ui.find(first, "img");
  assert.equal(img.src, "/api/assets/file/t1");
  assert.equal(img.getAttribute("alt"), "<img src=x onerror=alert(1)> a.png");
  assert.equal(ui.find(second, "img").length, 0);
  assert.match(second.textContent, /No preview/);
  ui.button(first, "Copy @path").fire("click");
  await ui.settle();
  ui.button(second, "Copy @path").fire("click");
  await ui.settle();
  assert.deepEqual(ui.copied, [`@"${hostile}"`, "@b.png"]);
  assert.equal(ui.calls.find((c) => c.path.startsWith("/api/assets?")).opts.headers["X-Crew-Token"], "token");
  assert.equal(ui.$("as-hidden").textContent, "2 not shown: possible secrets or linked files.");
  assert.match(ui.$("as-truncated").textContent, /first 5,000/);
  const [tile] = ui.find(third, "button");
  assert.equal(tile.textContent, "mdShow text");
  assert.equal(tile.getAttribute("aria-label"), "Show text: n.md");
  assert.equal(tile.getAttribute("aria-expanded"), "false");
  tile.fire("click");
  await ui.settle();
  assert.equal(tile.textContent, "mdHide text");
  assert.equal(tile.getAttribute("aria-label"), "Hide text: n.md");
  assert.equal(tile.getAttribute("aria-expanded"), "true");
  assert.equal(ui.find(third, "pre")[0].textContent, "<b>hi</b>");
  assert.match(third.textContent, /Cut: only the beginning/);
  const acts = ui.find(third, "button").slice(1);
  assert.deepEqual(acts.map((b) => [b.textContent, b.getAttribute("aria-label"), b.className]), [
    ["Copy @path", "Copy @path: n.md", ""], ["Copy path", "Copy path: n.md", "as-quiet"], ["Folder", "Open folder: n.md", "as-quiet"]]);
  // The full-size view of an image has these: they are not on its card too.
  assert.deepEqual([first, second].map((card) => ui.button(card, "Folder").hidden), [true, false]);
  ui.button(second, "Folder").fire("click");
  await ui.settle();
  assert.match(ui.$("as-status").textContent, /That folder name is not allowed/);
});

test("assets: filters make the query, and the empty, no-match, no-git and no-key states show", async () => {
  const server = { items: [] };
  const ui = await openPage(server);
  assert.deepEqual(ui.queries().at(-1), { repo: "c:/x", sort: "date", offset: "0", limit: "60" });
  assert.match(ui.$("as-none").textContent, /No images, video/);
  for (const [id, value] of [["as-type", "audio"], ["as-folder", "docs"], ["as-sort", "size"]]) { ui.$(id).value = value; ui.$(id).fire("change"); }
  ui.$("as-q").value = " song ";
  ui.$("as-q").fire("input");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(ui.queries().at(-1), { repo: "c:/x", type: "audio", folder: "docs", q: "song", sort: "size", offset: "0", limit: "60" });
  assert.equal(ui.$("as-nomatch").hidden, false);
  ui.$("as-clear").fire("click");
  await ui.settle();
  assert.deepEqual(ui.queries().at(-1), { repo: "c:/x", sort: "size", offset: "0", limit: "60" });
  server.error = { error: "no", code: "NO_GIT" };
  await ui.auto();
  assert.match(ui.$("as-nogit").textContent, /needs a git repository/);
  assert.equal(ui.$("as-banner").hidden, true);
  const locked = await openPage({ items: [] }, { key: "" });
  assert.equal(locked.$("as-locked").hidden, false);
  assert.equal(locked.$("as-main").hidden, true);
  assert.equal(locked.$("lc-files").textContent, "not shown");
  assert.equal(locked.queries().length, 0);
});

test("assets: refresh keeps the cards, a playing video stays put and Show more pages survive", async () => {
  const items = Array.from({ length: 70 }, (_, i) => asset(`v${i}.mp4`, "video", `/api/assets/file/t${i}`));
  const server = { items: items.slice(0, 2) };
  const ui = await openPage(server);
  const [first, second] = ui.cards();
  const [video] = ui.find(second, "video");
  video.paused = false;
  await ui.auto();
  assert.deepEqual([...ui.cards()], [first, second]);
  const list = ui.$("as-list"), moved = [], insert = list.insertBefore.bind(list);
  list.insertBefore = (n, ref) => { moved.push(n); return insert(n, ref); };
  server.items = [items[5], items[1], items[0]];
  await ui.auto();
  assert.equal(ui.cards()[1], second);
  assert.equal(ui.cards()[2], first);
  assert.ok(!moved.includes(second));
  // A load error reads the list once for a new ticket.
  server.items = [{ ...items[1], src: "/api/assets/file/new" }];
  video.fire("error");
  await ui.settle();
  assert.equal(video.src, "/api/assets/file/new");
  const n = ui.queries().length;
  video.fire("error");
  await ui.settle();
  assert.equal(ui.queries().length, n);
  server.items = items;
  ui.$("as-more").fire("click");
  await ui.settle();
  assert.equal(ui.queries().at(-1).offset, "60");
  assert.equal(ui.cards().length, 70);
  await ui.auto();
  assert.equal(ui.cards().length, 70);
});

test("assets: the full-size dialog steps through the images and gives focus back; a link opens it", async () => {
  const items = [asset("a.svg", "image", "/api/assets/file/a"), asset("b.png", "image", "/api/assets/file/b")];
  const ui = await openPage({ items });
  const thumb = ui.find(ui.cards()[0], "button")[0];
  thumb.fire("click");
  assert.equal(ui.dlg.open, true);
  assert.equal(ui.find(ui.$("as-dlg-box"), "img")[0].src, "/api/assets/file/a");
  ui.$("as-next").fire("click");
  assert.equal(ui.$("as-dlg-title").textContent, "b.png");
  await ui.auto();
  assert.equal(ui.dlg.open, true);
  ui.$("as-close").fire("click");
  assert.equal(ui.doc.activeElement, thumb);

  const linked = await openPage({ items, open: { repo: "c:/x", path: "b.png", name: "b.png", src: "/api/assets/file/b" } }, { hash: "#c=code" });
  assert.equal(linked.$("view-project").hidden, false);
  assert.equal(linked.$("lb-files").hidden, false);
  assert.equal(linked.$("as-dlg-title").textContent, "b.png");
  assert.equal(linked.find(linked.$("as-dlg-box"), "img")[0].src, "/api/assets/file/b");
  assert.equal(linked.$("as-prev").hidden, false);
});

test("assets: video loads its frame, and a failed image is tried once per refresh", async () => {
  const ui = await openPage({ items: [asset("v.mp4", "video", "/api/assets/file/v"), asset("a.png", "image", "/api/assets/file/a")] });
  const [first, card] = ui.cards();
  assert.equal(ui.find(first, "video")[0].getAttribute("preload"), "metadata");
  const [img] = ui.find(card, "img"), [thumb] = ui.find(card, "button");
  const sets = [];
  let src = img.src;
  Object.defineProperty(img, "src", { get: () => src, set: (v) => { src = v; sets.push(v); } });
  img.fire("error");
  await ui.settle();
  img.fire("error");
  assert.equal(thumb.hidden, true);
  assert.match(card.textContent, /Could not load this file/);
  const lists = ui.queries().length;
  sets.length = 0;
  await ui.auto();
  assert.equal(ui.cards()[1], card);
  assert.equal(sets.length, 1);
  img.fire("error");
  assert.equal(ui.queries().length, lists + 1);
  assert.equal(thumb.hidden, true);
  await ui.auto();
  img.fire("load");
  assert.equal(thumb.hidden, false);
  assert.doesNotMatch(card.textContent, /Could not load/);
});

test("assets: a link without a repo shows the image and only the buttons that can work", async () => {
  const ui = await openPage({ items: [asset("b.png", "image", "/api/assets/file/b")], open: { path: "b.png", name: "b.png", src: "/api/assets/file/x" } }, { hash: "#c=code" });
  assert.equal(ui.dlg.open, true);
  assert.equal(ui.find(ui.$("as-dlg-box"), "img")[0].src, "/api/assets/file/x");
  assert.equal(ui.$("as-dlg-folder").hidden, true);
  assert.equal(ui.$("as-dlg-ref").hidden, false);
  assert.equal(ui.doc.activeElement, ui.$("as-dlg-ref"));
  assert.equal(ui.$("as-prev").hidden, true);
  const pasted = await openPage({ items: [], open: { name: "clip.png", src: "/api/assets/file/y" } }, { hash: "#c=code" });
  for (const id of ["as-dlg-copy", "as-dlg-ref", "as-dlg-folder"]) assert.equal(pasted.$(id).hidden, true);
  assert.equal(pasted.doc.activeElement, pasted.$("as-close"));
});

test("app.js declares each top-level name once", () => {
  // A second `var` or `function` of a name replaces the first without an error.
  const js = readFileSync(new URL(repoUrl("scripts/dashboard/app.js")), "utf8");
  const names = [...js.matchAll(/^ {2}(?:async )?(?:function|var) (\w+)/gm)].map((m) => m[1]);
  assert.ok(names.length > 100, "the names are found");
  assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), []);
});

// ---- Three places, one repo selector. ----

const PAGE_JS = readFileSync(new URL(repoUrl("scripts/dashboard/app.js")), "utf8");
const PAGE_HTML = readFileSync(new URL(repoUrl("scripts/dashboard/index.html")), "utf8");
const tick = (ui, from) => ui.calls.slice(from).map((c) => c.path);
const summary = (n) => ({ sessions: 1, dispatches: n, done: n, tokens: 5, cost_known_runs: 0 });
// Name, figure and the notes of each of the four.
const figures = (ui) => ui.$("kpis").childNodes.map((k) => k.childNodes.map((n) => n.textContent));
const crewServer = (o = {}) => ({
  handle: (p) => {
    if (p.startsWith("/api/summary")) return o.fail ?? summary(o.runs ?? 1);
    if (p.startsWith("/api/chains")) return [{ session_id: "s1", role: "crew-ui", steps: [{ id: "r1", model: "haiku", effort: "low", status: "blocked", cost_usd: o.cost ?? 0.1 }, { id: "r2", model: "opus", effort: "high", status: "done", cost_usd: null }] }];
    if (p === "/api/tables") return [{ name: "todo", rows: 1 }];
    if (p.startsWith("/api/table?")) return { columns: [{ name: "id" }], rows: [[1]], total: 1, offset: 0, limit: 100 };
    return null;
  },
});

test("page: every id that app.js looks up is in index.html", async () => {
  const has = new Set([...PAGE_HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  // Those that the page makes itself.
  const made = new Set([...PAGE_JS.matchAll(/\bid: "([\w-]+)"|\.id = "([\w-]+)"/g)].map((m) => m[1] ?? m[2]));
  const asked = new Set([...PAGE_JS.matchAll(/\$\("([\w-]+)"\)/g)].map((m) => m[1]));
  assert.ok(asked.size > 150, "the lookups are found");
  // And the ids that are put together while it runs.
  const ui = await openPage(crewServer());
  for (const tab of ["tab-project", "tab-chats", "tab-crew"]) {
    await click(ui, tab);
    for (const [, name] of PAGE_JS.matchAll(/section\(\{ name: "(\w+)"/g)) if (ui.$("lb-" + name).hidden === true) await click(ui, "ln-" + name);
  }
  // The checks above ask for the lines of the sections that are always open and have none.
  for (const id of ui.byId.keys()) if (!/^lb-(chats|needs|runs)$/.test(id)) asked.add(id);
  assert.deepEqual([...asked].filter((id) => !has.has(id) && !made.has(id)), []);
});

test("page: every section is closed at first, and its line says what is in it", async () => {
  const ui = await openPage({ handle: (p) => (p.startsWith("/api/project?") ? { ...projectData, counts: { ideas: { new: 1, liked: 2, discarded: 9 }, notes: 3, done_todos: 0 } } : null), items: [asset("a.png", "image")] }, { files: false });
  for (const m of PAGE_HTML.matchAll(/id="ln-(\w+)" aria-expanded="(\w+)" aria-controls="lb-(\w+)"/g)) assert.deepEqual([m[2], m[1]], ["false", m[3]]);
  assert.equal([...PAGE_HTML.matchAll(/class="ln-body[^>]*>/g)].filter((m) => !m[0].includes(" hidden")).length, 0);
  assert.deepEqual(["rules", "memories", "notes", "done"].map((n) => ui.$("lc-" + n).textContent), ["0", "1, 1 not used recently", "3", "0"]);
  assert.equal(ui.$("lc-ideas").textContent, "1 new, 2 liked");
  assert.match(ui.$("lc-files").textContent, /^1, newest /);
  assert.equal(ui.$("lc-findings").textContent, "0");
  await click(ui, "tab-crew");
  assert.deepEqual([ui.$("view-project").hidden, ui.$("view-crew").hidden, ui.$("tab-crew").attrs["aria-selected"]], [true, false, "true"]);
});

test("page: the timer reads only the open sections of the place on screen", async () => {
  const ui = await openPage(crewServer(), { files: false });
  const pages = (from) => [...new Set(tick(ui, from).map((p) => p.split("?")[0]))].sort();
  let from = ui.calls.length;
  await ui.auto();
  // Needs you is always open; the first answer holds the counts of the closed lines too.
  assert.deepEqual(pages(from), ["/api/findings", "/api/health", "/api/project", "/api/projects"]);
  await click(ui, "ln-files");
  await click(ui, "tab-crew");
  await click(ui, "ln-data");
  from = ui.calls.length;
  await ui.auto();
  // And the figures, and what the number on the Project tab needs.
  assert.deepEqual(pages(from), ["/api/findings", "/api/health", "/api/project", "/api/projects", "/api/summary", "/api/table", "/api/tables"]);
});

test("page: the error of a section stays while another one succeeds", async () => {
  const o = { fail: 500 };
  const ui = await openPage(crewServer(o), { files: false });
  await click(ui, "tab-crew");
  await click(ui, "ln-data");
  for (let i = 0; i < 2; i++) {
    assert.match(ui.$("le-runs").textContent, /Could not load data\. .*refused/);
    assert.deepEqual(figures(ui).map((f) => f[1]), ["–", "–", "–", "–"], "not 0");
    assert.equal(ui.$("empty").hidden, true, "and not that there was no run");
    assert.equal(ui.$("le-data").textContent, "");
    assert.equal(ui.$("lc-data").textContent, "1");
    assert.equal(ui.$("error").textContent, "");
    await ui.auto();
  }
  delete o.fail;
  await ui.auto();
  assert.equal(ui.$("le-runs").textContent, "");
  assert.equal(figures(ui)[2][1], "1");
});

test("page: focus survives the timer in Retries, also when the numbers change", async () => {
  const o = {};
  const ui = await openPage(crewServer(o), { files: false });
  await click(ui, "tab-crew");
  await click(ui, "ln-retries");
  const button = () => ui.find(ui.$("chains"), "button")[0];
  const first = button();
  first.focus();
  await ui.auto();
  assert.equal(button(), first, "the same answer is not drawn again");
  o.cost = 2;
  await ui.auto();
  assert.notEqual(button(), first);
  assert.equal(ui.doc.activeElement, button());
});

test("page: the first repo is the stored one, else that of the newest chat; it goes to every section as project=", async () => {
  const first = async (opts, server = {}) => {
    const ui = await openPage(server, { files: false, ...opts });
    return [ui.$("repo").value, ui.stored["crew-repo"], ui.calls.filter((c) => c.path.startsWith("/api/project?")).at(-1).path];
  };
  const q = (key) => "/api/project?counts=1" + (key ? "&project=" + encodeURIComponent(key) : "");
  assert.deepEqual(await first({}), ["c:/x", undefined, q("c:/x")]);
  assert.deepEqual(await first({ stored: { "crew-repo": "" } }), ["", "", q("")], "All repos is a choice too");
  assert.deepEqual(await first({ stored: { "crew-repo": "c:/y" } }), ["c:/y", "c:/y", q("c:/y")]);
  assert.deepEqual(await first({ stored: { "crew-repo": "c:/gone" } }), ["c:/x", "c:/gone", q("c:/x")]);
  // A repo that only findings name is there with the key, and only then.
  const onlyFindings = { handle: (p) => (p.startsWith("/api/findings") ? { repos: ["c:/f"], findings: [] } : null) };
  assert.deepEqual(await first({ stored: { "crew-repo": "c:/f" } }, onlyFindings), ["c:/f", "c:/f", q("c:/f")]);
  assert.deepEqual(await first({ stored: { "crew-repo": "c:/f" }, key: "" }, onlyFindings), ["c:/x", "c:/f", q("c:/x")]);

  const ui = await openPage(onlyFindings, { files: false });
  assert.deepEqual(ui.$("repo").childNodes.map((o) => [o.value, o.textContent]), [["", "All repos"], ["c:/f", "f"], ["c:/x", "x"], ["c:/y", "y"]]);
  await click(ui, "ln-ideas");
  await click(ui, "ln-notes");
  const from = ui.calls.length;
  await pickRepo(ui, "c:/y");
  assert.equal(ui.stored["crew-repo"], "c:/y");
  const asked = tick(ui, from);
  for (const path of ["/api/project?counts=1&", "/api/ideas?", "/api/findings?counts=1&", "/api/notes?"]) assert.ok(asked.includes(path + "project=c%3A%2Fy"), path);
  // The files route takes a folder: the project itself is listed here.
  assert.equal(ui.queries().at(-1).repo, "c:/y");
  await click(ui, "tab-crew");
  for (const path of ["summary", "daily", "roles", "models", "chains"]) {
    assert.equal(new URL(ui.calls.filter((c) => c.path.startsWith("/api/" + path + "?")).at(-1).path, "http://x").searchParams.get("project"), "c:/y", path);
  }
  assert.equal(ui.calls.some((c) => c.path.startsWith("/api/sessions")), false, "the sessions are in Chats");
  await click(ui, "tab-chats");
  assert.match(ui.calls.filter((c) => c.path.startsWith("/api/chats")).at(-1).path, /project=c%3A%2Fy/);
});

test("page: the stored repo is kept while the server is starting", async () => {
  let starting = true;
  const ui = await openPage({ handle: (p) => (starting && !p.startsWith("/api/health") ? 503 : null) }, { files: false, stored: { "crew-repo": "c:/y" } });
  assert.equal(ui.$("repo").value, "c:/y");
  assert.match(ui.$("error").textContent, /crew database is not available/);
  starting = false;
  await ui.auto();
  assert.equal(ui.$("error").textContent, "");
  assert.equal(ui.$("repo").value, "c:/y");
  assert.equal(ui.stored["crew-repo"], "c:/y");
  assert.ok(ui.calls.some((c) => c.path === "/api/project?counts=1&project=c%3A%2Fy"));
});

test("page: another repo keeps unsaved text", async () => {
  const idea = { id: 1, round_id: 1, name: "Idea 1", level: "dream", scene: "A scene.", breaks: "A rule.", status: "new", opinions: [] };
  const round = { id: 1, repo: "c:/x", topic: "Round", created: "2026-01-01T10:00:00.000Z" };
  const other = (p) => p.includes("project=c%3A%2Fy");
  const ui = await openPage({
    handle: (p) => {
      if (p.startsWith("/api/project?")) return other(p) ? { repos: [], rules: [], todos: [], memories: [], pending: [] } : structuredClone(projectData);
      if (p.startsWith("/api/ideas")) return other(p) ? { repos: [], rounds: [], ideas: [] } : { repos: ["c:/x"], rounds: [round], ideas: [{ ...idea }] };
      return null;
    },
  }, { files: false });
  await click(ui, "ln-ideas");
  await click(ui, "r-open");
  const typed = (root) => ui.find(root, "textarea").map((n) => n.value);
  ui.$("r-text").value = "new rule";
  ui.find(ui.$("n-rules"), "button").find((b) => b.attrs["data-k"] === "ued-4").fire("click");
  ui.find(ui.$("n-rules"), "textarea")[0].value = "edited rule";
  ui.find(ui.$("idea-list"), "button").find((b) => b.attrs["aria-label"] === "Give my opinion on Idea 1").fire("click");
  ui.find(ui.$("idea-list"), "textarea")[0].value = "half an opinion";
  await pickRepo(ui, "c:/y");
  assert.equal(ui.$("r-text").value, "new rule");
  assert.equal(typed(ui.$("n-edit"))[0], "edited rule");
  assert.match(ui.$("n-edit").textContent, /R4 is not in this view/);
  assert.deepEqual(typed(ui.$("idea-list")), ["half an opinion"]);
  assert.match(ui.$("idea-list").textContent, /not in the list any more/);
  // And the timer leaves it alone.
  await ui.auto();
  assert.equal(typed(ui.$("n-edit"))[0], "edited rule");
  assert.deepEqual(typed(ui.$("idea-list")), ["half an opinion"]);
});

test("page: an image link chooses its repo and opens Files; one of an unlisted repo leaves the repo alone", async () => {
  const items = [asset("b.png", "image", "/api/assets/file/b")];
  const image = { path: "b.png", name: "b.png", src: "/api/assets/file/b" };
  // The stored spelling, which is not the key.
  const listed = await openPage({ items, open: { ...image, repo: "C:\\y" } }, { hash: "#c=code", key: "" });
  assert.equal(listed.$("repo").value, "c:/y");
  assert.deepEqual([listed.$("view-project").hidden, listed.$("lb-files").hidden, listed.dlg.open], [false, false, true]);
  assert.equal(listed.queries().at(-1).repo, "c:/y");
  assert.equal(listed.cards().length, 1);
  listed.$("as-close").fire("click");
  assert.equal(listed.doc.activeElement, listed.find(listed.cards()[0], "button")[0]);

  const unlisted = await openPage({ items: [], open: image }, { hash: "#c=code", key: "", stored: { "crew-repo": "c:/x" } });
  assert.deepEqual([unlisted.$("repo").value, unlisted.$("lb-files").hidden, unlisted.dlg.open], ["c:/x", false, true]);
  unlisted.$("as-close").fire("click");
  assert.equal(unlisted.doc.activeElement, unlisted.$("ln-files"));
});

test("page: an older server is said once, and nothing else is asked of it", async () => {
  const old = { handle: (p) => (p === "/api/health" ? null : 404) };
  const ui = await openPage(old);
  await click(ui, "ln-rules");
  await click(ui, "tab-crew");
  await click(ui, "ln-runs");
  await ui.auto();
  const said = [...ui.byId.values()].filter((n) => !n.parentNode && /older than this page/.test(n.textContent));
  assert.deepEqual(said, [ui.$("error")]);
  assert.equal(ui.$("error").textContent.split("older than this page").length, 2);
  assert.deepEqual([...new Set(ui.calls.map((c) => c.path))].sort(), ["/api/health", "/api/projects"]);
  // Restarted: the page goes on by itself.
  old.handle = () => null;
  await ui.auto();
  assert.equal(ui.$("error").textContent, "");
  assert.ok(ui.calls.some((c) => c.path.startsWith("/api/summary")));
});

test("page: the read-only note is on screen once, and goes away with the key", async () => {
  const ui = await openPage({}, { key: "" });
  for (const name of ["findings", "rules", "memories", "ideas", "notes"]) await click(ui, "ln-" + name);
  assert.match(ui.$("ro-note").textContent, /crew server open/);
  const others = [...ui.byId].filter(([id, n]) => id !== "ro-note" && !n.parentNode && /crew server open/.test(n.textContent));
  assert.deepEqual(others.map(([id]) => id), []);
  assert.deepEqual([ui.$("lc-findings").textContent, ui.$("find-main").hidden, ui.$("find-locked").hidden], ["not shown", true, false]);
  const keyed = await openPage({}, {});
  assert.equal(keyed.$("ro-note").textContent, "");
});

test("page: Files and What a new chat gets ask for a repo when all are chosen", async () => {
  const ui = await openPage({}, { stored: { "crew-repo": "" } });
  assert.equal(ui.$("lc-files").textContent, "choose a repo");
  assert.equal(ui.queries().length, 0);
  ui.find(ui.$("as-choose"), "button")[1].fire("click");
  await ui.settle();
  assert.equal(ui.$("repo").value, "c:/y");
  assert.equal(ui.$("as-main").hidden, false);
  assert.equal(ui.doc.activeElement, ui.$("as-type"));
  await pickRepo(ui, "");
  await click(ui, "tab-crew");
  await click(ui, "ln-context");
  assert.equal(ui.$("lc-context").textContent, "choose a repo");
  assert.equal(ui.calls.filter((c) => c.path.startsWith("/api/context")).length, 0);
  ui.find(ui.$("cx-state"), "button")[0].fire("click");
  await ui.settle();
  assert.equal(ui.calls.filter((c) => c.path.startsWith("/api/context")).at(-1).path, "/api/context?repo=c%3A%2Fx&moment=session");
});

// ---- Chats. ----

const ago = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();
const chatRow = (id, extra) => ({ id, saved: true, title: "Chat " + id, cwd: "c:/x", project: "c:/x", first_ts: ago(50), last_ts: ago(49), last: ago(49), messages: 2, images: 0, bytes_raw: 5, bytes_br: 5, runs: 0, tokens: 0, duration_ms: 0, cost_usd: null, first_task: null, ...extra });
const crewOnly = (id, extra) => chatRow(id, { saved: false, title: null, first_task: "Task of " + id, last_ts: null, messages: null, images: null, bytes_raw: null, bytes_br: null, runs: 2, tokens: 1500, duration_ms: 61000, cost_usd: 1.5, ...extra });
const chatRun = (id, extra) => ({ id, role: "crew-ui", model: "opus", effort: "high", status: "done", reason: null, task: "Do " + id, ts: ago(49), duration_ms: 30500, tokens: 750, cost_usd: 0.75, retry_of: null, escalated: 0, ...extra });
// o.chats, o.runs, o.received; o.entries: the text of every saved chat.
function chatsServer(data = {}) {
  const o = { chats: [], runs: [], received: [], entries: [], ...data };
  o.handle = (p) => {
    const url = new URL(p, "http://x"), q = url.searchParams, page = (list) => ({ items: structuredClone(list.slice(+q.get("offset"), +q.get("offset") + (+q.get("limit") || 200))), total: list.length });
    if (url.pathname === "/api/chats") return { ...page(o.chats.filter((c) => (!q.get("project") || c.project === q.get("project")) && (c.title ?? c.first_task).includes(q.get("q") ?? ""))), ...o.more };
    if (url.pathname === "/api/dispatches") return o.runs === 500 ? 500 : structuredClone(o.runs);
    if (url.pathname === "/api/backup/outline") return page(o.entries);
    if (url.pathname === "/api/backup") return { entries: page(o.entries).items };
    if (url.pathname === "/api/backup/context") return page(o.received);
    if (url.pathname === "/api/chains") return [{ session_id: "b", role: "crew-ui", steps: [{ id: "r1", model: "haiku", effort: "low", status: "blocked" }, { id: "r2", model: "opus", effort: "high", status: "done", cost_usd: 0.5 }] }];
    if (url.pathname === "/api/summary") return summary(2);
    return null;
  };
  return o;
}
const openChats = async (o, opts) => { const ui = await openPage(o, { files: false, ...opts }); await click(ui, "tab-chats"); return ui; };
const chatButtons = (ui) => ui.find(ui.$("s-list"), "button");
const openChat = async (ui, id) => { chatButtons(ui).find((b) => b.attrs["data-id"] === id).fire("click"); await ui.settle(); };
const parts = (b) => b.childNodes.at(-1).childNodes.map((n) => n.textContent);
const pane = (ui) => ["read", "work", "got"].filter((k) => !ui.$("sx-" + k).hidden).join();
const backups = (ui) => ui.calls.filter((c) => c.path.startsWith("/api/backup")).length;
const talk = (n) => Array.from({ length: n }, (_, i) => ({ n: i, cat: i % 2 ? "assistant" : "user", ts: ago(49), text: "Entry " + i }));

test("page: Chats lists the chats of the repo, and closes an open one of another repo", async () => {
  const o = chatsServer({ chats: [chatRow("a"), crewOnly("b", { cost_usd: null }), chatRow("c", { project: "c:/y", cwd: "c:/y" })], entries: [{ n: 0, cat: "system", ts: ago(49), text: "x" }] });
  const ui = await openChats(o);
  assert.equal(ui.$("s-count").textContent, "2 chats");
  await openChat(ui, "a");
  assert.equal(ui.$("s-title").textContent, "Chat a");
  assert.equal(pane(ui), "read");
  await pickRepo(ui, "");
  assert.equal(ui.$("s-title").textContent, "Chat a", "All repos has it too");
  assert.deepEqual(parts(chatButtons(ui)[0])[0], "x", "and names the repo of each");
  // A chat that started further down says where; a linked worktree goes by its repo.
  Object.assign(o.chats[0], { cwd: "C:\\x\\Src\\app" });
  Object.assign(o.chats[1], { cwd: "c:/x-wt" });
  await ui.auto();
  assert.deepEqual(chatButtons(ui).slice(0, 2).map((b) => parts(b)[0]), ["x / Src/app", "x"]);
  assert.match(ui.$("sx-facts").textContent, /^x/);
  await pickRepo(ui, "c:/y");
  assert.equal(ui.$("s-title").textContent, "Pick a chat to read it");
  assert.equal(ui.$("sx-state").textContent, "");
  assert.deepEqual(chatButtons(ui).map((b) => b.attrs["data-id"]), ["c"]);
});

test("chats: the list says the crew work and which chat has no copy, and leaves out what is unknown", async () => {
  const o = chatsServer({ chats: [crewOnly("new", { last: ago(1) }), chatRow("a", { runs: 1, cost_usd: 0.5, images: 3 }), crewOnly("old", { cost_usd: null }), chatRow("empty", { messages: 0 })] });
  const ui = await openChats(o);
  const said = () => chatButtons(ui).map((b) => [b.childNodes[0].textContent, ...parts(b).slice(1)]);
  assert.deepEqual(said(), [["Task of new", "2 runs, $1.50", "no saved copy yet"], ["Chat a", "1 run, $0.50", "3 images"], ["Task of old", "2 runs", "no saved copy"], ["Chat empty"]]);
  assert.match(ui.$("s-list").childNodes.at(-1).childNodes[0].textContent, /^1 empty chat$/);
  // With the backups off none will come.
  o.more = { disabled: true };
  await ui.auto();
  assert.equal(said()[0].at(-1), "no saved copy");
});

test("chats: one without a copy opens on its crew work, never asks for the copy, and gets its text when there is one", async () => {
  const o = chatsServer({ chats: [crewOnly("b")], runs: [chatRun("r2", { retry_of: "r1", escalated: 1 }), chatRun("r1", { status: "blocked", reason: "No <b>key</b>" })], entries: talk(2) });
  const ui = await openChats(o);
  await openChat(ui, "b");
  assert.deepEqual([pane(ui), ui.$("s-title").textContent, ui.$("sx-work-sum").textContent], ["work", "Task of b", "2 runs, 1.5k tokens, $1.50, 1m01s"]);
  assert.match(ui.$("sx-work-note").textContent, /has no saved copy\. Only the crew work is kept/);
  assert.match(ui.$("sx-work-table").textContent, /retry of #r1.*escalated.*Reason: No <b>key<\/b>/);
  const asked = ui.calls.find((c) => c.path.startsWith("/api/dispatches")).path;
  assert.equal(asked, "/api/dispatches?session=b&limit=200", "whatever the repo and the time range are");
  assert.deepEqual(["talk", "log", "work", "got"].map((k) => [ui.$("sx-p-" + k).attrs["aria-disabled"], ui.$("sx-p-" + k).title]), [["true", "No saved copy"], ["true", "No saved copy"], ["false", ""], ["true", "No saved copy"]]);
  for (const k of ["talk", "log", "got"]) await click(ui, "sx-p-" + k);
  await ui.auto();
  assert.deepEqual([pane(ui), backups(ui)], ["work", 0]);
  // The chat ended: the timer brings its copy, and the crew work stays on screen.
  Object.assign(o.chats[0], chatRow("b", { runs: 2 }));
  await ui.auto();
  assert.deepEqual([pane(ui), ui.$("s-title").textContent, ui.$("sx-work-note").hidden, ui.$("sx-p-talk").attrs["aria-disabled"], backups(ui)], ["work", "Chat b", true, "false", 0]);
  await click(ui, "sx-p-talk");
  assert.equal(pane(ui), "read");
  assert.match(ui.$("sx-talk").textContent, /Entry 0.*Entry 1/);
});

test("chats: crew work says when there is none, why it did not load, and when not all runs are shown", async () => {
  const o = chatsServer({ chats: [chatRow("a", { runs: 230, tokens: 9000, cost_usd: 3 })], runs: 500, entries: talk(2) });
  const ui = await openChats(o);
  await openChat(ui, "a");
  await click(ui, "sx-p-work");
  assert.equal(ui.$("sx-work-err").textContent, "Could not load the crew work. refusedTry again");
  o.runs = [];
  ui.button(ui.$("sx-work-err"), "Try again").fire("click");
  await ui.settle();
  assert.deepEqual([ui.$("sx-work-err").textContent, ui.$("sx-work-sum").textContent, ui.$("sx-work-scroll").hidden], ["", "The crew did not work in this chat.", true]);
  o.runs = Array.from({ length: 200 }, (_, i) => chatRun("r" + i));
  await ui.auto();
  assert.equal(ui.$("sx-work-sum").textContent, "230 runs, 9k tokens, $3.00. Showing 200 of 230 runs.");
});

test("chats: Show more adds a page, also past the 1,000 of one answer; a search starts again", async () => {
  const o = chatsServer({ chats: Array.from({ length: 1250 }, (_, i) => chatRow("c" + i)) });
  const ui = await openChats(o);
  const last = () => { const all = ui.calls.filter((c) => c.path.startsWith("/api/chats")); return all.at(-1).path.split("&project")[0]; };
  assert.deepEqual([chatButtons(ui).length, ui.$("s-count").textContent, ui.$("s-more").textContent, last()], [200, "Showing the latest 200 of 1,250.", "Show 200 more", "/api/chats?limit=200"]);
  ui.$("s-more").focus();
  await click(ui, "s-more");
  assert.deepEqual([chatButtons(ui).length, last(), ui.doc.activeElement.attrs["data-id"]], [400, "/api/chats?limit=400", "c200"]);
  for (let i = 0; i < 5; i++) await click(ui, "s-more");
  assert.deepEqual([new Set(chatButtons(ui).map((b) => b.attrs["data-id"])).size, ui.$("s-count").textContent, ui.$("s-more").hidden, last()], [1250, "1,250 chats", true, "/api/chats?limit=400&offset=1000"]);
  ui.$("s-q").value = "Chat c1";
  ui.$("s-q").fire("input");
  await new Promise((r) => setTimeout(r, 330));
  assert.match(last(), /limit=200&q=Chat\+c1$/);
});

test("chats: a retry opens its chat at that run, also when the list does not show the chat", async () => {
  const o = chatsServer({ chats: [...Array.from({ length: 210 }, (_, i) => chatRow("c" + i)), crewOnly("b")], runs: [chatRun("r2"), chatRun("r1")] });
  const ui = await openPage(o, { files: false });
  await click(ui, "tab-crew");
  await click(ui, "ln-retries");
  const step = (text) => ui.find(ui.$("chains"), "button").find((b) => b.textContent.startsWith(text));
  step("opus/high").fire("click");
  await ui.settle();
  await ui.settle();
  assert.deepEqual([ui.$("view-chats").hidden, ui.$("s-title").textContent, pane(ui), ui.doc.activeElement.attrs["data-run"]], [false, "Task of b", "work", "r2"]);
  assert.equal(backups(ui), 0);
  // The same chat, another run.
  await click(ui, "tab-crew");
  step("haiku/low").fire("click");
  await ui.settle();
  assert.equal(ui.doc.activeElement.attrs["data-run"], "r1");
  // The timer does not take the focus away.
  o.runs.push(chatRun("r0"));
  await ui.auto();
  assert.deepEqual([ui.doc.activeElement.attrs["data-run"], ui.find(ui.$("sx-work-table"), "tr").length], ["r1", 4]);
  assert.ok(ui.$("sx-work-table").contains(ui.doc.activeElement));
});

test("chats: Conversation, Crew work, Conversation is the same place, also when the chat grew meanwhile", async () => {
  const o = chatsServer({ chats: [chatRow("a", { messages: 40 })], runs: [chatRun("r1")], entries: talk(40) });
  const ui = await openChats(o);
  // The blocks are 100 px high, from 300 px on.
  ui.doc.rect = (n) => ("data-b" in n.attrs ? { top: 300 + n.attrs["data-b"] * 100 - ui.window.scrollY, bottom: 400 + n.attrs["data-b"] * 100 - ui.window.scrollY, height: 100 } : null);
  await openChat(ui, "a");
  const blocks = ui.$("sx-blocks") && ui.$("sx-talk").querySelector('[data-b="20"]');
  assert.ok(blocks);
  ui.window.scrollY = 1510;
  await click(ui, "sx-p-work");
  assert.deepEqual([pane(ui), ui.$("sx-find").hidden, ui.$("sx-talkbar").hidden], ["work", true, true]);
  ui.window.scrollY = 0; // the crew work is shorter
  o.entries = talk(42);
  Object.assign(o.chats[0], { messages: 42, bytes_raw: 9 });
  const before = backups(ui);
  await ui.auto();
  await ui.auto();
  assert.equal(backups(ui), before, "the reader measures the page: nothing is drawn in it while it is hidden");
  await click(ui, "sx-p-talk");
  assert.deepEqual([pane(ui), ui.window.scrollY], ["read", 1510]);
  assert.ok(backups(ui) > before);
  assert.match(ui.$("sx-facts").textContent, /42 messages/);
  assert.equal(ui.$("sx-talk").querySelector('[data-b="20"]'), blocks, "and not drawn again");
});

test("chats: Received lists what was injected, reads the text only for Go to place, and links to the preview", async () => {
  const o = chatsServer({ chats: [chatRow("a"), crewOnly("b")], runs: [], entries: talk(4), received: [{ n: 2, source: "rules", event: "SessionStart", text: "x".repeat(400) }, { n: 3, source: "unknown", event: null, text: "y" }] });
  const ui = await openChats(o);
  await openChat(ui, "a");
  assert.equal(ui.$("sx-facts").textContent.includes("inject"), false);
  await click(ui, "sx-p-got");
  assert.deepEqual([pane(ui), ui.$("sx-p-got").attrs["aria-pressed"], ui.$("sx-p-talk").attrs["aria-pressed"]], ["got", "true", "false"]);
  assert.match(ui.$("sx-injline").textContent, /^2 items, about 101 tokens, recorded in this chat\. See what this repo gets today$/);
  assert.equal(ui.$("sx-injall").querySelectorAll("details").filter((d) => d.open).length, 0);
  ui.button(ui.$("sx-injall"), "Go to place").fire("click");
  await ui.settle();
  assert.equal(pane(ui), "read");
  assert.equal(ui.doc.activeElement.tagName, "summary");
  assert.match(ui.doc.activeElement.textContent, /^rules/);
  // Another chat opens in the text again.
  await click(ui, "sx-p-got");
  await openChat(ui, "b");
  assert.equal(ui.$("sx-injall").textContent, "");
  await openChat(ui, "a");
  assert.equal(pane(ui), "read");
  await click(ui, "sx-p-got");
  ui.button(ui.$("sx-injline"), "See what this repo gets today").fire("click");
  await ui.settle();
  assert.deepEqual([ui.$("view-crew").hidden, focused(ui)], [false, "ln-context"]);
});

test("chats: Go to place reads the text first when a link opened the chat at its crew work", async () => {
  const ui = await openPage(chatsServer({ chats: [chatRow("b")], runs: [chatRun("r2")], entries: talk(4), received: [{ n: 2, source: "rules", event: "SessionStart", text: "x" }] }), { files: false });
  await click(ui, "tab-crew");
  await click(ui, "ln-retries");
  ui.find(ui.$("chains"), "button")[1].fire("click");
  await ui.settle();
  assert.deepEqual([pane(ui), backups(ui)], ["work", 0]);
  await click(ui, "sx-p-got");
  const asked = () => ui.calls.filter((c) => c.path.startsWith("/api/backup")).map((c) => c.path.split("?")[0]);
  assert.deepEqual(asked(), ["/api/backup/context"]);
  ui.button(ui.$("sx-injall"), "Go to place").fire("click");
  await ui.settle();
  assert.equal(pane(ui), "read");
  assert.deepEqual([ui.doc.activeElement.tagName, /^rules/.test(ui.doc.activeElement.textContent)], ["summary", true]);
  assert.deepEqual(asked(), ["/api/backup/context", "/api/backup/outline", "/api/backup"], "nothing twice");
});

// ---- Crew. ----

const role = (id, extra) => ({ role: id, runs: 1, total: 1, done: 1, blocked: 0, tokens: 1500, avg_ms: 60000, cost_usd: 0.5, ...extra });
const agent = (id, extra) => ({ id, source: "plugin", description: "Does " + id, disabled: false, ...extra });
// o.agents, o.roles, o.summary, o.context, o.days, o.models: the answers. o.fail: a path that is refused.
function crewData(data = {}) {
  const o = { agents: [agent("crew-a"), agent("crew-b"), agent("crew-c")], roles: [role("crew-b", { total: 9, blocked: 2 }), role("crew-a"), role("Explore", { cost_usd: null })], ...data };
  o.handle = (p, opts = {}) => {
    const path = p.split("?")[0];
    if (o.fail === path) return 500;
    if (path === "/api/agents") return structuredClone(o.agents);
    if (path.startsWith("/api/agents/")) { o.write = [opts.method, path]; return o.agents.find((a) => path.includes(a.id)); }
    if (path === "/api/roles") return structuredClone(/project=c%3A%2Fy/.test(p) ? [] : o.roles);
    if (path === "/api/summary") return { ...summary(4), ...o.summary };
    if (path === "/api/context" && o.context) return structuredClone(o.context);
    if (path === "/api/daily") return o.days ?? [];
    if (path === "/api/models") return o.models ?? [];
    return null;
  };
  return o;
}
const openCrew = async (o, line) => { const ui = await openPage(o, { files: false }); await click(ui, "tab-crew"); if (line) await click(ui, "ln-" + line); return ui; };
const agentRows = (ui) => ui.$("a-body").childNodes.map((tr) => [tr.childNodes[0].childNodes[0]?.textContent, ...tr.childNodes.slice(1, 6).map((c) => c.textContent)]);
const agentButton = (ui, id, act) => ui.find(ui.$("a-body"), "button").find((b) => b.attrs["data-agent"] === id && b.attrs["data-act"] === act);

test("crew: four figures, and under them only what is above 0", async () => {
  const o = crewData({ summary: { done: 3, blocked: 1, retries: 1, stale: 2, escalations: 1, not_started: 0, running: 0, duration_ms: 120000, cost_usd: 1.5, savings_usd: 9, cost_known_runs: 2, cost_unknown_runs: 1, budget: { daily_usd: 5, today_usd: 6 } } });
  const ui = await openCrew(o);
  assert.deepEqual(figures(ui), [
    ["Cost", "$1.50", "cost known for 2 of 3 runs", "Today: $6.00 of $5.00 (120%) ▲ over budget"], ["Saved vs all-opus", "$9.00"],
    ["Runs", "4", "3 done, 1 blocked, 1 retry", "2 stale, 1 escalation"], ["Tokens", "5", "2m00s of work in 1 chat"],
  ]);
  o.summary = { sessions: 0, dispatches: 0, tokens: 0, done: 0 };
  await ui.auto();
  assert.deepEqual([ui.$("kpis").hidden, ui.$("empty").textContent], [true, "No crew runs in this range. Try a longer range or all repos. Only Claude Code runs are recorded, not Codex or OpenCode ones."]);
});

test("crew: another time or repo takes the old numbers away at once, and open lines stay open", async () => {
  const o = crewData({ models: [{ model: "opus", runs: 4, tokens: 5, cost_usd: 1, avg_ms: 1, resolved: [] }] });
  const ui = await openCrew(o, "models");
  await click(ui, "ln-agents");
  assert.deepEqual([ui.$("lc-models").textContent, ui.$("lc-agents").textContent, ui.$("lc-retries").textContent], ["1", "3, 2 used", "0"]);
  const tr = ui.$("model-table").querySelectorAll("tbody tr")[0], row = [tr.attrs.role, ...tr.childNodes.map((c) => c.attrs.role + " " + c.attrs["data-l"])];
  const inner = o.handle;
  o.handle = (p, opts) => (/^\/api\/(summary|models|roles)/.test(p) ? new Promise(() => {}) : inner(p, opts));
  for (const change of [() => { ui.$("since").value = "all"; ui.$("since").fire("change"); }, () => { ui.$("repo").value = "c:/y"; ui.$("repo").fire("change"); }]) {
    change();
    assert.deepEqual([figures(ui).map((f) => f[1]).join(), ui.$("model-table").textContent, ui.$("lc-models").textContent, ui.$("lb-models").hidden], ["…,…,…,…", "", "", false]);
    assert.deepEqual(agentRows(ui).map((r) => r.join("")), ["crew-b", "crew-a", "crew-c"], "the agents stay, without numbers");
    await ui.settle();
  }
  // Rows can be blocks on a small screen: the roles and the names of the columns are in the cells.
  assert.deepEqual(row, ["row", "cell Model", "cell Runs", "cell Tokens", "cell Cost", "cell Avg", "cell Share"]);
  assert.ok(ui.calls.some((c) => c.path === "/api/models?project=c%3A%2Fx"), "all time sends no since");
});

test("crew: the charts are drawn again when the width of the window changes", async () => {
  const ui = await openCrew(crewData({ days: [{ day: "2026-12-30", dispatches: 2, tokens: 5 }] }), "day");
  const widths = () => ui.find(ui.$("charts"), "svg").map((s) => s.attrs.viewBox);
  assert.deepEqual(widths(), ["0 0 720 140", "0 0 720 140"]);
  ui.window.resize(360);
  assert.deepEqual(widths(), ["0 0 300 140", "0 0 300 140"]);
  ui.window.resize(1280);
  assert.deepEqual(widths(), ["0 0 720 140", "0 0 720 140"]);
});

test("crew: an answer for the old time that comes late is not shown", async () => {
  const o = crewData();
  const ui = await openCrew(o);
  const inner = o.handle;
  let release;
  o.handle = (p, opts) => (p.startsWith("/api/summary") ? new Promise((ok) => { release = () => ok({ ...summary(99) }); }) : inner(p, opts));
  await ui.auto();
  o.handle = inner;
  ui.$("since").value = "all";
  ui.$("since").fire("change");
  await ui.settle();
  release();
  await ui.settle();
  assert.equal(figures(ui)[2][1], "4");
});

test("crew: one table has every agent and every role of the log, joined by id", async () => {
  const o = crewData({ agents: [agent("crew-a"), agent("crew-b", { source: "override" }), agent("crew-c", { source: "user", disabled: true })] });
  const ui = await openCrew(o, "agents");
  assert.equal(ui.$("lc-agents").textContent, "3, 1 disabled, 2 used");
  assert.deepEqual(agentRows(ui), [["crew-b", "9", "2", "1.5k", "$0.50", "1m00s"], ["crew-a", "1", "0", "1.5k", "$0.50", "1m00s"], ["crew-c", "–", "–", "–", "–", "–"], ["Explore", "1", "0", "1.5k", "–", "1m00s"]]);
  const said = ui.$("a-body").childNodes.map((tr) => ui.find(tr, "button").map((b) => b.textContent).join());
  assert.deepEqual(said, ["Edit,Disable,Reset", "Edit,Disable", "Edit,Enable,Delete", ""]);
  assert.match(ui.$("a-body").childNodes[3].textContent, /Not in the list of agents/);
  // New numbers of the timer do not move the rows, and keep the focus. Refresh sorts again.
  o.roles[1].total = 20;
  agentButton(ui, "crew-a", "toggle").focus();
  await ui.auto();
  assert.deepEqual(agentRows(ui).map((r) => r.slice(0, 2).join()), ["crew-b,9", "crew-a,20", "crew-c,–", "Explore,1"]);
  assert.equal(ui.doc.activeElement, agentButton(ui, "crew-a", "toggle"));
  await click(ui, "refresh");
  assert.deepEqual(agentRows(ui).map((r) => r[0]), ["crew-a", "crew-b", "crew-c", "Explore"]);
  // The runs fail: the agents can still be used.
  o.fail = "/api/roles";
  await ui.auto();
  assert.match(ui.$("le-agents").textContent, /Could not load the runs of the agents\./);
  assert.deepEqual(agentRows(ui).map((r) => r.slice(0, 2).join()).slice(0, 3), ["crew-a,", "crew-b,", "crew-c,"]);
});

test("crew: a question and a form in Agents survive the timer and another repo; the numbers are of the new one", async () => {
  const o = crewData({ agents: [agent("crew-a"), agent("crew-b", { source: "override" })] });
  const ui = await openCrew(o, "agents");
  agentButton(ui, "crew-b", "reset").fire("click");
  const asks = () => ui.$("a-body").childNodes.filter((n) => n.className === "a-confirm-row").length;
  assert.equal(asks(), 1);
  o.roles[0].total = 10;
  await ui.auto();
  await pickRepo(ui, "c:/y");
  assert.equal(asks(), 1);
  assert.deepEqual(agentRows(ui).filter((r) => r[0]?.startsWith("crew-") && r.length === 6).map((r) => r.slice(0, 2).join()), ["crew-b,–", "crew-a,–"], "none of the old repo, and Explore is gone");
  ui.find(ui.$("a-body"), "button").find((b) => b.textContent === "Reset" && b.className === "danger").fire("click");
  await ui.settle();
  assert.deepEqual(o.write, ["POST", "/api/agents/crew-b/reset"]);
  // New agent opens the line. The typed text stays, whatever changes.
  await click(ui, "ln-agents");
  await click(ui, "a-new");
  assert.deepEqual([ui.$("lb-agents").hidden, ui.$("a-form").hidden, focused(ui)], [false, false, "a-form-title"]);
  ui.$("a-body-in").value = "half typed";
  await ui.auto();
  await pickRepo(ui, "c:/x");
  assert.deepEqual([ui.$("a-form").hidden, ui.$("a-body-in").value, ui.$("lc-agents").textContent], [false, "half typed", "2, 2 used"]);
});

test("crew: What a new chat gets has counts, sizes and links, and no second copy of a text", async () => {
  const text = "Never paint it red";
  const o = crewData({ context: { off: null, text: "RAW " + text, chars: 400, tokens_estimate: 100, differs: ["The branch."],
    blocks: [{ id: "rules", title: "Rules", source: "crew.db rules", text, items: [{ kind: "rule", id: 1, trigger: "all", text }] }, { id: "crew", title: "Crew", source: "agents/*.md", text: "Long instructions" }],
    excluded: [{ kind: "memory", id: 2, reason: "waiting for approval" }, { kind: "note", id: 3, reason: "over the note limit" }, { kind: "memory", id: 4, reason: "loads only on a trigger: topic:map" }],
    config: { changed: [], files: [], warnings: ["bad key"] } } });
  const ui = await openCrew(o, "context");
  const body = ["cx-blocks", "cx-config", "cx-excluded"].map((id) => ui.$(id).textContent).join("|");
  assert.equal(body.includes(text) || body.includes("Long instructions"), false);
  assert.match(ui.$("cx-blocks").textContent, /Rules.*1 item, about 5 tokens.*Go to R1.*For: Orchestrator \+ agents.*Crew/);
  assert.equal(ui.$("cx-raw").textContent, "RAW " + text);
  assert.equal(ui.button(ui.$("cx-blocks"), "Go to R1").attrs["aria-label"], "Go to R1: " + text);
  // The closed lines say what waits or is wrong; the reasons are in them.
  assert.deepEqual([ui.$("cx-excluded-n").textContent, ui.$("cx-config-n").textContent], ["3, 1 waiting for your approval", "0, 1 warning"]);
  assert.match(ui.$("cx-excluded").textContent, /Waiting for your approval.*Go to M2.*Go to N3.*On topic: map/);
  assert.equal([...ui.find(ui.$("cx-blocks"), "details"), ...ui.find(ui.$("cx-excluded"), "details")].filter((d) => d.open).length, 0);
  assert.equal(ui.calls.some((c) => c.path.startsWith("/api/table")), false, "no texts are asked for");
});

test("crew: the place has one h2, its lines are h3, and what is in them starts at h4", () => {
  const view = PAGE_HTML.slice(PAGE_HTML.indexOf('id="view-crew"'));
  assert.deepEqual([...view.matchAll(/<h2[^>]*>([^<]*)/g)].map((m) => m[1]), ["What the crew did"]);
  assert.deepEqual([...view.matchAll(/<h3 .*?id="ln-(\w+)"/g)].map((m) => m[1]), ["agents", "day", "models", "retries", "context", "data"]);
  // Names of places that are gone.
  for (const page of [PAGE_JS, PAGE_HTML]) assert.doesNotMatch(page, /\b(Overview|Assets|Sessions|Context|Data|Agents|Findings|Ideas|Project) tab\b/);
});

// ---- Project: Needs you, its lines and the search. ----

const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
const pTodo = (id, extra) => ({ id, text: "Todo " + id, status: "open", priority: 3, scope: "repo", repo: "c:/x", keywords: [], overdue: false, created: day(1), updated: day(1), ...extra });
const pMemory = (id, extra) => ({ id, rev: "m" + id, rule: "Memory " + id, why: "Because " + id, kind: "convention", importance: 2, scope: "repo", repo: "c:/x", triggers: [{ type: "always" }], hits: 0, created: day(1), ...extra });
const pRule = (id, extra) => ({ id, rev: "r" + id, text: "Rule " + id, why: "Reason " + id, status: "pending", audience: "all", audience_state: "ok", scope: "repo", repo: "c:/x", ...extra });
const pFinding = (id, extra) => ({ id, rev: "f" + id, kind: "bug", repo: "c:/x", title: "Finding " + id, severity: "high", status: "open", reproduced: true, category: "bug", path: "a.js", line: 1, scenario: "It breaks.", fix: "Mend it.", reproduction: [], ...extra });
// A small server: writes change its data. o.refuse: an answer for the writes instead.
function needsServer(data = {}) {
  const o = { rules: [], memories: [], pending: [], todos: [], findings: [], notes: [], ideas: [], elsewhere: undefined, writes: [], refuse: null, ...data };
  o.handle = (p, opts = {}) => {
    const url = new URL(p, "http://x"), path = url.pathname, body = opts.body && opts.method !== "GET" ? JSON.parse(opts.body) : null;
    if (body) {
      o.writes.push([opts.method, path, body]);
      if (o.refuse) return o.refuse;
      const id = Number(path.split("/")[3]), set = (list, more) => Object.assign(o[list].find((x) => x.id === id), more);
      if (path.startsWith("/api/rules/")) {
        if (opts.method === "DELETE") { o.rules = o.rules.filter((x) => x.id !== id); return { id }; }
        return structuredClone(set("rules", { status: body.status, rev: "next" }));
      }
      if (path.startsWith("/api/todos/")) return structuredClone(set("todos", { status: body.status, done_at: body.status === "done" ? day(0) : null }));
      if (path.startsWith("/api/findings/")) return structuredClone(set("findings", { status: body.status, rev: "next" }));
      const m = o.pending.find((x) => x.id === id);
      o.pending = o.pending.filter((x) => x.id !== id);
      if (path.endsWith("/approve")) o.memories.push(m);
      return m ?? { id };
    }
    if (path === "/api/project") return structuredClone({ repos: ["c:/x"], rules: o.rules, memories: o.memories, pending: o.pending, todos: o.todos, counts: { ideas: {}, notes: o.notes.length, done_todos: 0 }, elsewhere: o.elsewhere });
    if (path === "/api/findings") return o.findings === 500 ? 500 : structuredClone({ repos: [], findings: o.findings, elsewhere: { findings: 1 } });
    if (path === "/api/notes") return structuredClone({ notes: o.notes });
    if (path === "/api/ideas") return structuredClone({ repos: [], rounds: [{ id: 1, repo: "c:/x", topic: "Round", created: day(1) }], ideas: o.ideas });
    return null;
  };
  return o;
}
const openNeeds = (o, opts) => openPage(o, { files: false, ...opts });
const keys = (ui, box) => ui.$(box).all().map((n) => n.attrs["data-k"]).filter((k) => /^o-/.test(k ?? "")).map((k) => k.slice(2));
const control = (ui, key) => ["n-rules", "n-memories", "n-findings", "n-todos", "r-list", "p-rules", "done-list"].flatMap((box) => ui.$(box).all()).find((n) => n.attrs["data-k"] === key);
const focused = (ui) => ui.doc.activeElement?.attrs["data-k"] ?? [...ui.byId].find(([, n]) => n === ui.doc.activeElement)?.[0];
const press = async (ui, key, wait = true) => { const b = control(ui, key); b.focus(); b.fire("click"); if (wait) await ui.settle(); };
const pause = () => new Promise((r) => setTimeout(r, 520)); // a quicker second click is ignored

test("needs you: what waits is on top, in order and only there; the number leaves out the todos", async () => {
  const o = needsServer({
    rules: [pRule(1), pRule(2, { status: "active" }), pRule(3, { status: "off" })],
    pending: [pMemory(4, { importance: 1 }), pMemory(5, { importance: 5 })], memories: [pMemory(6)],
    findings: [pFinding(7), pFinding(8, { severity: "critical" }), pFinding(9, { severity: "low" }), pFinding(10, { status: "fixed" })],
    todos: [pTodo(11, { priority: 5 }), pTodo(12, { status: "blocked", priority: 4 }), pTodo(13, { status: "doing", priority: 1 }), pTodo(14, { overdue: true, priority: 1, due: day(3) }), pTodo(15, { status: "done", done_at: day(1) })],
    elsewhere: { rules: 1, memories: 0, todos: 2 },
  });
  const ui = await openNeeds(o);
  assert.deepEqual(["n-rules", "n-memories", "n-findings", "n-todos"].map((b) => keys(ui, b)), [["R1"], ["M5", "M4"], ["F8", "F7"], ["T14", "T13", "T11", "T12"]]);
  assert.deepEqual(["r-list", "p-rules", "find-list", "done-list"].map((b) => keys(ui, b)), [["R2", "R3"], ["M6"], ["F10", "F9"].sort((a) => (a === "F9" ? -1 : 1)), ["T15"]]);
  assert.deepEqual(["rules", "memories", "findings", "done"].map((n) => ui.$("lc-" + n).textContent), ["1 active, 1 off", "1", "1 open, 1 fixed", "1"]);
  assert.equal(ui.$("needs-n").textContent, "9");
  assert.equal(ui.$("n-tab-n").textContent, "5");
  assert.equal(ui.$("needs-more").textContent, "4 more in other repos");
  // The whole text and its effect, before it can be approved.
  assert.match(ui.$("n-rules").textContent, /Rule 1.*Reason 1.*Read at the start of every chat, by the orchestrator and all agents\./);
  assert.match(ui.$("n-memories").textContent, /Memory 5.*Because 5.*Loads when a session opens/);
  await click(ui, "needs-more");
  assert.equal(ui.$("repo").value, "");
  assert.equal(ui.$("needs-more").hidden, true);
  assert.equal(focused(ui), "needs-h");
});

test("needs you: nothing waiting is one line, and what was not read is never called nothing", async () => {
  const state = async (o, opts) => { const ui = await openNeeds(needsServer(o), opts); return [ui.$("needs-state").textContent, ui.$("n-tab").hidden, ui.$("needs-n").textContent]; };
  assert.deepEqual(await state({}), ["Nothing needs you.", true, ""]);
  assert.deepEqual(await state({}, { key: "" }), ["Nothing to approve and no open todo. Findings are not shown while the page is read-only.", true, ""]);
  assert.deepEqual(await state({ findings: 500 }), ["Nothing to approve and no open todo.", true, ""]);
  // Without the key the number has the approvals only; todos alone give none.
  const locked = await openNeeds(needsServer({ rules: [pRule(1)], findings: [pFinding(2)], elsewhere: { rules: 1, memories: 0, todos: 0 } }), { key: "" });
  assert.deepEqual([locked.$("n-tab-n").textContent, locked.$("needs-more").textContent], ["1", "1 more in another repo"]);
  assert.equal((await openNeeds(needsServer({ todos: [pTodo(1)] }))).$("n-tab").hidden, true);
});

test("needs you: approving sends the shown rev, moves the item to its line and the focus to the next text", async () => {
  const o = needsServer({ rules: [pRule(1), pRule(2)], pending: [pMemory(3), pMemory(4)] });
  const ui = await openNeeds(o);
  await press(ui, "uap-1");
  assert.deepEqual(o.writes, [["PUT", "/api/rules/1", { rev: "r1", status: "active" }]]);
  assert.deepEqual([keys(ui, "n-rules"), keys(ui, "r-list"), ui.$("lc-rules").textContent, ui.$("n-tab-n").textContent], [["R2"], ["R1"], "1 active", "3"]);
  assert.equal(focused(ui), "o-R2");
  await pause();
  await press(ui, "uap-2");
  assert.equal(focused(ui), "o-M4", "the first row of the next kind");
  await pause();
  await press(ui, "ap-4");
  assert.deepEqual(o.writes.at(-1), ["POST", "/api/memories/4/approve", { rev: "m4" }]);
  assert.deepEqual([keys(ui, "p-rules"), focused(ui)], [["M4"], "o-M3"]);
  await pause();
  await press(ui, "rj-3");
  assert.equal(ui.$("p-undo").hidden, false);
  assert.equal(focused(ui), "needs-h");
  assert.equal(ui.$("needs-state").textContent, "Nothing needs you.");
});

test("needs you: two quick clicks decide one item, and a pending one is not sent again", async () => {
  const o = needsServer({ rules: [pRule(1), pRule(2)] });
  const ui = await openNeeds(o);
  await press(ui, "uap-1");
  await press(ui, "uap-2"); // it has moved under the pointer
  assert.deepEqual(o.writes.map((w) => w[1]), ["/api/rules/1"]);
  assert.deepEqual(keys(ui, "n-rules"), ["R2"]);
});

test("needs you: a refused write puts the item back, says why next to it and gives the focus back", async () => {
  const o = needsServer({ pending: [pMemory(3), pMemory(4)], refuse: 409 });
  const ui = await openNeeds(o);
  await press(ui, "ap-4");
  assert.deepEqual(keys(ui, "n-memories"), ["M4", "M3"]);
  const row = ui.$("n-memories").childNodes.find((li) => li.attrs["data-item"] === "M4");
  assert.match(row.textContent, /Could not approve M4\. refused/);
  assert.equal(ui.$("p-toast").hidden, true, "not said twice");
  assert.equal(focused(ui), "ap-4");
  await ui.auto();
  assert.match(ui.$("n-memories").textContent, /Could not approve M4/);
  o.refuse = null;
  await pause();
  await press(ui, "ap-4");
  assert.doesNotMatch(ui.$("n-memories").textContent, /Could not/);
});

test("needs you: five todos, then the rest on request; done ones go to their line and come back with Undo", async () => {
  const o = needsServer({ todos: [1, 2, 3, 4, 5, 6, 7, 8].map((id) => pTodo(id, { priority: 9 - id })) });
  const ui = await openNeeds(o);
  assert.deepEqual([keys(ui, "n-todos").length, ui.$("needs-n").textContent, ui.$("n-more-todos").textContent], [5, "8", "Show 3 more todos"]);
  await press(ui, "tick-1");
  assert.deepEqual([keys(ui, "n-todos"), keys(ui, "done-list"), focused(ui)], [["T2", "T3", "T4", "T5", "T6"], ["T1"], "o-T2"]);
  ui.$("p-undo").fire("click");
  await ui.settle();
  assert.deepEqual([keys(ui, "n-todos")[0], keys(ui, "done-list"), focused(ui)], ["T1", [], "o-T1"]);
  await click(ui, "n-more-todos");
  assert.deepEqual([keys(ui, "n-todos").length, ui.$("n-more-todos").textContent, focused(ui)], [8, "Show fewer todos", "o-T6"]);
  await click(ui, "n-more-todos");
  // The row with the focus is not cut away under the user.
  assert.ok(keys(ui, "n-todos").length <= 6);
});

test("needs you: a serious finding that was fixed stays until the user leaves, and leaves the number at once", async () => {
  const o = needsServer({ findings: [pFinding(7), pFinding(8)] });
  const ui = await openNeeds(o);
  const row = control(ui, "o-F7");
  row.fire("click");
  const button = (label) => ui.$("n-findings").all().find((n) => n.attrs["aria-label"] === label);
  button("Mark fixed F7").fire("click");
  await ui.settle();
  assert.deepEqual(o.writes, [["PUT", "/api/findings/7", { rev: "f7", status: "fixed" }]]);
  await ui.auto();
  assert.deepEqual([keys(ui, "n-findings").sort(), ui.$("n-tab-n").textContent, ui.$("lc-findings").textContent], [["F7", "F8"], "1", "0"]);
  assert.match(ui.$("n-findings").textContent, /Moves to Other findings when you leave this page/);
  await click(ui, "tab-crew");
  await click(ui, "tab-project");
  assert.deepEqual([keys(ui, "n-findings"), keys(ui, "find-list"), ui.$("lc-findings").textContent], [["F8"], ["F7"], "1 fixed"]);
  // Open again: it needs the user at once.
  ui.$("find-list").all().find((n) => n.attrs["aria-label"] === "Reopen F7").fire("click");
  await ui.settle();
  assert.deepEqual([keys(ui, "n-findings"), keys(ui, "find-list")], [["F7", "F8"], []]);
});

test("needs you: the timer keeps typed text and the focus, also when the lists change", async () => {
  const o = needsServer({ rules: [pRule(1)], findings: [pFinding(7)], todos: [pTodo(9)] });
  const ui = await openNeeds(o);
  await press(ui, "ued-1");
  const text = control(ui, "ux-text");
  text.value = "half typed";
  assert.equal(ui.doc.activeElement, text);
  o.todos.push(pTodo(10));
  o.rules.push(pRule(2));
  await ui.auto();
  assert.equal(keys(ui, "n-todos").length, 2);
  assert.equal(ui.doc.activeElement, text);
  assert.equal(text.value, "half typed");
  assert.ok(ui.$("n-rules").contains(text));
  // The same for a reason of a finding.
  control(ui, "o-F7").fire("click");
  ui.$("n-findings").all().find((n) => n.attrs["aria-label"] === "Accept risk F7").fire("click");
  const reason = ui.find(ui.$("n-findings"), "textarea")[0];
  reason.value = "because";
  o.findings.push(pFinding(8, { severity: "critical" }));
  await ui.auto();
  assert.deepEqual(keys(ui, "n-findings"), ["F8", "F7"]);
  assert.equal(ui.doc.activeElement, reason);
  assert.equal(reason.value, "because");
});

test("search: Needs you and the lines keep what matches, lines open, and clearing brings back what was open", async () => {
  const o = needsServer({
    rules: [pRule(1, { text: "Paint the icons" }), pRule(2, { status: "active", text: "No icons here" }), pRule(3, { status: "active" })], memories: [pMemory(6)],
    findings: [pFinding(9, { severity: "low", title: "Icons are small" })], todos: [pTodo(11)],
    notes: [{ id: 20, scope: "repo", repo: "c:/x", kind: "fact", text: "Icons come from <b>one</b> file", hits: 0, created: day(1), keywords: [] }],
    ideas: [{ id: 30, round_id: 1, name: "Icon garden", level: "dream", scene: "x", breaks: "y", status: "discarded", opinions: [] }],
  });
  const ui = await openNeeds(o);
  await click(ui, "ln-memories");
  const search = async (q) => { ui.$("p-q").value = q; ui.$("p-q").fire("input"); await new Promise((r) => setTimeout(r, 320)); };
  const lines = () => ["files", "findings", "rules", "memories", "ideas", "notes", "done"].filter((n) => !ui.$("lw-" + n).hidden).map((n) => [n, ui.$("lc-" + n).textContent, !ui.$("lb-" + n).hidden]);
  await search("ícon");
  assert.deepEqual(lines(), [["findings", "1 found", true], ["rules", "1 found", true], ["ideas", "1 found", true], ["notes", "1 found", true]]);
  assert.deepEqual([keys(ui, "n-rules"), keys(ui, "r-list"), keys(ui, "n-todos")], [["R1"], ["R2"], []]);
  assert.equal(ui.queries().at(-1).q, "ícon", "the names of the files are asked for too");
  assert.equal(ui.$("idea-nomatch").hidden, false, "a filter hides it, and says so");
  assert.ok(ui.$("note-list").all().some((n) => n.textContent === "Icons come from <b>one</b> file"));
  assert.equal(ui.$("needs-n").textContent, "1 of 2", "the others are hidden, not gone");
  // A click closes one, for this text.
  await click(ui, "ln-rules");
  assert.equal(ui.$("lb-rules").hidden, true);
  await search("no such thing");
  assert.deepEqual([lines(), ui.$("q-none").hidden, ui.$("needs-state").hidden], [[], false, true]);
  assert.equal(ui.$("needs-n").textContent, "0 of 2");
  await search("");
  assert.equal(ui.$("needs-n").textContent, "2");
  assert.deepEqual(lines().filter((l) => l[2]).map((l) => l[0]), ["memories"]);
  assert.equal(ui.$("q-none").hidden, true);
  await search("no such thing");
  await click(ui, "q-chats");
  assert.deepEqual([ui.$("view-chats").hidden, ui.$("s-q").value], [false, "no such thing"]);
  assert.match(ui.calls.filter((c) => c.path.startsWith("/api/chats")).at(-1).path, /q=no\+such\+thing/);
});

test("project: a link to an item opens the place it is in; one that is gone says so", async () => {
  const o = needsServer({ rules: [pRule(2, { status: "off" })], todos: [1, 2, 3, 4, 5, 6, 7].map((id) => pTodo(id, { priority: 9 - id })),
    notes: [20, 21].map((id) => ({ id, scope: "repo", repo: "c:/x", kind: "fact", text: "Note " + id, hits: 0, created: day(1), keywords: [] })) });
  const items = [["rule", 2], ["todo", 7], ["todo", 99], ["note", 20], ["note", 98]].map(([kind, id]) => ({ kind, id, trigger: "x", text: kind + id }));
  const inner = o.handle;
  o.handle = (p, opts) => (p.startsWith("/api/context") ? { off: null, blocks: [{ id: "rules", title: "Rules", items, text: "x", chars: 1 }], excluded: [{ kind: "note", id: 21, reason: "over the note limit" }], differs: [], config: { changed: [], files: [], warnings: [] }, text: "x", chars: 1, tokens_estimate: 1 } : inner(p, opts));
  const ui = await openNeeds(o);
  const jump = async (name) => {
    await click(ui, "tab-crew");
    if (ui.$("lb-context").hidden) await click(ui, "ln-context");
    const b = ui.$("cx-body").all().concat(...[...ui.byId.values()].map((n) => n.all())).find((n) => n.tagName === "button" && n.textContent === "Go to " + name);
    b.fire("click");
    await ui.settle();
  };
  await jump("R2");
  assert.deepEqual([ui.$("view-project").hidden, ui.$("lb-rules").hidden, focused(ui)], [false, false, "o-R2"]);
  await jump("T7");
  assert.equal(focused(ui), "o-T7", "shown although the list is cut at five");
  await jump("T99");
  assert.deepEqual([ui.$("p-toast-text").textContent, focused(ui)], ["T99 is not here any more.", "needs-h"]);
  // Notes are read on their own, after their line opens. One that was left out has a link too.
  for (const n of ["N20", "N21"]) {
    await jump(n);
    assert.deepEqual([ui.$("view-project").hidden, ui.$("lb-notes").hidden, focused(ui)], [false, false, "o-" + n]);
  }
  await jump("N98");
  assert.deepEqual([ui.$("p-toast-text").textContent, focused(ui)], ["N98 is not here any more.", "needs-h"]);
});

test("project: Notes are read-only, and Add a rule opens its line and keeps what was typed", async () => {
  const o = needsServer({ notes: [{ id: 20, scope: "global", repo: null, kind: "decision", text: "One file", hits: 4, last_used: day(2), created: day(9), keywords: [] }], rules: [pRule(2, { status: "active" })] });
  const ui = await openNeeds(o);
  assert.equal(ui.$("lc-notes").textContent, "1");
  await click(ui, "ln-notes");
  assert.match(ui.$("note-list").textContent, /One file.*All repos.*N20.*Decision.*used 4 times/);
  assert.equal(ui.find(ui.$("note-list"), "button").length, 0);
  await click(ui, "r-open");
  assert.deepEqual([ui.$("lb-rules").hidden, ui.$("r-add").hidden, focused(ui)], [false, false, "r-text"]);
  ui.$("r-text").value = "half a rule";
  await click(ui, "r-close");
  await click(ui, "r-open");
  assert.equal(ui.$("r-text").value, "half a rule");
});

test("needs you: a rule and a memory to approve look the same", async () => {
  const ui = await openNeeds(needsServer({ rules: [pRule(1)], pending: [pMemory(2, { triggers: [{ type: "always" }, { type: "topic", value: "icons" }] })] }));
  const row = (box) => ui.$(box).childNodes[0].childNodes[1];
  const shape = (item) => ({ item: item.className, text: item.childNodes[0].childNodes.slice(0, 3).map((n) => n.className), acts: item.childNodes[1].className });
  assert.deepEqual(shape(row("n-rules")), { item: "p-item p-wait", text: ["r-text", "sub", "p-why"], acts: "p-acts" });
  assert.deepEqual(shape(row("n-memories")), shape(row("n-rules")));
  const buttons = (box) => row(box).childNodes[1].childNodes.map((b) => [b.textContent, b.className]);
  assert.deepEqual(buttons("n-rules"), [["Approve", "primary p-sm"], ["Edit", "p-sm"], ["Discard", "p-sm"]]);
  assert.deepEqual(buttons("n-memories"), [["Approve", "primary p-sm"], ["Discard", "p-sm"]]);
  assert.match(row("n-rules").childNodes[0].childNodes[1].textContent, /^R1 · Orchestrator \+ agents/);
});

test("needs you: Details opens a finding like its title does", async () => {
  const ui = await openNeeds(needsServer({ findings: [pFinding(7)] }));
  const more = control(ui, "d-F7"), row = control(ui, "o-F7"), body = () => ui.$("n-findings").childNodes[0].childNodes.at(-1).hidden;
  assert.deepEqual([more.textContent, more.attrs["aria-label"], more.attrs["aria-controls"], body()], ["Details", "Details of F7: Finding 7", row.attrs["aria-controls"], true]);
  more.fire("click");
  assert.deepEqual([body(), more.attrs["aria-expanded"], row.attrs["aria-expanded"]], [false, "true", "true"]);
  row.fire("click");
  assert.deepEqual([body(), more.attrs["aria-expanded"]], [true, "false"]);
});

test("project: a line does not say again what its heading or its group says", async () => {
  const o = needsServer({ rules: [pRule(1, { status: "active" }), pRule(2, { status: "active" })], memories: [pMemory(3), pMemory(4, { triggers: [{ type: "always" }, { type: "path", value: "*.css" }] }), pMemory(5, { triggers: [{ type: "topic", value: "map" }, { type: "topic", value: "clock" }] })],
    pending: [pMemory(6, { triggers: [{ type: "session" }, { type: "role", value: "crew-ui" }] })] });
  const ui = await openNeeds(o);
  assert.doesNotMatch(ui.$("r-list").textContent, /Active \(/);
  const loads = (key, box = "p-rules") => /Loads .*?(?=Approve|Remove|$)/.exec(ui.$(box).all().find((n) => n.attrs["data-item"] === key).textContent)?.[0];
  assert.equal(loads("M3"), undefined);
  assert.equal(loads("M4"), "Loads when a session opens and when a subagent starts; or when your message names a file that matches: *.css");
  assert.equal(loads("M5"), "Loads when your message mentions: map, clock");
  assert.equal(ui.$("p-rules").textContent.match(/topic/gi).length, 1);
  // One that waits is under no heading.
  assert.equal(loads("M6", "n-memories"), "Loads when a session opens; subagents never get it; or when crew-ui starts");
  o.rules[1].status = "off";
  await ui.auto();
  assert.match(ui.$("r-list").textContent, /Active \(1\).*Off \(1\)/);
});

// ---- A change of repo, and what the timer may do to a decision. ----

// Answers that name the repo they are for. o.fail: a path and project that get an error instead.
function perRepo(data) {
  const o = needsServer(data), base = o.handle;
  o.handle = (p, opts) => {
    const url = new URL(p, "http://x"), repo = url.searchParams.get("project") ?? "";
    if (o.fail?.(url.pathname, repo)) return o.status ?? 500;
    if (url.pathname === "/api/ideas") return { repos: [], rounds: [{ id: 1, repo, topic: "Round", created: day(1) }], ideas: [{ id: repo === "c:/x" ? 1 : 2, round_id: 1, name: "zebra idea of " + repo, level: "dream", scene: "s", breaks: "b", status: "new", opinions: [] }] };
    if (url.pathname === "/api/notes") return { notes: [{ id: 1, scope: "repo", repo, kind: "fact", text: "zebra note of " + repo, hits: 0, created: day(1), keywords: [] }] };
    return base(p, opts);
  };
  return o;
}

test("repo change: a new rule goes to the repo that the form names, and to none before the project is loaded", async () => {
  const o = perRepo({});
  o.fail = (path, repo) => path === "/api/project" && repo === "c:/y";
  const ui = await openNeeds(o);
  await click(ui, "r-open");
  ui.$("r-text").value = "Never push to main";
  const names = () => ui.$("r-scope").childNodes[0].textContent;
  assert.equal(names(), "This repo: x");
  await pickRepo(ui, "c:/y");
  assert.equal(names(), "This repo: y");
  ui.$("r-form").fire("submit");
  await ui.settle();
  assert.deepEqual(o.writes, []);
  assert.match(ui.$("r-form-err").textContent, /nothing was added/);
  assert.equal(ui.$("r-text").value, "Never push to main");
  o.fail = null;
  await click(ui, "refresh");
  ui.$("r-form").fire("submit");
  await ui.settle();
  assert.equal(o.writes[0][2].repo, "c:/y");
});

test("repo change: a closed line drops what it read, so that a search finds only the new repo", async () => {
  const ui = await openNeeds(perRepo({}));
  for (const name of ["ideas", "notes"]) { await click(ui, "ln-" + name); await click(ui, "ln-" + name); }
  assert.match(ui.$("idea-list").textContent + ui.$("note-list").textContent, /idea of c:\/x.*note of c:\/x/);
  await pickRepo(ui, "c:/y");
  assert.equal(ui.$("idea-list").textContent + ui.$("note-list").textContent, "");
  ui.$("p-q").value = "zebra";
  ui.$("p-q").fire("input");
  await ui.settle();
  assert.match(ui.$("idea-list").textContent + ui.$("note-list").textContent, /idea of c:\/y.*note of c:\/y/);
  assert.deepEqual([ui.$("lc-ideas").textContent, ui.$("lc-notes").textContent], ["1 found", "1 found"]);
});

test("repo change: every section that is not the same for all repos drops what it read", () => {
  const sections = [...PAGE_JS.matchAll(/section\(\{ name: "(\w+)".*/g)];
  assert.ok(sections.length > 10);
  // These have no data of their own: it comes with Needs you.
  const without = sections.filter((m) => !/everyRepo: true|drop: /.test(m[0])).map((m) => m[1]).sort();
  assert.deepEqual(without, ["done", "findings", "memories", "rules"]);
  assert.equal([...PAGE_JS.matchAll(/page\.repo = /g)].length, 1, "one place changes it");
});

test("repo change: the old rows go at once, also when the server does not answer", async () => {
  const o = perRepo({ rules: [pRule(1), ...Array.from({ length: 15 }, (_, i) => pRule(50 + i, { status: "active" }))], pending: [pMemory(2)], findings: [pFinding(3)], todos: [1, 2, 3, 4, 5, 6, 7, 8].map((id) => pTodo(id)) });
  const ui = await openNeeds(o);
  assert.deepEqual([ui.$("n-more-todos").hidden, ui.$("needs-full").hidden], [false, false]);
  const left = () => ["n-rules", "n-memories", "n-findings", "n-todos", "r-list", "p-rules"].flatMap((box) => keys(ui, box));
  const none = [[], true, true, true, ""];
  const seen = () => [left(), ui.$("n-more-todos").hidden, ui.$("needs-full").hidden, ui.$("n-tab").hidden, ui.$("needs-n").textContent];
  o.fail = (path, repo) => path === "/api/project" && repo === "c:/y";
  o.findings = [];
  ui.$("repo").value = "c:/y";
  ui.$("repo").fire("change");
  assert.deepEqual(seen(), none, "before any answer");
  await ui.settle();
  assert.deepEqual(seen(), none);
  await pickRepo(ui, "c:/x");
  assert.ok(left().includes("R1"));
  // The whole server is out: nothing else is asked then.
  o.fail = (path) => path === "/api/projects";
  o.status = 503;
  await click(ui, "refresh");
  await pickRepo(ui, "c:/y");
  assert.deepEqual(seen(), none);
});

test("repo change: an answer for the old repo that comes late is not shown", async () => {
  const o = perRepo({ rules: [pRule(1)] });
  const ui = await openNeeds(o);
  assert.deepEqual(keys(ui, "n-rules"), ["R1"]);
  // The timer asks for x. Before that is answered the server stops, and the user goes to y.
  const base = o.handle;
  let release;
  o.handle = (p, opts) => (p.startsWith("/api/project?") ? new Promise((ok) => { release = () => ok(base(p, opts)); }) : base(p, opts));
  await ui.auto();
  o.fail = (path) => path === "/api/projects";
  o.status = 503;
  await click(ui, "refresh");
  await pickRepo(ui, "c:/y");
  release();
  await ui.settle();
  assert.deepEqual(keys(ui, "n-rules"), []);
});

test("page: the number on the Project tab is right in every place", async () => {
  const o = needsServer({ rules: [pRule(1)], findings: [pFinding(2)] });
  const ui = await openNeeds(o);
  const number = () => (ui.$("n-tab").hidden ? "" : ui.$("n-tab-n").textContent);
  await click(ui, "tab-chats");
  assert.equal(number(), "2");
  o.pending.push(pMemory(3));
  await ui.auto();
  assert.equal(number(), "3");
  await pickRepo(ui, "c:/y");
  assert.equal(number(), "3");
  await click(ui, "tab-crew");
  o.rules = [];
  await ui.auto();
  assert.equal(number(), "2");
});

test("search: the timer does not list the files again while the search hides them", async () => {
  const ui = await openPage({ ...needsServer({}), items: [] }, { files: false });
  const asked = () => ui.queries().length;
  ui.$("p-q").value = "nothinglikethis";
  ui.$("p-q").fire("input");
  await new Promise((r) => setTimeout(r, 330));
  assert.equal(ui.$("lw-files").hidden, true);
  const before = asked();
  assert.ok(before > 0);
  await ui.auto();
  assert.equal(asked(), before);
  await click(ui, "refresh");
  assert.ok(asked() > before, "Refresh does");
});

test("needs you: after the timer changed the rows to approve, a press does not decide one that was not read", async () => {
  const o = needsServer({ rules: [pRule(1), pRule(2)], pending: [pMemory(3)] });
  const ui = await openNeeds(o);
  // Another text under the focus.
  control(ui, "uap-1").focus();
  Object.assign(o.rules[0], { text: "Something else", rev: "r1b" });
  await ui.auto();
  assert.equal(focused(ui), "o-R1", "not on Approve");
  await press(ui, "uap-1");
  assert.deepEqual(o.writes, [], "a click at once does nothing either");
  await pause();
  // A row that comes or goes above moves this one.
  for (const change of [() => o.pending.push(pMemory(4, { importance: 5 })), () => { o.rules = o.rules.filter((r) => r.id !== 2); }]) {
    control(ui, "ap-3").focus();
    change();
    await ui.auto();
    assert.equal(focused(ui), "ap-3", "the same text keeps the focus");
    await press(ui, "ap-3");
    assert.deepEqual(o.writes, []);
    await pause();
  }
  // Gone: the focus goes to the list.
  control(ui, "ap-4").focus();
  o.pending = o.pending.filter((m) => m.id !== 4);
  await ui.auto();
  assert.equal(focused(ui), "needs-h");
  await pause();
  // Nothing about these rows changed: it works at once.
  control(ui, "ap-3").focus();
  o.todos.push(pTodo(9));
  await ui.auto();
  assert.equal(focused(ui), "ap-3");
  await press(ui, "ap-3");
  assert.deepEqual(o.writes, [["POST", "/api/memories/3/approve", { rev: "m3" }]]);
});

test("needs you: a message that comes or goes above the rows holds a press too", async () => {
  const o = perRepo({ rules: [pRule(1)] });
  const ui = await openNeeds(o);
  for (const fail of [(path) => path === "/api/project", null]) {
    o.fail = fail;
    await ui.auto();
    await press(ui, "uap-1");
    assert.deepEqual(o.writes, []);
    await pause();
  }
  await press(ui, "uap-1");
  assert.equal(o.writes.length, 1);
});

// ---- What the reviews of the three places found ----
test("retries: a step opens its chat also when that belongs to another repo than the one shown", async () => {
  const o = chatsServer({ chats: [chatRow("a"), chatRow("b", { project: "c:/y", cwd: "c:/y", runs: 2 })], runs: [chatRun("r2"), chatRun("r1")], entries: talk(2) });
  const ui = await openPage(o, { files: false });
  await pickRepo(ui, "c:/x");
  await click(ui, "tab-crew");
  await click(ui, "ln-retries");
  ui.find(ui.$("chains"), "button")[0].fire("click");
  await ui.settle();
  await ui.settle();
  assert.equal(ui.$("s-title").textContent, "Chat b");
  assert.equal(ui.$("le-chats").textContent, "");
  await ui.auto();
  assert.equal(ui.$("s-title").textContent, "Chat b", "it stays open, though the list of this repo does not have it");
  assert.equal(ui.$("repo").value, "c:/x");
});

test("chats: an open chat that loses its copy becomes one without a copy, and is not asked for again", async () => {
  for (const at of ["sx-p-talk", "sx-p-work", "sx-p-got"]) {
    const o = chatsServer({ chats: [chatRow("a", { runs: 1 })], runs: [chatRun("r1")], entries: talk(4) });
    const ui = await openChats(o);
    await openChat(ui, "a");
    await click(ui, at);
    const base = o.handle;
    o.handle = (p) => (p.startsWith("/api/backup") ? 404 : base(p));
    o.chats[0] = crewOnly("a", { runs: 1 });
    const asked = backups(ui);
    await ui.auto();
    await ui.auto();
    assert.equal(backups(ui), asked, at);
    assert.equal(pane(ui), "work", at);
    assert.equal(ui.$("sx-work-note").hidden, false, at);
    assert.equal(ui.$("sx-p-talk").getAttribute("aria-disabled"), "true", at);
    assert.equal(ui.$("le-chats").textContent, "", at);
  }
});

test("chats: the header of a running chat without a copy follows the list", async () => {
  const o = chatsServer({ chats: [crewOnly("b", { first_ts: ago(30), last: ago(29) })], runs: [chatRun("r1")] });
  const ui = await openChats(o);
  await openChat(ui, "b");
  const facts = ui.$("sx-facts").textContent;
  assert.match(ui.$("sx-work-note").textContent, /has no saved copy\./);
  o.chats[0] = crewOnly("b", { first_ts: ago(30), last: ago(1), runs: 3, first_task: "Another task of b" });
  await ui.auto();
  assert.notEqual(ui.$("sx-facts").textContent, facts);
  assert.equal(ui.$("s-title").textContent, "Another task of b");
  assert.match(ui.$("sx-work-note").textContent, /no saved copy yet/);
});

test("needs you: the message about the limit of rules holds a press when it comes or goes", async () => {
  const o = needsServer({ rules: [pRule(1), ...Array.from({ length: 15 }, (_, i) => pRule(20 + i, { status: "active" }))] });
  const ui = await openNeeds(o);
  await pause();
  assert.equal(ui.$("needs-full").hidden, false);
  o.rules[1].status = "off";
  await ui.auto();
  assert.equal(ui.$("needs-full").hidden, true);
  await press(ui, "uap-1");
  assert.deepEqual(o.writes, [], "the rows moved up just now");
  await pause();
  await press(ui, "uap-1");
  assert.equal(o.writes.length, 1);
});

test("project: with Rules open the agents are asked for once per tick", async () => {
  const ui = await openNeeds(needsServer({ rules: [pRule(1, { status: "active" })] }));
  await click(ui, "ln-rules");
  const from = ui.calls.length;
  await ui.auto();
  assert.equal(tick(ui, from).filter((p) => p === "/api/agents").length, 1);
});

test("crew: What a new chat gets offers no command that the file it writes to refuses", async () => {
  const change = (key, value, from = null) => ({ key, value, default: null, from });
  const changed = [change("routes.crew-ui.tier", "deep", "user"), change("models.fast", "haiku", "repo"), change("backup.keep_days", 14), change("backup.max_mb", 500), change("backup.enabled", true),
    change("budget.daily_usd", 20), change("budget.warn_at", 0.9), change("notes.compact_step_tokens", 60000)];
  for (const list of [changed, []]) {
    const config = { changed: list, files: ["C:/u/.agents-crew/config.json"], warnings: [] };
    const ui = await openCrew(crewData({ context: { off: null, blocks: [], excluded: [], differs: [], config, text: "", chars: 0, tokens_estimate: 0 } }), "context");
    const offered = ui.find(ui.$("cx-config"), "code").map((n) => n.textContent).filter((t) => t.startsWith("crew config"));
    assert.equal(offered.length, list.length || 1);
    for (const command of offered) {
      const [, key, value, repo] = /^crew config set (\S+) (\S+)( --repo)?$/.exec(command) ?? assert.fail(command);
      const data = key.split(".").reduceRight((v, k) => ({ [k]: v }), /^[\d.]+$|^true$/.test(value) ? JSON.parse(value) : value);
      assert.deepEqual(validateConfigData(data, repo ? "repo" : "user").warnings, [], command);
      // A repo can only lower the budget of the user.
      if (key.startsWith("budget.")) assert.equal(repo, undefined, command);
    }
    assert.ok(offered.some((c) => c.endsWith(" --repo")));
    assert.doesNotMatch(ui.$("cx-config").textContent, /backups for/);
  }
});

test("project: what was saved in a linked worktree says that it works only there; another folder only says its name", async () => {
  const tree = { repo: "C:\\y\\sub" }, alias = { repo: "c:/y-alias" };
  const o = needsServer({ rules: [pRule(1, tree)], pending: [pMemory(2, tree), pMemory(3)], memories: [pMemory(4, tree)], todos: [pTodo(5, tree), pTodo(6, { scope: "global", ...tree }), pTodo(7, { repo: "C:\\y" }), pTodo(10, alias)],
    projects: [PROJECTS[0], { key: "c:/y", members: ["C:\\y", "c:/y-alias", "c:/y/sub"], worktrees: ["c:/y/sub"], last: null }], findings: [pFinding(8, tree)], notes: [{ id: 9, kind: "fact", text: "Note 9", hits: 0, keywords: [], scope: "repo", created: day(1), ...tree }] });
  for (const repo of ["", "c:/y"]) {
    const ui = await openNeeds(o);
    await pickRepo(ui, repo);
    for (const n of ["memories", "notes"]) await click(ui, "ln-" + n);
    const said = (id) => ["n-rules", "n-memories", "n-findings", "n-todos", "p-rules", "note-list"].flatMap((box) => ui.$(box).all()).find((n) => n.attrs["data-item"] === id).textContent;
    for (const id of ["M2", "M4"]) assert.match(said(id), /worktree sub, loads only there/, id + repo);
    for (const id of ["T5", "N9"]) assert.match(said(id), /worktree sub, shown only there/, id + repo);
    assert.match(said("T10"), /stored for folder y-alias/);
    assert.doesNotMatch(said("T10"), /worktree|only there/);
    // Rules and findings are shared by the worktrees; the others are of no worktree.
    for (const id of ["R1", "F8", "M3", "T6", "T7"]) assert.doesNotMatch(said(id), /worktree|stored for/, id + repo);
  }
});

test("project: a note that expired says that it is not loaded, one that will expire says when", async () => {
  const note = (id, expires) => ({ id, kind: "fact", text: "Note " + id, hits: 0, keywords: [], scope: "repo", repo: "c:/x", created: day(90), expires });
  const ui = await openNeeds(needsServer({ notes: [note(1, day(3)), note(2, day(-3)), note(3, null)] }));
  await click(ui, "ln-notes");
  const [gone, soon, never] = ui.$("note-list").childNodes.map((n) => n.textContent);
  assert.match(gone, /expired, not loaded any more/);
  assert.doesNotMatch(gone, /expires/);
  assert.match(soon, /expires \S/);
  assert.doesNotMatch(soon + never, /expired/);
});

test("crew: agents without runs wait behind one button, while others have some", async () => {
  const all = [agent("crew-a"), agent("crew-b"), agent("crew-c"), agent("crew-d"), agent("crew-mine", { source: "user" }), agent("crew-off", { disabled: true })];
  const shown = (ui) => ui.$("a-body").childNodes.filter((tr) => !tr.hidden).map((tr) => tr.attrs["data-agent"]).filter(Boolean).sort();
  const o = crewData({ agents: all, roles: [role("crew-a"), role("crew-b")] });
  const ui = await openCrew(o, "agents");
  assert.deepEqual(shown(ui), ["crew-a", "crew-b", "crew-mine", "crew-off"]);
  assert.equal(ui.$("a-more").textContent, "Show 2 more without runs");
  ui.$("a-more").focus();
  await click(ui, "a-more");
  assert.equal(shown(ui).length, 6);
  assert.equal(ui.doc.activeElement, agentButton(ui, "crew-c", "edit"));
  await ui.auto();
  assert.equal(shown(ui).length, 6, "a tick leaves them open");
  ui.$("a-more").focus();
  await click(ui, "a-more");
  assert.equal(shown(ui).length, 4);
  // One that was changed stays on screen, with the focus.
  await click(ui, "a-more");
  agentButton(ui, "crew-c", "toggle").fire("click");
  await ui.settle();
  ui.$("a-more").focus();
  await click(ui, "a-more");
  assert.deepEqual(shown(ui), ["crew-a", "crew-b", "crew-c", "crew-mine", "crew-off"]);
  o.roles = [];
  await ui.auto();
  assert.equal(shown(ui).length, 6, "nobody has runs: all are listed");
  assert.equal(ui.$("a-more").hidden, true);
});

test("crew: agents whose runs could not be read are all listed", async () => {
  const o = crewData({ roles: [role("crew-a")] });
  const ui = await openCrew(o, "agents");
  assert.equal(ui.$("a-body").childNodes.filter((tr) => tr.hidden).length, 2);
  o.fail = "/api/roles";
  ui.$("a-more").focus();
  await pickRepo(ui, "c:/x");
  await pickRepo(ui, "c:/y");
  assert.equal(ui.$("a-body").childNodes.filter((tr) => tr.hidden).length, 0);
  assert.equal(ui.$("a-more").hidden, true);
  assert.equal(ui.doc.activeElement, ui.$("ln-agents"));
});

test("page: a repo with only notes, or only findings, is not asked for what the server refuses", async () => {
  for (const what of ["notes", "findings"]) {
    const said = "Only " + what + " are stored for this repo.";
    const o = needsServer({ projects: what === "notes" ? [PROJECTS[0], { key: "c:/n", members: ["c:/n"], notesOnly: true, last: null }] : PROJECTS });
    const base = o.handle;
    o.handle = (p, opts) => (what === "findings" && p.startsWith("/api/findings") ? { repos: ["c:/n"], findings: [], elsewhere: { findings: 0 } } : base(p, opts));
    const ui = await openPage(o, { files: false, stored: { "crew-repo": "c:/n" } });
    assert.equal(ui.$("repo").value, "c:/n");
    assert.equal(ui.$("lc-files").textContent, "only " + what);
    await click(ui, "ln-files");
    await ui.auto();
    assert.equal(ui.$("as-choose").textContent, said);
    assert.equal(ui.$("as-main").hidden, true);
    await click(ui, "r-open");
    assert.deepEqual(ui.$("r-scope").childNodes.map((n) => n.attrs.value), ["global"]);
    assert.equal(ui.$("r-scope").value, "global");
    assert.match(ui.$("r-scope-hint").textContent, /^Only /);
    await click(ui, "tab-crew");
    assert.equal(ui.$("lc-context").textContent, "only " + what);
    await click(ui, "ln-context");
    await ui.auto();
    assert.equal(ui.$("cx-state").textContent, said);
    assert.equal(ui.$("cx-ask").hidden, true);
    assert.deepEqual(ui.calls.map((c) => c.path).filter((p) => /^\/api\/(assets|context)/.test(p)), []);
    // Its first chat makes it a repo like the others.
    o.projects = [PROJECTS[0], { key: "c:/n", members: ["c:/n"], last: ago(1) }];
    await ui.auto();
    assert.equal(ui.$("cx-ask").hidden, false);
    await click(ui, "tab-project");
    assert.equal(ui.$("as-main").hidden, false);
    assert.equal(ui.$("r-scope").childNodes.length, 2);
  }
});

test("files: a folder that only has notes does not stand for its repo", async () => {
  const ui = await openPage({ projects: [{ key: "c:/y", members: ["c:/y", "c:/y-tree"], noted: ["c:/y"], last: ago(1) }] }, {});
  assert.ok(ui.queries().length);
  for (const query of ui.queries()) assert.equal(query.repo, "c:/y-tree");
});

test("chats: losing the copy leaves the scroll and an open chat list alone", async () => {
  const o = chatsServer({ chats: [chatRow("a", { runs: 1 })], runs: [chatRun("r1")], entries: talk(4) });
  const ui = await openChats(o);
  await openChat(ui, "a");
  const set = new Set(["sx-open"]);
  Object.defineProperty(ui.$("sx"), "classList", { value: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c), toggle: (c, on) => (on ? set.add(c) : set.delete(c)) } });
  ui.window.scrollY = 400;
  o.chats[0] = crewOnly("a", { runs: 1 });
  await ui.auto();
  assert.equal(pane(ui), "work");
  assert.deepEqual([ui.window.scrollY, set.has("sx-open")], [400, true]);
  await openChat(ui, "a");
});

test("chats: Crew work and Received keep the list next to them", async () => {
  const ui = await openChats(chatsServer({ chats: [chatRow("a", { runs: 1 })], runs: [chatRun("r1")], entries: talk(4) }));
  await openChat(ui, "a");
  const view = [];
  for (const id of ["sx-p-log", "sx-p-work", "sx-p-got", "sx-p-log"]) { await click(ui, id); view.push(ui.$("sx").getAttribute("data-view")); }
  assert.deepEqual(view, ["log", "talk", "talk", "log"]);
});

test("findings: an opened one says the repo and the later times only when they add something", async () => {
  const at = { created: day(5), updated: day(5), last_seen: day(5) };
  const ui = await openNeeds(needsServer({ findings: [pFinding(1, at), pFinding(2, { ...at, last_seen: day(1) })] }));
  const labels = (id) => ui.find(ui.doc.getElementById("find-body-" + id), "dt").map((n) => n.textContent).filter((t) => /Repo|Created|Updated|Last/.test(t));
  await pickRepo(ui, "");
  assert.deepEqual(labels(1), ["Repo", "Created"]);
  assert.deepEqual(labels(2), ["Repo", "Created", "Last seen"]);
  await pickRepo(ui, "c:/x");
  assert.deepEqual(labels(2), ["Created", "Last seen"]);
});

test("sections: an error has Try again, which reads that section and keeps the focus", async () => {
  const o = crewData({ models: [{ model: "opus", runs: 1, tokens: 5, avg_ms: 1000, cost_usd: 1 }], fail: "/api/models" });
  const ui = await openCrew(o, "models");
  const again = () => ui.button(ui.$("le-models"), "Try again");
  again().focus();
  again().fire("click");
  await ui.settle();
  assert.ok(again(), "it failed again, and says so again");
  assert.equal(ui.doc.activeElement, ui.$("ln-models"));
  o.fail = "";
  const from = ui.calls.length;
  again().fire("click");
  await ui.settle();
  assert.equal(ui.$("le-models").textContent, "");
  assert.deepEqual(tick(ui, from).map((p) => p.split("?")[0]), ["/api/models"]);
  // One that is always open has no line.
  o.fail = "/api/summary";
  await ui.auto();
  ui.button(ui.$("le-runs"), "Try again").fire("click");
  assert.equal(ui.doc.activeElement, ui.$("tab-crew"));
});

test("page: the time of the last update is said only after Refresh", async () => {
  assert.doesNotMatch(/<span[^>]*id="updated"[^>]*>/.exec(PAGE_HTML)[0], /aria-live|role=/);
  const ui = await openNeeds(needsServer());
  await ui.auto();
  assert.equal(ui.$("updated-said").textContent, "");
  await click(ui, "refresh");
  assert.match(ui.$("updated-said").textContent, /^Updated /);
  ui.$("updated-said").textContent = "";
  await ui.auto();
  assert.equal(ui.$("updated-said").textContent, "");
});

test("crew: What a new chat gets has one line for the texts that are no items", async () => {
  const blocks = [{ id: "lead", title: "Crew rules", source: "routing.md", text: "x".repeat(4000) }, { id: "mem", title: "Memories", source: "crew.db memories", text: "y".repeat(400), items: [{ kind: "memory", id: 3, text: "Do it", trigger: "session" }] },
    { id: "tools", title: "Toolkit", source: "dashboard server", text: "z".repeat(2000) }];
  const context = { off: null, blocks, excluded: [], differs: [], config: { changed: [], files: [], warnings: [] }, text: "raw", chars: 6400, tokens_estimate: 1600 };
  const ui = await openCrew(crewData({ context }), "context");
  const rows = ui.$("cx-blocks").childNodes;
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /^Memories/);
  const fold = ui.find(rows[1], "details")[0];
  assert.equal(ui.find(fold, "summary")[0].textContent, "From Agents Crew: 2 blocks, about 1.5k tokens");
  assert.equal(fold.open, false);
  assert.match(fold.textContent, /Crew rules.*Toolkit/);
  assert.match(ui.$("lc-context").textContent, /tokens/);
  assert.doesNotMatch(ui.$("cx-sum").textContent, /tokens/, "the line says it");
});
