// Dashboard assets API: list, text, tickets, ranges, open folder and the target of a one-time link.
// Real git and temporary folders only; no program is started for "open folder".
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import http from "node:http";
import { appendFileSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { repoUrl, rmTemp, sleep, sqliteAvailable, tempDir } from "./helpers.mjs";

const HAS_SQLITE = await sqliteAvailable();
const skip = HAS_SQLITE ? false : "node:sqlite unavailable (needs Node 22.13+)";

// The long name: the temp folder of Windows can come as an 8.3 one.
const base = realpathSync.native(tempDir("crew-dash-assets-"));
// Set before any import so nothing touches the real log. No user or system git config either.
Object.assign(process.env, { HOME: base, USERPROFILE: base, AGENTS_CREW_LOG_DIR: join(base, "log"), CLAUDE_CONFIG_DIR: join(base, "claude"), GIT_CONFIG_GLOBAL: join(base, "nogit"), GIT_CONFIG_NOSYSTEM: "1" });
delete process.env.GIT_CONFIG_COUNT;

// Counts the file handles that are open. Before the import, so that the server gets this function.
let openHandles = 0;
const realOpen = fsPromises.open;
fsPromises.open = async (...args) => {
  const handle = await realOpen(...args);
  openHandles++;
  handle.on("close", () => openHandles--);
  return handle;
};
syncBuiltinESMExports();
after(() => {
  fsPromises.open = realOpen;
  syncBuiltinESMExports();
  rmTemp(base);
});

const until = async (what, check, tries = 300) => {
  for (let i = 0; i < tries; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail(`timeout: ${what}`);
};

// Raw request: lets the test set Host, Origin and Sec-Fetch-*, which fetch() forbids.
function raw(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const bytes = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(bytes.toString("utf8"));
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, bytes, text: bytes.toString("utf8"), json });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

// A request whose answer is not read: { status, req, res }.
function stalled(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      res.on("error", () => {});
      resolve({ status: res.statusCode, req, res });
    });
    req.on("error", reject);
  });
}

function link(target, at, type) {
  try {
    symlinkSync(target, at, type);
    return null;
  } catch (error) {
    return `no link here: ${error.code}`;
  }
}

describe("dashboard assets API", { skip }, async () => {
  if (skip) return;
  const { createDashboardServer } = await import(repoUrl("scripts/dashboard/server.mjs"));
  const { openDb } = await import(repoUrl("scripts/lib/crew-db.mjs"));
  const { addTodo } = await import(repoUrl("scripts/lib/todos.mjs"));
  const { canonRepo } = await import(repoUrl("scripts/lib/notes.mjs"));
  const db = await openDb();
  const servers = [];
  after(() => {
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
    db.close();
  });

  let count = 0;
  const put = (root, path, data = "x") => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  };
  // A git repo with these files that the dashboard knows, because it has a todo.
  function repo(files = {}, { init = true, name = `r${++count}` } = {}) {
    const root = join(base, name);
    mkdirSync(root, { recursive: true });
    if (init) execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" });
    for (const [path, data] of Object.entries(files)) put(root, path, data);
    addTodo(db, { text: `todo of ${name}`, scope: "repo", repo: root });
    return root;
  }

  async function start(assetOptions, opts = {}) {
    const server = createDashboardServer({ db, assetOptions, ...opts });
    servers.push(server);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    const key = { "X-Crew-Token": server.token };
    const get = (path, query = {}, headers = key) => raw(port, `${path}?${new URLSearchParams(query)}`, { headers });
    const post = (path, body, headers = key) => raw(port, path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });
    const file = (src, headers = {}, method = "GET") => raw(port, src, { headers, method });
    const list = async (root, query = {}) => {
      const r = await get("/api/assets", { repo: root, ...query });
      assert.equal(r.status, 200, r.text);
      return r.json;
    };
    const src = async (root, path) => (await list(root)).items.find((i) => i.path === path).src;
    return { server, port, key, get, post, file, list, src };
  }
  const refusedAs = (r, status, code, what) => {
    assert.deepEqual([r.status, r.json?.code], [status, code], `${what}: ${r.text.slice(0, 300)}`);
    assert.equal(typeof r.json.error, "string");
    noSecrets(r.text);
  };
  const noSecrets = (text) => {
    const plain = text.replace(/\\\\/g, "/").replace(/\\/g, "/").toLowerCase();
    assert.ok(!plain.includes(base.replace(/\\/g, "/").toLowerCase()), `absolute path in ${text.slice(0, 300)}`);
    for (const s of servers) assert.ok(!text.includes(s.token), "key in an answer");
  };

  const PNG = Buffer.from("89504e470d0a1a0a00000001", "hex");
  const main = repo({
    "a.png": PNG, "img/b.jpg": "0123456789", "img/deep/c.gif": "gif", "v.mp4": "0123456789", "s.mp3": "sound", "empty.wav": "",
    "logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>", "doc.md": "# Título\n", "secret.png": "x", ".env.txt": "KEY=1", "page.html": "x",
  });

  test("the key is needed, and Host, Origin and site are checked, on every route", async () => {
    const { port, server, post, src } = await start();
    const query = `repo=${encodeURIComponent(main)}&path=doc.md`;
    const routes = [["GET", `/api/assets?${query}`], ["GET", `/api/assets/text?${query}`], ["POST", "/api/assets/folder"], ["GET", "/api/assets/nope"]];
    const good = { "X-Crew-Token": server.token };
    const bad = [{}, { "X-Crew-Token": "x".repeat(server.token.length) }, { "X-Crew-Token": "" }];
    const foreign = [{ Host: "evil.example" }, { Origin: "http://evil.example" }, { Origin: "null" }, { Origin: `http://127.0.0.1:${port + 1}` }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }];
    for (const [method, path] of routes) {
      for (const headers of [...bad, ...foreign.map((h) => ({ ...good, ...h }))]) {
        const r = await raw(port, path, { method, headers });
        assert.equal(r.status, 403, `${path} ${JSON.stringify(headers)}`);
        assert.equal(r.json.items, undefined);
        noSecrets(r.text);
      }
    }
    // A ticket needs no key, but the other checks stay.
    const at = await src(main, "a.png");
    assert.equal((await raw(port, at)).status, 200);
    for (const headers of foreign) assert.equal((await raw(port, at, { headers })).status, 403, JSON.stringify(headers));
    assert.equal((await post("/api/assets/nope", {})).status, 404);
  });

  test("lists with a src on images, video and audio only", async () => {
    const { list } = await start();
    const d = await list(main);
    assert.deepEqual(Object.keys(d).sort(), ["folders", "hidden", "items", "total", "truncated"]);
    assert.deepEqual(d.items.map((i) => i.path).sort(), ["a.png", "doc.md", "empty.wav", "img/b.jpg", "img/deep/c.gif", "logo.svg", "s.mp3", "v.mp4"]);
    assert.deepEqual([d.total, d.hidden, d.truncated], [8, 2, false]);
    for (const i of d.items) {
      if (i.type === "text") assert.equal("src" in i, false);
      else assert.match(i.src, /^\/api\/assets\/file\/[A-Za-z0-9_-]{43}$/);
    }
    noSecrets(JSON.stringify(d));
    assert.deepEqual((await list(main, { type: "image", folder: "img", q: "C.GIF", sort: "size", offset: "0", limit: "1" })).items.map((i) => i.path), ["img/deep/c.gif"]);
    assert.deepEqual((await list(main, { type: "", folder: "", q: "", sort: "" })).total, 8);
    const page = await list(main, { offset: "6", limit: "200" });
    assert.deepEqual([page.items.length, page.total], [2, 8]);
  });

  test("bad parameters, unknown repos and folders without git", async () => {
    const { get } = await start();
    const bad = [{ type: "html" }, { type: "toString" }, { sort: "name" }, { offset: "-1" }, { offset: "1.5" }, { offset: "1e3" }, { offset: "9999999999" }, { limit: "0" }, { limit: "201" }, { limit: "x" }, { q: "x".repeat(201) }, { q: "a\0" }, { folder: "x".repeat(4097) }, { folder: "a\nb" }];
    for (const query of bad) refusedAs(await get("/api/assets", { repo: main, ...query }), 400, "BAD_INPUT", JSON.stringify(query).slice(0, 80));
    const unlisted = join(base, "unlisted");
    mkdirSync(unlisted);
    for (const at of ["", unlisted, "r1", "..", join(main, "img"), "\\\\host.invalid\\share", "//host.invalid/share", "x".repeat(1001)]) {
      for (const path of ["/api/assets", "/api/assets/text"]) refusedAs(await get(path, { repo: at, path: "doc.md" }), 404, "UNKNOWN_REPO", at.slice(0, 50));
    }
    refusedAs(await get("/api/assets", { repo: repo({}, { init: false }) }), 409, "NO_GIT", "no git");
    const unsafe = repo({ "a.png": "x" });
    execFileSync("git", ["config", "filter.x.clean", join(base, "evil")], { cwd: unsafe });
    refusedAs(await get("/api/assets", { repo: unsafe }), 409, "GIT_REFUSED", "unsafe settings");
    const none = await start(undefined, { db: null });
    refusedAs(await none.get("/api/assets", { repo: main }), 503, "STARTING", "no db yet");
  });

  test("wrong methods are 405", async () => {
    const { port, key } = await start();
    for (const [method, path, allow] of [["POST", "/api/assets", "GET"], ["HEAD", "/api/assets/text", "GET"], ["GET", "/api/assets/folder", "POST"], ["POST", "/api/assets/file/x", "GET, HEAD"], ["DELETE", "/api/assets/file/x", "GET, HEAD"]]) {
      const r = await raw(port, path, { method, headers: key });
      assert.deepEqual([r.status, r.headers.allow], [405, allow], `${method} ${path}`);
    }
  });

  test("text: text files only, valid UTF-8, cut at 1 MB", async () => {
    const root = repo({ "a.png": "x", "doc.md": "# Título\n", "bad.txt": Buffer.from([0x61, 0xff, 0x62]), "empty.txt": "", "full.txt": "a".repeat(1024 * 1024), "long.txt": `${"a".repeat(1024 * 1024 - 1)}é and more`, "token.txt": "x" });
    const { get } = await start();
    const read = (path) => get("/api/assets/text", { repo: root, path });
    assert.deepEqual((await read("doc.md")).json, { text: "# Título\n", cut: false });
    assert.deepEqual((await read("bad.txt")).json, { text: "a\ufffdb", cut: false });
    assert.deepEqual((await read("empty.txt")).json, { text: "", cut: false });
    assert.deepEqual((await read("full.txt")).json, { text: "a".repeat(1024 * 1024), cut: false });
    assert.deepEqual((await read("long.txt")).json, { text: "a".repeat(1024 * 1024 - 1), cut: true });
    refusedAs(await read("a.png"), 400, "NOT_ASSET", "an image");
    refusedAs(await read("token.txt"), 400, "HIDDEN", "hidden");
    refusedAs(await read("none.txt"), 404, "NOT_FOUND", "missing");
    for (const path of ["", "../r1/doc.md", "/etc/x.txt", "C:\\x.txt", "a\0.txt"]) refusedAs(await read(path), 400, "BAD_PATH", path);
    await until("handles closed", () => openHandles === 0);
  });

  test("a file comes with strict headers and without its name", async () => {
    const { file, src } = await start();
    const at = await src(main, "a.png");
    const r = await file(at, { "Sec-Fetch-Dest": "image", "Sec-Fetch-Site": "same-origin" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.bytes, PNG);
    const want = {
      "content-type": "image/png", "content-length": String(PNG.length), "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "cross-origin-resource-policy": "same-origin",
      "content-disposition": "inline", "cache-control": "no-store", "accept-ranges": "bytes",
    };
    for (const [name, value] of Object.entries(want)) assert.equal(r.headers[name], value, name);
    assert.ok(!JSON.stringify(r.headers).includes("a.png"));
    noSecrets(JSON.stringify(r.headers));
    const head = await file(at, { Range: "bytes=0-1" }, "HEAD");
    assert.deepEqual([head.status, head.headers["content-length"], head.bytes.length], [200, String(PNG.length), 0]);
    await until("handles closed", () => openHandles === 0);
  });

  test("tickets: the same file keeps its src, an unused one expires", async () => {
    const root = repo({ "a.png": "one", "b.png": "two" });
    let clock = 0;
    const { file, src } = await start({ now: () => clock });
    const a = await src(root, "a.png");
    const b = await src(root, "b.png");
    assert.notEqual(a, b);
    assert.equal(await src(root, "a.png"), a);
    clock = 9 * 60_000;
    assert.equal((await file(a)).text, "one"); // each use starts the 10 minutes again
    clock = 18 * 60_000;
    assert.equal((await file(a)).status, 200);
    refusedAs(await file(b), 404, "NOT_FOUND", "expired");
    clock = 28 * 60_000;
    refusedAs(await file(a), 404, "NOT_FOUND", "expired after its last use");
    const next = await src(root, "a.png");
    assert.notEqual(next, a);
    for (const bad of ["", "x", "x".repeat(43), "..%2ftext", "__proto__"]) assert.equal((await file(`/api/assets/file/${bad}`)).status, 404, bad);
  });

  test("a changed file gets a new src, and the page then shows the new one", async () => {
    const { createAssetRoutes } = await import(repoUrl("scripts/dashboard/assets-routes.mjs"));
    const routes = createAssetRoutes({});
    const target = { repo: main, path: "a.png", name: "a.png", size: 1, mtime: 1 };
    const { src } = routes.openOut(target);
    assert.equal(routes.openOut({ ...target }).src, src);
    assert.notEqual(routes.openOut({ ...target, mtime: 2 }).src, src);
    assert.notEqual(routes.openOut({ ...target, size: 2 }).src, src);
  });

  test("as many tickets as a list has files: the one unused for longest goes", async () => {
    const { createAssetRoutes } = await import(repoUrl("scripts/dashboard/assets-routes.mjs"));
    const { MAX_ASSETS } = await import(repoUrl("scripts/lib/assets.mjs"));
    const routes = createAssetRoutes({});
    const src = (n) => routes.openOut({ repo: main, path: `${n}.png`, name: "x", size: 1, mtime: 1 }).src;
    const first = src(0);
    const second = src(1);
    for (let n = 2; n < MAX_ASSETS; n++) src(n);
    assert.equal(src(0), first); // every file of a full list keeps its ticket; used again, so the second is the oldest
    src(MAX_ASSETS);
    assert.equal(src(0), first);
    assert.notEqual(src(1), second);
  });

  test("a ticket opens its file again: a link or nothing in its place is 404", async (t) => {
    const outside = join(base, "outside");
    put(outside, "p.png", "outside");
    const root = repo({ "img/p.png": "inside", "q.png": "x" });
    const { file, src } = await start();
    const [p, q] = [await src(root, "img/p.png"), await src(root, "q.png")];
    rmSync(join(root, "q.png"));
    refusedAs(await file(q), 404, "NOT_FOUND", "removed");
    assert.equal((await file(p)).text, "inside");
    renameSync(join(root, "img"), join(root, "old"));
    const problem = link(outside, join(root, "img"), "junction");
    if (problem) return t.skip(problem);
    refusedAs(await file(p), 404, "NOT_FOUND", "behind a link");
  });

  test("ranges", async () => {
    const { file, src } = await start();
    const v = await src(main, "v.mp4");
    const cases = [
      ["bytes=0-0", 206, "0", "bytes 0-0/10"], ["bytes=2-5", 206, "2345", "bytes 2-5/10"], ["bytes=7-", 206, "789", "bytes 7-9/10"],
      ["bytes=-3", 206, "789", "bytes 7-9/10"], ["bytes=-99", 206, "0123456789", "bytes 0-9/10"], ["bytes=8-99", 206, "89", "bytes 8-9/10"], ["bytes=0-", 206, "0123456789", "bytes 0-9/10"],
      ["bytes=10-", 416, null, "bytes */10"], ["bytes=99999999999999999999-", 416, null, "bytes */10"], ["bytes=-0", 416, null, "bytes */10"],
      // Not a single valid range: the whole file.
      ["bytes=0-1,3-4", 200, "0123456789"], ["bytes=5-2", 200, "0123456789"], ["bytes=-", 200, "0123456789"], ["bytes=a-b", 200, "0123456789"], ["items=0-1", 200, "0123456789"],
    ];
    for (const [range, status, body, contentRange] of cases) {
      const r = await file(v, { Range: range });
      assert.deepEqual([r.status, r.headers["content-range"]], [status, contentRange], range);
      if (body === null) refusedAs(r, 416, "BAD_RANGE", range);
      else assert.deepEqual([r.text, r.headers["content-length"]], [body, String(body.length)], range);
    }
    assert.equal((await file(v, { Range: "bytes=0-1", "If-Range": '"x"' })).status, 200);
    const empty = await src(main, "empty.wav");
    const whole = await file(empty);
    assert.deepEqual([whole.status, whole.headers["content-length"], whole.bytes.length], [200, "0", 0]);
    for (const range of ["bytes=0-", "bytes=-1"]) assert.equal((await file(empty, { Range: range })).status, 416, range);
    await until("handles closed", () => openHandles === 0);
  });

  test("Sec-Fetch-Dest must fit the type; an SVG needs it", async () => {
    const { file, src } = await start();
    const image = await src(main, "a.png");
    const video = await src(main, "v.mp4");
    const audio = await src(main, "s.mp3");
    const svg = await src(main, "logo.svg");
    for (const dest of ["document", "iframe", "frame", "object", "embed", "script", "empty", "style", ""]) {
      for (const at of [image, video, audio, svg]) refusedAs(await file(at, { "Sec-Fetch-Dest": dest }), 403, "BAD_DEST", dest);
    }
    const fits = [[image, "image", 200], [image, "video", 403], [video, "video", 200], [video, "audio", 200], [video, "image", 403], [audio, "audio", 200], [audio, "video", 200], [svg, "image", 200], [svg, "video", 403]];
    for (const [at, dest, status] of fits) assert.equal((await file(at, { "Sec-Fetch-Dest": dest })).status, status, dest);
    for (const at of [image, video, audio]) assert.equal((await file(at)).status, 200);
    refusedAs(await file(svg), 403, "BAD_DEST", "SVG without the header");
    const r = await file(svg, { "Sec-Fetch-Dest": "image" });
    assert.equal(r.headers["content-type"], "image/svg+xml");
    assert.match(r.headers["content-security-policy"], /^default-src 'none'.*sandbox$/);
  });

  test("files over the size limits are 413", async () => {
    const root = repo({ "big.svg": Buffer.alloc(1024 * 1024 + 1), "ok.svg": Buffer.alloc(1024 * 1024), "big.png": "" });
    truncateSync(join(root, "big.png"), 50 * 1024 * 1024 + 1);
    const { file, src } = await start();
    refusedAs(await file(await src(root, "big.svg"), { "Sec-Fetch-Dest": "image" }), 413, "TOO_LARGE", "svg");
    refusedAs(await file(await src(root, "big.png")), 413, "TOO_LARGE", "png");
    assert.equal((await file(await src(root, "ok.svg"), { "Sec-Fetch-Dest": "image" })).status, 200);
  });

  // Larger than what the sockets of both sides hold, so that an unread answer stays open.
  const large = repo({ "large.mp4": "" });
  truncateSync(join(large, "large.mp4"), 200 * 1024 * 1024);

  test("a client that goes away closes the file", async () => {
    const { port, src } = await start();
    const at = await src(large, "large.mp4");
    const { status, req } = await stalled(port, at);
    assert.deepEqual([status, openHandles], [200, 1]);
    req.destroy();
    await until("handle closed", () => openHandles === 0);
  });

  test("at most 16 files at once, and an idle one is dropped", async () => {
    const { port, file, src } = await start({ idleMs: 1500 });
    const at = await src(large, "large.mp4");
    const open = await Promise.all(Array.from({ length: 16 }, () => stalled(port, at)));
    assert.ok(open.every((o) => o.status === 200));
    const over = await file(at, { Range: "bytes=0-1" });
    refusedAs(over, 503, "BUSY", "the 17th");
    assert.equal(over.headers["retry-after"], "1");
    open.pop().req.destroy();
    await until("one closed", () => openHandles === 15);
    assert.equal((await file(at, { Range: "bytes=0-1" })).status, 206);
    // Node gives a socket that still sent something a second period, so up to twice idleMs.
    await until("the idle ones are closed", () => openHandles === 0, 1000);
    assert.equal((await file(at, { Range: "bytes=0-1" })).status, 206);
    for (const o of open) o.req.destroy();
  });

  // ---- Open folder ----

  // A spawn that starts nothing and notes how it was called.
  function fakeSpawn(calls, fails = false) {
    return (command, args, options) => {
      const child = new EventEmitter();
      const call = { command, args, options, unref: false };
      child.unref = () => (call.unref = true);
      calls.push(call);
      setImmediate(() => child.emit(...(fails ? ["error", new Error(`spawn ${command} ENOENT`)] : ["spawn"])));
      return child;
    };
  }

  test("open folder: the right program on each platform, without a shell", async () => {
    const root = repo({ "img ünï (1)/日本/p.png": "x" });
    const path = "img ünï (1)/日本/p.png";
    const dir = join(root, "img ünï (1)", "日本");
    const env = { SystemRoot: "C:\\Windows", PATH: process.env.PATH ?? process.env.Path };
    const want = {
      win32: ["C:\\Windows\\explorer.exe", [dir], "C:\\Windows"],
      darwin: ["/usr/bin/open", ["-R", join(dir, "p.png")], "/"],
      linux: ["/usr/bin/xdg-open", [dir], "/"],
    };
    for (const [platform, [command, args, cwd]] of Object.entries(want)) {
      const calls = [];
      const { post } = await start({ spawn: fakeSpawn(calls), platform, env });
      const r = await post("/api/assets/folder", { repo: root, path });
      assert.deepEqual([r.status, r.json], [200, { ok: true }], r.text);
      assert.equal(calls.length, 1);
      const [{ options, ...call }] = calls;
      assert.deepEqual(call, { command, args, unref: true }, platform);
      assert.deepEqual([options.cwd, options.shell, options.detached, options.stdio, options.windowsHide], [cwd, false, true, "ignore", undefined], platform);
      assert.equal(options.env.GIT_NO_LAZY_FETCH, "1", "the environment comes from gitSafeEnv");
    }
  });

  test("open folder: hostile names start nothing", async () => {
    const names = ["a,b", "a&calc", "a;b", "a$(x)", "a'b", "a%TEMP%", "a^b", "a`b", "a=b", "a@b", "a{b}", "a\u202eb", "a+b", "a!b", "a#b", "a～b"];
    const root = repo(Object.fromEntries(names.map((name) => [`${name}/sub/p.png`, "x"])));
    const odd = repo({ "p.png": "x" }, { name: "odd,repo" });
    for (const platform of ["win32", "darwin", "linux"]) {
      const calls = [];
      const { post } = await start({ spawn: fakeSpawn(calls), platform, env: { SystemRoot: "C:\\Windows" } });
      for (const name of names) refusedAs(await post("/api/assets/folder", { repo: root, path: `${name}/sub/p.png` }), 400, "BAD_FOLDER", name);
      refusedAs(await post("/api/assets/folder", { repo: odd, path: "p.png" }), 400, "BAD_FOLDER", "the repo's own folder");
      assert.equal(calls.length, 0, platform);
    }
  });

  test("open folder: bad input, bad SystemRoot, a failed start and one start per second", async () => {
    const calls = [];
    let clock = 0;
    const { post } = await start({ spawn: fakeSpawn(calls), platform: "linux", env: {}, now: () => clock });
    const open = (body) => post("/api/assets/folder", body);
    for (const body of [{}, { repo: main }, { repo: main, path: 5 }, { repo: main, path: "a.png", x: "1" }]) refusedAs(await open(body), 400, "BAD_INPUT", JSON.stringify(body));
    refusedAs(await open({ repo: base, path: "a.png" }), 404, "UNKNOWN_REPO", "unknown");
    refusedAs(await open({ repo: main, path: "none.png" }), 404, "NOT_FOUND", "missing");
    refusedAs(await open({ repo: main, path: "../x/a.png" }), 400, "BAD_PATH", "outside");
    refusedAs(await open({ repo: main, path: "secret.png" }), 400, "HIDDEN", "hidden");
    assert.equal(calls.length, 0);
    assert.equal((await open({ repo: main, path: "a.png" })).status, 200);
    clock = 999;
    refusedAs(await open({ repo: main, path: "a.png" }), 429, "TOO_SOON", "too soon");
    clock = 1000;
    assert.equal((await open({ repo: main, path: "a.png" })).status, 200);
    assert.equal(calls.length, 2);

    for (const SystemRoot of [undefined, "", "Windows", "\\\\host\\share", "C:\\", "C:\\Windows\\..\\x", 'C:\\a"b', "C:/Windows"]) {
      const win = await start({ spawn: fakeSpawn(calls), platform: "win32", env: SystemRoot === undefined ? {} : { SystemRoot } });
      refusedAs(await win.post("/api/assets/folder", { repo: main, path: "a.png" }), 500, "OPEN_FAILED", String(SystemRoot));
    }
    assert.equal(calls.length, 2);
    const broken = await start({ spawn: fakeSpawn([], true), platform: "linux", env: {} });
    refusedAs(await broken.post("/api/assets/folder", { repo: main, path: "a.png" }), 500, "OPEN_FAILED", "no program");
  });

  // ---- One-time link ----

  const image = (mediaType, data) => ({ type: "image", source: { type: "base64", media_type: mediaType, data: Buffer.from(data).toString("base64") } });
  const transcript = join(base, "chats", "s1.jsonl");
  put(dirname(transcript), "s1.jsonl", [
    { type: "user", message: { content: [{ type: "text", text: "very private words" }, image("image/png", "PNG!")] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: [image("image/webp", "WEBP")] }] } },
    { type: "user", message: { content: [image("image/svg+xml", "<svg/>")] } },
  ].map((line) => JSON.stringify(line)).join("\n"));

  const redeemed = async (s, open) => {
    const made = await s.post("/api/open-code", { open });
    assert.equal(made.status, 200, made.text);
    assert.deepEqual([Object.keys(made.json), made.json.target], [["code", "target"], true]);
    const r = await s.post("/api/open-code/redeem", { code: made.json.code }, {});
    assert.equal(r.status, 200);
    assert.equal(r.json.token, s.server.token);
    return r.json.open;
  };

  test("a link can name an image of a repo", async () => {
    const s = await start();
    const open = await redeemed(s, { repo: main, path: "img/b.jpg" });
    assert.deepEqual(Object.keys(open).sort(), ["name", "path", "repo", "src"]);
    assert.deepEqual([open.path, open.name], ["img/b.jpg", "b.jpg"]);
    assert.equal(open.src, await s.src(main, "img/b.jpg"), "the same ticket as in the list");
    assert.equal((await s.list(open.repo)).total, 8, "the page can list the repo it gets");
    assert.equal((await s.file(open.src, { "Sec-Fetch-Dest": "image" })).text, "0123456789");
    const plain = await s.post("/api/open-code", {});
    assert.deepEqual((await s.post("/api/open-code/redeem", { code: plain.json.code }, {})).json, { token: s.server.token });
  });

  test("a link can name an image block of a chat, and only that leaves", async () => {
    const s = await start();
    const open = await redeemed(s, { transcript, ref: "0.1" });
    assert.deepEqual(Object.keys(open).sort(), ["name", "src"]);
    noSecrets(JSON.stringify(open));
    const r = await s.file(open.src, { "Sec-Fetch-Dest": "image" });
    assert.deepEqual([r.status, r.headers["content-type"], r.text], [200, "image/png", "PNG!"]);
    assert.equal((await s.file(open.src, { Range: "bytes=1-2" })).text, "NG");
    const inner = await redeemed(s, { transcript, ref: "1.0.0" });
    assert.equal((await s.file(inner.src)).text, "WEBP");
    // The bytes are read again on each use.
    const moved = join(dirname(transcript), "gone.jsonl");
    renameSync(transcript, moved);
    try {
      refusedAs(await s.file(open.src), 404, "NOT_FOUND", "transcript gone");
    } finally {
      renameSync(moved, transcript);
    }
  });

  test("a bad target gives no code", async () => {
    const s = await start();
    const other = join(base, "chats", "s1.txt");
    writeFileSync(other, "x");
    const cases = [
      [null, "BAD_INPUT"], ["x", "BAD_INPUT"], [[], "BAD_INPUT"], [{}, "BAD_INPUT"], [{ repo: main }, "BAD_INPUT"], [{ repo: main, path: 1 }, "BAD_INPUT"],
      [{ repo: main, path: "a.png", transcript, ref: "0.1" }, "BAD_INPUT"], [{ repo: main, path: "a.png", transcript: 1 }, "BAD_INPUT"], [{ transcript }, "BAD_INPUT"], [{ transcript, ref: "0.1", x: "" }, "BAD_INPUT"],
      [{ repo: main, path: "doc.md" }, "NOT_ASSET"], [{ repo: main, path: "v.mp4" }, "NOT_ASSET"], [{ repo: main, path: "page.html" }, "NOT_ASSET"],
      [{ repo: main, path: "none.png" }, "NOT_FOUND"], [{ repo: main, path: "secret.png" }, "HIDDEN"], [{ repo: main, path: "../a.png" }, "BAD_PATH"],
      [{ transcript, ref: "0" }, "BAD_INPUT"], [{ transcript, ref: "../0" }, "BAD_INPUT"], [{ transcript, ref: "0.0" }, "NOT_FOUND"], [{ transcript, ref: "9.0" }, "NOT_FOUND"], [{ transcript, ref: "2.0" }, "NOT_ASSET"],
      [{ transcript: other, ref: "0.1" }, "NOT_FOUND"], [{ transcript: join(base, "none.jsonl"), ref: "0.1" }, "NOT_FOUND"], [{ transcript: "s1.jsonl", ref: "0.1" }, "BAD_PATH"],
      [{ transcript: "\\\\host.invalid\\share\\s.jsonl", ref: "0.1" }, "BAD_PATH"], [{ transcript: "//host.invalid/share/s.jsonl", ref: "0.1" }, "BAD_PATH"], [{ transcript: "\\??\\UNC\\host.invalid\\s\\s.jsonl", ref: "0.1" }, "BAD_PATH"],
    ];
    for (const [open, code] of cases) refusedAs(await s.post("/api/open-code", { open }), 400, code, JSON.stringify(open));
    for (const at of [base, "\\\\host.invalid\\share"]) refusedAs(await s.post("/api/open-code", { open: { repo: at, path: "a.png" } }), 404, "UNKNOWN_REPO", at);
    assert.equal((await s.post("/api/open-code", { open: { repo: main, path: "a.png" } }, {})).status, 403);
    await until("handles closed", () => openHandles === 0);
  });

  test("a folder that is no git repo gives no text, folder or link; an ignored file of a repo stays reachable", async () => {
    const plain = repo({ "a.png": "x", "doc.md": "d" }, { init: false });
    const calls = [];
    const s = await start({ spawn: fakeSpawn(calls), platform: "linux", env: {} });
    refusedAs(await s.get("/api/assets/text", { repo: plain, path: "doc.md" }), 409, "NO_GIT", "text");
    refusedAs(await s.post("/api/assets/folder", { repo: plain, path: "a.png" }), 409, "NO_GIT", "folder");
    refusedAs(await s.post("/api/open-code", { open: { repo: plain, path: "a.png" } }), 400, "NO_GIT", "link");
    assert.equal(calls.length, 0);
    const root = repo({ ".gitignore": "out/\n", "out/a.png": "x", "out/n.md": "note" });
    assert.equal((await s.get("/api/assets/text", { repo: root, path: "out/n.md" })).json?.text, "note");
    assert.equal((await redeemed(s, { repo: root, path: "out/a.png" })).path, "out/a.png");
  });

  test("a listed home folder is refused everywhere", async () => {
    const home = homedir();
    assert.equal(home, base, "never the real home");
    execFileSync("git", ["init", "-q"], { cwd: home, stdio: "pipe" });
    try {
      put(home, "private.png");
      put(home, "private.md");
      addTodo(db, { text: `todo ${++count}`, scope: "repo", repo: home });
      const calls = [];
      const s = await start({ spawn: fakeSpawn(calls), platform: "linux", env: {} });
      refusedAs(await s.get("/api/assets", { repo: home }), 404, "UNKNOWN_REPO", "list");
      refusedAs(await s.get("/api/assets/text", { repo: home, path: "private.md" }), 404, "UNKNOWN_REPO", "text");
      refusedAs(await s.post("/api/assets/folder", { repo: home, path: "private.png" }), 404, "UNKNOWN_REPO", "folder");
      refusedAs(await s.post("/api/open-code", { open: { repo: home, path: "private.png" } }), 404, "UNKNOWN_REPO", "link");
      assert.equal(calls.length, 0);
    } finally {
      for (const name of [".git", "private.png", "private.md"]) rmSync(join(home, name), { recursive: true, force: true });
    }
  });

  // A git repo that the dashboard knows only by a folder below its top, with a repo nested in it.
  function known() {
    const root = join(base, `r${++count}`);
    const sub = join(root, "work", "here");
    mkdirSync(sub, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" });
    put(root, "top.png", "top");
    put(root, "work/here/note.md", "note");
    addTodo(db, { text: `todo ${count}`, scope: "repo", repo: sub });
    return { root, sub };
  }
  const same = (a, b) => assert.equal(canonRepo(a), canonRepo(b));

  test("a known folder below the top of a repo stands for the repo, from either name", async () => {
    const { root, sub } = known();
    const calls = [];
    const s = await start({ spawn: fakeSpawn(calls), platform: "linux", env: {} });
    for (const at of [root, sub]) {
      assert.deepEqual((await s.list(at)).items.map((i) => i.path).sort(), ["top.png", "work/here/note.md"], at);
      assert.equal((await s.get("/api/assets/text", { repo: at, path: "work/here/note.md" })).json?.text, "note");
      const open = await redeemed(s, { repo: at, path: "top.png" });
      assert.deepEqual(Object.keys(open).sort(), ["name", "path", "repo", "src"]);
      same(open.repo, sub); // the value the page's select holds
      assert.equal((await s.file(open.src, { "Sec-Fetch-Dest": "image" })).text, "top");
    }
    assert.equal((await s.post("/api/assets/folder", { repo: root, path: "top.png" })).status, 200);
    assert.deepEqual(calls.map((c) => c.args), [[root]]);
    for (const at of [join(root, "work"), dirname(root)]) refusedAs(await s.get("/api/assets", { repo: at }), 404, "UNKNOWN_REPO", "neither known nor a top");
  });

  test("a nested repo is its own top", async () => {
    const outer = join(base, `r${++count}`);
    const inner = join(outer, "inner");
    for (const root of [outer, inner]) {
      mkdirSync(root, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" });
    }
    put(inner, "in.png");
    addTodo(db, { text: `todo ${count}`, scope: "repo", repo: inner });
    const s = await start();
    assert.deepEqual((await s.list(inner)).items.map((i) => i.path), ["in.png"]);
    refusedAs(await s.get("/api/assets", { repo: outer }), 404, "UNKNOWN_REPO", "the outer repo");
  });

  test("a home folder that is a repo does not stand for a known folder in it", async () => {
    const home = homedir();
    assert.equal(home, base, "never the real home");
    const folder = join(home, "loose");
    mkdirSync(folder, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: home, stdio: "pipe" });
    try {
      put(home, "private.png");
      put(folder, "in.png");
      addTodo(db, { text: `todo ${++count}`, scope: "repo", repo: folder });
      const s = await start();
      refusedAs(await s.get("/api/assets", { repo: folder }), 409, "NO_GIT", "the folder");
      refusedAs(await s.get("/api/assets", { repo: home }), 404, "UNKNOWN_REPO", "the home folder");
    } finally {
      for (const name of [".git", "private.png", "loose"]) rmSync(join(home, name), { recursive: true, force: true });
    }
  });

  test("a link opens a repo that only the chat's transcript knows", async () => {
    const root = join(base, `r${++count}`);
    mkdirSync(join(root, "out"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: root, stdio: "pipe" });
    put(root, "out/a.png", "new repo");
    put(root, ".env.png");
    const chatOf = (cwd, name) => {
      const file = join(base, "chats", name);
      writeFileSync(file, `${JSON.stringify({ type: "user", cwd, message: { content: "hi" } })}\n`);
      return file;
    };
    const own = chatOf(join(root, "out"), "own.jsonl");
    const s = await start();
    const open = await redeemed(s, { repo: root, path: "out/a.png", transcript: own });
    assert.deepEqual(Object.keys(open).sort(), ["name", "path", "src"]);
    assert.equal((await s.file(open.src, { "Sec-Fetch-Dest": "image" })).text, "new repo");
    const no = (given, status, code) => s.post("/api/open-code", { open: given }).then((r) => refusedAs(r, status, code, JSON.stringify(given)));
    await no({ repo: root, path: "out/a.png" }, 404, "UNKNOWN_REPO");
    await no({ repo: root, path: "out/a.png", transcript: chatOf(base, "elsewhere.jsonl") }, 404, "UNKNOWN_REPO");
    await no({ repo: join(root, "out"), path: "a.png", transcript: own }, 404, "UNKNOWN_REPO");
    await no({ repo: root, path: ".env.png", transcript: own }, 400, "HIDDEN");
    await no({ repo: root, path: "../x.png", transcript: own }, 400, "BAD_PATH");
    await no({ repo: root, path: "out/a.png", transcript: join(base, "none.jsonl") }, 400, "NOT_FOUND");
    await no({ repo: root, path: "out/a.png", transcript: "own.jsonl" }, 400, "BAD_PATH");
    refusedAs(await s.get("/api/assets", { repo: root }), 404, "UNKNOWN_REPO", "the link does not list it");
  });

  test("a ref past the read limit of a transcript still gives its image", async () => {
    const { MAX_CHAT_BYTES, chatImages } = await import(repoUrl("scripts/lib/assets.mjs"));
    const big = join(base, "chats", "big.jsonl");
    writeFileSync(big, "");
    truncateSync(big, MAX_CHAT_BYTES + 1); // one line of zeros
    appendFileSync(big, `\n${JSON.stringify({ type: "user", message: { content: [image("image/png", "LAST")] } })}\n`);
    try {
      assert.deepEqual(await chatImages(big), [{ name: "Pasted 1", ref: "1.0" }]);
      const s = await start();
      const open = await redeemed(s, { transcript: big, ref: "1.0" });
      assert.equal((await s.file(open.src, { "Sec-Fetch-Dest": "image" })).text, "LAST");
    } finally {
      rmSync(big);
    }
  });

  test("the page may load what the tickets give", async () => {
    const { port } = await start();
    const csp = (await raw(port, "/")).headers["content-security-policy"];
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /img-src 'self'/);
    assert.doesNotMatch(csp, /media-src/); // video and audio fall back to default-src
  });
});

// ---- Reads of a transcript line ----

describe("image blocks of a transcript", () => {
  // Filler before the image, so that the line takes several reads.
  const file = join(base, "chats", "long.jsonl");
  const block = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("PNG!").toString("base64") } };
  const setup = async () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${`${"x".repeat(1024 * 1024)}\n`.repeat(8)}${JSON.stringify({ message: { content: [block] } })}\n`);
    const { createAssetRoutes } = await import(repoUrl("scripts/dashboard/assets-routes.mjs"));
    const answers = [];
    const coded = (res, status, code) => {
      answers.push([status, code]);
      res.emit("answered");
    };
    const routes = createAssetRoutes({ origin: () => null, guard: () => null, coded, headers: {} });
    // Asks for the ticket with a response of our own.
    const ask = (ref) => {
      const src = routes.openOut({ transcript: file, ref, name: "x" }).src;
      const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        status: null,
        setTimeout() {},
        writeHead(status) {
          this.status = status;
        },
        write: () => true,
        end() {
          answers.push([this.status, "OK"]);
          this.emit("answered");
          this.emit("close");
        },
      });
      const req = { method: "GET", headers: {}, socket: Object.assign(new EventEmitter(), { destroyed: false }) };
      const answered = new Promise((done) => res.once("answered", done));
      routes.handle(req, res, new URL(src, "http://x"));
      return { req, res, answered };
    };
    return { routes, answers, ask };
  };

  test("the read stops when the client leaves", async () => {
    const { answers, ask } = await setup();
    const streams = [];
    const { createReadStream } = fs;
    fs.createReadStream = (...args) => (streams.push(createReadStream(...args)), streams.at(-1));
    syncBuiltinESMExports();
    try {
      const { req, res } = ask("8.0");
      res.emit("close");
      await until("the stream is closed", () => streams.length === 1 && streams[0].closed);
      await sleep(50);
      assert.ok(streams[0].bytesRead < 4 * 1024 * 1024, `${streams[0].bytesRead} bytes read`);
      assert.equal(res.status, null);
      assert.deepEqual(answers, []);
      assert.equal(req.socket.listenerCount("close"), 0);
    } finally {
      fs.createReadStream = createReadStream;
      syncBuiltinESMExports();
    }
  });

  test("at most 2 reads at a time, and every one frees its place", async () => {
    const { routes, answers, ask } = await setup();
    await Promise.all(["8.0", "8.0", "8.0"].map((ref) => ask(ref).answered));
    assert.deepEqual(answers.sort(), [[200, "OK"], [200, "OK"], [503, "BUSY"]]);
    for (const ref of ["99.0", "99.0", "99.0"]) await ask(ref).answered;
    assert.deepEqual(answers.slice(3), [[404, "NOT_FOUND"], [404, "NOT_FOUND"], [404, "NOT_FOUND"]]);
    const open = () => routes.checkOpen({ transcript: file, ref: "8.0" });
    const results = await Promise.allSettled([open(), open(), open()]);
    assert.deepEqual(results.map((r) => r.status === "fulfilled" || r.reason.code).sort(), ["BUSY", true, true]);
    routes.refuse(new EventEmitter(), results.find((r) => r.status === "rejected").reason, 400);
    assert.deepEqual(answers.at(-1), [503, "BUSY"]);
    assert.equal((await open()).transcript, file);
  });
});
