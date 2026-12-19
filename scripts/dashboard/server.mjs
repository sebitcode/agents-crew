// Local read-only dashboard over the Agents Crew SQLite index. No dependencies.
// Binds to 127.0.0.1 only. Usage: node scripts/dashboard/server.mjs [--port 4319] [--auto]
// --auto: started by the hooks; writes server.json and exits when no chat lease is live.

import { createServer, get as httpGet } from "node:http";
import { mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as crewDb from "../lib/crew-db.mjs";
import { loadConfig } from "../hooks/lib.mjs";
import { CATEGORIES, ID_RE, IMAGE_REF_RE, MAX_RAW_VIEW_BYTES, entryCategory, extractImage, listBackups, normalizeEntries, readBackup, readIndex } from "../lib/backup.mjs";
import { dashboardDir, liveLeaseCount, portBusyPath, serverInfoPath } from "./lifecycle.mjs";

const { byModel, byRole, chains, daily, dispatches, ingest, listTables, openDb, repos, sessions, summary, tableCsv, tablePage } = crewDb;

const HERE = dirname(fileURLToPath(import.meta.url));
// Fixed allow-list: only these two files are ever served.
const STATIC = {
  "/": { file: join(HERE, "index.html"), type: "text/html; charset=utf-8" },
  "/index.html": { file: join(HERE, "index.html"), type: "text/html; charset=utf-8" },
  "/app.js": { file: join(HERE, "app.js"), type: "text/javascript; charset=utf-8" },
};
const INGEST_MIN_MS = 2000;
let lastIngestAt = 0;
let lastIngestFailed = false;
const DEFAULT_PORT = 4319;
const WATCHDOG_MS = 15000;

// sessions() plus first_task: the task of each session's earliest dispatch (whole session, not the filter).
function sessionsWithTask(db, opts) {
  const rows = sessions(db, opts);
  const q = db.prepare("SELECT task FROM dispatch WHERE session_id = ? ORDER BY ts ASC, rowid ASC LIMIT 1");
  return rows.map((r) => ({ ...r, first_task: q.get(r.id)?.task ?? null }));
}

// summary() plus the configured budget (numbers only, never file paths or warnings).
// today_usd: cost since local midnight. session_spent_usd: cost of the newest session.
function summaryWithBudget(db, opts) {
  const out = summary(db, opts);
  const b = loadConfig(process.cwd()).budget;
  if (b && (b.session_usd !== undefined || b.daily_usd !== undefined)) {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const base = { pricing: opts.pricing };
    out.budget = {
      session_usd: b.session_usd ?? null,
      daily_usd: b.daily_usd ?? null,
      warn_at: b.warn_at,
      today_usd: summary(db, { ...base, since: midnight.toISOString() }).cost_usd,
      session_spent_usd: sessions(db, { ...base, limit: 1 })[0]?.cost_usd ?? null,
    };
  }
  return out;
}

const ROUTES = {
  "/api/summary": summaryWithBudget,
  "/api/chains": chains,
  "/api/roles": byRole,
  "/api/models": byModel,
  "/api/sessions": sessionsWithTask,
  "/api/dispatches": dispatches,
  "/api/repos": repos,
  "/api/daily": daily,
};

const DATA_ROUTES = new Set(["/api/tables", "/api/table", "/api/table.csv"]);
// Session backups (brotli transcripts). They live in files, not in the database, so no db is needed.
const BACKUP_ROUTES = new Set(["/api/backups", "/api/backup", "/api/backup.jsonl", "/api/backup/image"]);

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": "no-store", ...extra });
  res.end(body);
}

function sendJson(res, status, obj, extra) {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(obj), extra);
}

const fail = (res, status, message, extra) => sendJson(res, status, { error: message }, extra);

// Returns { opts } or { error }.
function parseQuery(params) {
  const opts = {};
  const since = params.get("since");
  if (since !== null && since !== "") {
    try {
      const norm = crewDb.normalizeSince(since);
      if (norm !== undefined) opts.since = norm;
    } catch {
      return { error: "since must be an ISO date" };
    }
  }
  const limit = params.get("limit");
  if (limit !== null && limit !== "") {
    const n = Number(limit);
    if (!/^\d+$/.test(limit) || !Number.isInteger(n) || n < 1 || n > 1000) {
      return { error: "limit must be an integer from 1 to 1000" };
    }
    opts.limit = n;
  }
  for (const key of ["repo", "session", "role"]) {
    const v = params.get(key);
    if (v === null || v === "") continue;
    if (v.length > 500) return { error: `${key} must be at most 500 characters` };
    opts[key] = v;
  }
  return { opts };
}

// maxRawBytes: largest backup the reader will inflate (default 50 MB); tests lower it.
export function createDashboardServer({ db, maxRawBytes = MAX_RAW_VIEW_BYTES } = {}) {
  let currentDb = db ?? null;
  let viewCache = null; // last parsed backup: { key, entries, counts, entry }
  let rawCache = null; // last inflated backup, for images: { key, raw }
  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch {
      if (!res.headersSent) fail(res, 500, "internal error");
      else res.end();
    }
  });

  server.setDb = (d) => {
    currentDb = d;
  };

  function hostAllowed(req) {
    const port = server.address()?.port;
    if (!port) return false;
    const host = String(req.headers.host ?? "").toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  // Raw table browser: /api/tables, /api/table, /api/table.csv. Read-only; validation lives in crew-db.
  function handleData(res, url, extra) {
    try {
      if (url.pathname === "/api/tables") return sendJson(res, 200, listTables(currentDb), extra);
      const csv = url.pathname === "/api/table.csv";
      const p = url.searchParams;
      const num = (key, def) => {
        const v = p.get(key);
        if (v === null || v === "") return def;
        if (!/^\d{1,9}$/.test(v)) throw new RangeError(`${key} must be a non-negative integer`);
        return Number(v);
      };
      const page = tablePage(currentDb, {
        name: p.get("name") ?? undefined,
        sort: p.get("sort") ?? undefined,
        dir: p.get("dir") || "asc",
        q: p.get("q") ?? undefined,
        limit: num("limit", 100),
        offset: num("offset", 0),
        maxLimit: csv ? 5000 : 500,
      });
      if (!csv) return sendJson(res, 200, page, extra);
      return send(res, 200, "text/csv; charset=utf-8", tableCsv(page), {
        ...extra,
        "Content-Disposition": `attachment; filename="${p.get("name")}.csv"`,
      });
    } catch (e) {
      if (e instanceof RangeError) return fail(res, 400, e.message, extra);
      console.error("query failed: " + (e?.message ?? String(e)));
      return fail(res, 500, "query failed", extra);
    }
  }

  // Session backups: /api/backups (list), /api/backup (paged entries), /api/backup.jsonl (download).
  // The file is always found through the index by a validated id; no path is built from the request.
  function handleBackups(res, url) {
    try {
      const p = url.searchParams;
      const num = (key, def, min, max) => {
        const v = p.get(key);
        if (v === null || v === "") return def;
        const n = /^\d{1,9}$/.test(v) ? Number(v) : NaN;
        if (!Number.isInteger(n) || n < min || n > max) throw new RangeError(`${key} must be an integer from ${min} to ${max}`);
        return n;
      };
      if (url.pathname === "/api/backups") {
        const q = p.get("q") ?? "";
        if (q.length > 200) throw new RangeError("q must be at most 200 characters");
        const limit = num("limit", 200, 1, 1000);
        const offset = num("offset", 0, 0, 999_999_999);
        return sendJson(res, 200, { ...listBackups({ q, limit, offset }), limit, offset });
      }
      const id = p.get("id") ?? "";
      if (!ID_RE.test(id)) throw new RangeError("id must be 1-100 characters of A-Z a-z 0-9 _ -");
      if (url.pathname === "/api/backup/image") {
        const ref = p.get("ref") ?? "";
        if (!IMAGE_REF_RE.test(ref)) throw new RangeError("ref must look like 12.0 or 12.0.1");
        const ie = readIndex().get(id);
        if (!ie) return fail(res, 404, "backup not found");
        const ikey = `${id}:${ie.bytes_br}:${ie.source_mtime}`;
        if (rawCache?.key !== ikey) rawCache = { key: ikey, raw: readBackup(id, { maxBytes: maxRawBytes }).raw };
        const img = extractImage(rawCache.raw, ref);
        return send(res, 200, img.media_type, img.data, {
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": `inline; filename="${id}-${ref}.${img.ext}"`,
          "Cache-Control": "private, max-age=3600",
        });
      }
      const jsonl = url.pathname === "/api/backup.jsonl";
      const limit = jsonl ? 1 : num("limit", 200, 1, 1000);
      const offset = jsonl ? 0 : num("offset", 0, 0, 999_999_999);
      const { entry, raw } = readBackup(id, { maxBytes: maxRawBytes });
      if (jsonl) {
        return send(res, 200, "application/x-ndjson; charset=utf-8", raw, { "Content-Disposition": `attachment; filename="${id}.jsonl"` });
      }
      const key = `${id}:${entry.bytes_br}:${entry.source_mtime}`;
      if (viewCache?.key !== key) {
        const all = normalizeEntries(raw.toString("utf8"));
        const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
        for (const e of all) counts[entryCategory(e)]++;
        viewCache = { key, entries: all, counts, entry };
      }
      // kinds=user,tool_use: only these categories; offset, limit and total then refer to the filtered list.
      // counts always covers every entry, so the reader can label its chips.
      let entries = viewCache.entries;
      const kinds = p.get("kinds");
      if (kinds !== null && kinds !== "") {
        const want = kinds.split(",");
        if (want.length > CATEGORIES.length || want.some((k) => !CATEGORIES.includes(k))) throw new RangeError("kinds must be a comma list of: " + CATEGORIES.join(", "));
        entries = entries.filter((e) => want.includes(entryCategory(e)));
      }
      const { file, source, ...meta } = entry;
      return sendJson(res, 200, { ...meta, total: entries.length, all: viewCache.entries.length, counts: viewCache.counts, offset, limit, entries: entries.slice(offset, offset + limit) });
    } catch (e) {
      if (e instanceof RangeError) return fail(res, 400, e.message);
      if (e?.code === "ENOENT") return fail(res, 404, "backup not found");
      if (e?.code === "EINVAL") return fail(res, 400, e.message);
      if (e?.code === "EMEDIA") return fail(res, 415, e.message);
      if (e?.code === "E2BIG") return fail(res, 413, "backup too large to open here; use crew-backup show --raw");
      console.error("backup failed: " + (e?.message ?? String(e)));
      return fail(res, 500, "backup failed");
    }
  }

  function handle(req, res) {
    if (!hostAllowed(req)) return fail(res, 403, "forbidden host");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return fail(res, 403, "cross-site request refused");
    if (req.method !== "GET") return fail(res, 405, "method not allowed", { Allow: "GET" });

    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return fail(res, 400, "bad request");
    }

    if (url.pathname === "/api/health") return sendJson(res, 200, { ok: true, app: "agents-crew-dashboard", pid: process.pid });

    const asset = Object.hasOwn(STATIC, url.pathname) ? STATIC[url.pathname] : null;
    if (asset) {
      let body;
      try {
        body = readFileSync(asset.file);
      } catch {
        return fail(res, 500, "asset missing");
      }
      return send(res, 200, asset.type, body);
    }

    if (BACKUP_ROUTES.has(url.pathname)) return handleBackups(res, url);

    const fn = Object.hasOwn(ROUTES, url.pathname) ? ROUTES[url.pathname] : null;
    if (!fn && !DATA_ROUTES.has(url.pathname)) return fail(res, 404, "not found");

    if (!currentDb) return fail(res, 503, "starting", { "Retry-After": "1" });

    const isData = DATA_ROUTES.has(url.pathname);
    const parsed = isData ? { opts: {} } : parseQuery(url.searchParams);
    if (parsed.error) return fail(res, 400, parsed.error);

    // Throttled: at most one ingest per INGEST_MIN_MS. On failure keep serving indexed data.
    const now = Date.now();
    if (now - lastIngestAt >= INGEST_MIN_MS) {
      lastIngestAt = now;
      try {
        ingest(currentDb);
        lastIngestFailed = false;
      } catch (e) {
        lastIngestFailed = true;
        console.error("ingest failed: " + (e?.message ?? String(e)));
      }
    }
    const extra = lastIngestFailed ? { "X-Ingest-Error": "1" } : undefined;
    if (isData) return handleData(res, url, extra);
    try {
      const pricing = loadConfig(process.cwd()).pricing;
      return sendJson(res, 200, fn(currentDb, { ...parsed.opts, pricing }), extra);
    } catch (e) {
      console.error("query failed: " + (e?.message ?? String(e)));
      return fail(res, 500, "query failed", extra);
    }
  }

  return server;
}

function parsePort(argv) {
  const i = argv.indexOf("--port");
  if (i === -1) return DEFAULT_PORT;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    console.error("--port needs an integer from 0 to 65535");
    process.exit(1);
  }
  return n;
}

// Owns server.json: only deletes it when it still holds our pid.
function writeServerInfo(port) {
  try {
    mkdirSync(dashboardDir(), { recursive: true });
    writeFileSync(serverInfoPath(), JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() }));
  } catch {}
}

// True when our own dashboard answers /api/health on the port.
async function isOurDashboard(port) {
  if (await probeDashboard(port)) return true;
  await new Promise((r) => setTimeout(r, 300));
  return probeDashboard(port);
}

function probeDashboard(port) {
  return new Promise((resolve) => {
    try {
      const req = httpGet({ host: "127.0.0.1", port, path: "/api/health", timeout: 1000 }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body)?.app === "agents-crew-dashboard");
          } catch {
            resolve(false);
          }
        });
        res.on("error", () => resolve(false));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

function removeServerInfo() {
  try {
    const info = JSON.parse(readFileSync(serverInfoPath(), "utf8"));
    if (info?.pid === process.pid) unlinkSync(serverInfoPath());
  } catch {}
}

async function main() {
  const argv = process.argv.slice(2);
  const auto = argv.includes("--auto");
  const port = parsePort(argv);
  let db = null;
  const openOrExit = async () => {
    try {
      db = await openDb();
    } catch (e) {
      console.error(e?.message ?? String(e));
      process.exit(1);
    }
  };
  // Manual mode opens the db first. Auto mode opens it after a successful listen.
  if (!auto) await openOrExit();
  const server = createDashboardServer({ db });
  server.on("error", (e) => {
    // Auto mode: another chat's server (or another program) holds the port. Stay quiet.
    if (auto && e.code === "EADDRINUSE") {
      isOurDashboard(port).then((ours) => {
        let holderIsAuto = false;
        try {
          holderIsAuto = Number.isInteger(JSON.parse(readFileSync(serverInfoPath(), "utf8"))?.pid);
        } catch {}
        // Foreign holder: busy. Our dashboard without server.json (manual): ours.
        if (!ours || !holderIsAuto) {
          try {
            mkdirSync(dashboardDir(), { recursive: true });
            const marker = { port, at: new Date().toISOString() };
            if (ours) marker.ours = true;
            writeFileSync(portBusyPath(), JSON.stringify(marker));
          } catch {}
        }
        process.exit(0);
      });
      return;
    }
    if (e.code === "EADDRINUSE") console.error(`Port ${port} is already in use. Try: --port <other>`);
    else console.error(`Server error: ${e.message}`);
    process.exit(1);
  });
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    server.close(() => {
      try {
        db.close();
      } catch {}
      process.exit(0);
    });
    server.closeAllConnections?.();
  };
  server.listen(port, "127.0.0.1", () => {
    if (auto) {
      openOrExit().then(() => server.setDb(db));
      writeServerInfo(server.address().port);
      try {
        unlinkSync(portBusyPath());
      } catch {}
      process.on("exit", removeServerInfo);
      // Stop when no chat holds a live lease.
      setInterval(() => {
        // Heartbeat: hooks treat a server.json older than 45s as dead.
        try {
          const now = new Date();
          utimesSync(serverInfoPath(), now, now);
        } catch {}
        if (liveLeaseCount({ prune: true }) === 0) shutdown();
      }, WATCHDOG_MS);
    } else {
      console.log(`Agents Crew dashboard: http://127.0.0.1:${server.address().port}/  (Ctrl+C to stop)`);
    }
  });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
