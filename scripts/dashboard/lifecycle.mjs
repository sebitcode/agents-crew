// Dashboard lifecycle for the hooks: one lease file per chat, one shared server.
// No dependencies. Every function fails soft and never waits on the server.
//
// Lease: <logDir>/dashboard/leases/s-<session_id> (empty file). Its mtime is the
// heartbeat. A lease is live when its mtime is less than 2h old.
// Server info: <logDir>/dashboard/server.json {pid, port, startedAt, auto, token, version} (auto server),
// <logDir>/dashboard/server-manual.json (same shape, manual server). Mode 0600: token guards writes.

import { spawn } from "node:child_process";
import { get as httpGet, request as httpRequest } from "node:http";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, logDir } from "../hooks/lib.mjs";
import { cmpVersion } from "../lib/launcher.mjs";

export const LEASE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_PORT = 4319;

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(HERE, "server.mjs");

// This plugin's version; undefined when unreadable, and then it never replaces a server.
export const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
})();

export const dashboardDir = () => join(logDir(), "dashboard");
export const leasesDir = () => join(dashboardDir(), "leases");
export const serverInfoPath = () => join(dashboardDir(), "server.json");
export const manualServerInfoPath = () => join(dashboardDir(), "server-manual.json");
export const portBusyPath = () => join(dashboardDir(), "port-busy.json");
export const spawnPath = () => join(dashboardDir(), "spawn.json");
// stderr of the last server start, so that a crash at start leaves a trace.
export const stderrPath = () => join(dashboardDir(), "server-stderr.log");
export const takeoverFailedPath = () => join(dashboardDir(), "takeover-failed.json");

export const BUSY_TTL_MS = 10 * 60 * 1000;
export const SPAWN_THROTTLE_MS = 20 * 1000;

function leaseName(sessionId) {
  const name = String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100);
  return name ? "s-" + name : null; // prefix: ids like "con" or "nul" are reserved on Windows
}

// { ok, state } where state is "off" | "unsupported" | "on". Writes nothing.
export function dashboardEnabled() {
  if (String(process.env.AGENTS_CREW_UI ?? "on").toLowerCase() === "off") return { ok: false, state: "off" };
  if (!nodeSupportsSqlite()) return { ok: false, state: "unsupported" };
  return { ok: true, state: "on" };
}

// Creates the lease or refreshes its mtime. True only when a lease was written.
export function touchLease(sessionId) {
  try {
    if (!dashboardEnabled().ok) return false;
    const name = leaseName(sessionId);
    if (!name) return false;
    const dir = leasesDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    const now = new Date();
    try {
      utimesSync(file, now, now);
    } catch {
      writeFileSync(file, "");
    }
    return true;
  } catch {
    return false;
  }
}

export function removeLease(sessionId) {
  try {
    const name = leaseName(sessionId);
    if (!name) return;
    unlinkSync(join(leasesDir(), name));
  } catch {
    // Already gone.
  }
}

// Number of live leases. With prune, also deletes expired lease files.
export function liveLeaseCount({ prune = false, now = Date.now() } = {}) {
  let live = 0;
  try {
    const dir = leasesDir();
    for (const name of readdirSync(dir)) {
      try {
        const file = join(dir, name);
        if (now - statSync(file).mtimeMs < LEASE_TTL_MS) live++;
        else if (prune) unlinkSync(file);
      } catch {
        // Skip unreadable entry.
      }
    }
  } catch {
    // No leases dir: zero.
  }
  return live;
}

export const SERVER_FRESH_MS = 45 * 1000;

// Server info (server.json, else server-manual.json) when its pid is alive and the file was touched in the last 45s
// (the auto server refreshes it every watchdog tick), else null.
export function serverRunning() {
  return freshInfo(serverInfoPath()) ?? freshInfo(manualServerInfoPath());
}

// The port goes into URLs, also in the chat's context: a number in range, or none.
function checkPort(info) {
  if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535) delete info.port;
  return info;
}

function freshInfo(path) {
  try {
    const info = JSON.parse(readFileSync(path, "utf8"));
    if (!Number.isInteger(info?.pid) || info.pid <= 0) return null;
    if (Date.now() - statSync(path).mtimeMs >= SERVER_FRESH_MS) return null;
    process.kill(info.pid, 0);
    return checkPort(info);
  } catch {
    return null;
  }
}

export function configuredPort() {
  const n = Number(process.env.AGENTS_CREW_UI_PORT);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

function nodeSupportsSqlite() {
  const [major, minor] = String(process.versions.node).split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

// An auto server that is strictly older than this plugin. No version (0.5.1 and before) counts as older.
export const isOutdated = (info) => info?.auto === true && cmpVersion(VERSION, info.version) > 0;

function takeoverFailedRecently(pid) {
  try {
    const failed = JSON.parse(readFileSync(takeoverFailedPath(), "utf8"));
    return failed?.pid === pid && Date.now() - Date.parse(failed.at) < BUSY_TTL_MS;
  } catch {
    return false;
  }
}

function markTakeoverFailed(pid) {
  try {
    writeFileSync(takeoverFailedPath(), JSON.stringify({ pid, at: new Date().toISOString() }));
  } catch {
    // Without the marker the next hook retries, at the spawn throttle.
  }
}

// Run by a starting auto server before it listens: stops the older auto server on its port.
// prepare runs first, only when there is one to replace: if it throws, the old server stays and this throws.
// On failure the old server stays, and ensureServer() leaves it alone for BUSY_TTL_MS.
export async function replaceOutdated(port, prepare) {
  const match = (info) => isOutdated(info) && info.port === port;
  const old = readServerInfo();
  if (!old || !match(old)) return;
  try {
    await prepare();
  } catch (e) {
    markTakeoverFailed(old.pid);
    throw e;
  }
  try {
    const res = await stopServer({ match });
    if (!res.stopped && res.pid && pidAlive(res.pid)) markTakeoverFailed(res.pid);
  } catch {
    // The listen that follows finds the port taken and exits quietly.
  }
}

// { state: "running" | "starting" | "busy" | "off" | "unsupported", url }
export function ensureServer() {
  const port = configuredPort();
  const url = `http://127.0.0.1:${port}/`;
  try {
    const en = dashboardEnabled();
    if (!en.ok) return { state: en.state, url };
    const info = serverRunning();
    const running = info && { state: "running", url: `http://127.0.0.1:${info.port ?? port}/` };
    // An older auto server still counts as running: the new one spawned below takes over its port.
    const old = freshInfo(serverInfoPath());
    const replace = isOutdated(old) && Number.isInteger(old.port) && !takeoverFailedRecently(old.pid);
    if (running && !replace) return running;
    try {
      const busy = JSON.parse(readFileSync(portBusyPath(), "utf8"));
      if (!replace && busy?.port === port && Date.now() - Date.parse(busy.at) < BUSY_TTL_MS) {
        // ours: a manual `pnpm crew:ui` holds the port. Nothing to spawn.
        return { state: busy.ours === true ? "running" : "busy", url, port };
      }
    } catch {
      // No busy marker.
    }
    try {
      const last = JSON.parse(readFileSync(spawnPath(), "utf8"));
      if (Date.now() - Number(last?.lastSpawnAt) < SPAWN_THROTTLE_MS) return running || { state: "starting", url };
    } catch {
      // Never spawned.
    }
    try {
      mkdirSync(dashboardDir(), { recursive: true });
      writeFileSync(spawnPath(), JSON.stringify({ lastSpawnAt: Date.now() }));
    } catch {
      // Best effort.
    }
    spawnServer(["--auto", "--port", String(replace ? old.port : port)]);
    return running || { state: "starting", url };
  } catch {
    return { state: "starting", url };
  }
}

function spawnServer(args) {
  const cwd = dashboardDir();
  try {
    mkdirSync(cwd, { recursive: true });
  } catch {
    // spawn reports it.
  }
  let fd;
  try {
    fd = openSync(stderrPath(), "w", 0o600);
  } catch {
    // No trace then.
  }
  const child = spawn(process.execPath, [SERVER_PATH, ...args], {
    detached: true,
    stdio: ["ignore", "ignore", fd ?? "ignore"],
    windowsHide: true,
    cwd,
  });
  if (fd !== undefined) closeSync(fd);
  child.on("error", () => {});
  child.unref();
  return child;
}

// true when the last start wrote more to stderr than Node's own warnings.
export function startErrors() {
  try {
    return readFileSync(stderrPath(), "utf8")
      .split("\n")
      .some((l) => l.trim() && !/^\(node:\d+\) \w*Warning: |^\(Use `node --trace-/.test(l));
  } catch {
    return false;
  }
}

const seeStderr = () => (startErrors() ? `; see ${stderrPath()}` : "");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM"; // exists, owned by someone else
  }
}

// Whether pid is a live process of this user: only then may its recorded token be sent. EPERM is another
// user's process, and anyone can repeat a leftover pid in /api/health.
export function ownPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readInfoFile(path) {
  try {
    const info = JSON.parse(readFileSync(path, "utf8"));
    if (!info || typeof info !== "object" || Array.isArray(info)) return null;
    return checkPort(info);
  } catch {
    return null;
  }
}

// { info, path } for the auto server's file, else the manual one; null when neither parses.
function findServerInfo(match = () => true) {
  for (const path of [serverInfoPath(), manualServerInfoPath()]) {
    const info = readInfoFile(path);
    if (info && match(info)) return { info, path };
  }
  return null;
}

// Parsed server.json (auto) or server-manual.json (manual), or null. Never throws.
// Holds the write token: do not print it.
export function readServerInfo(match) {
  return findServerInfo(match)?.info ?? null;
}

function removeInfoIfPid(path, pid) {
  try {
    if (readInfoFile(path)?.pid === pid) unlinkSync(path);
  } catch {
    // Gone already.
  }
}

// GET /api/health on 127.0.0.1:<port>. Parsed body when it is our dashboard, else null.
export function probeHealth(port, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    try {
      const req = httpGet({ host: "127.0.0.1", port, path: "/api/health", timeout: timeoutMs }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          body += c;
          if (body.length > 4096) req.destroy();
        });
        res.on("end", () => {
          try {
            const j = JSON.parse(body);
            resolve(res.statusCode === 200 && j?.app === "agents-crew-dashboard" && Number.isInteger(j.pid) ? j : null);
          } catch {
            resolve(null);
          }
        });
        res.on("error", () => resolve(null));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function postShutdown(port, token, timeoutMs = 2000) {
  return new Promise((resolve) => {
    try {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: "/api/shutdown", method: "POST", timeout: timeoutMs, headers: { "X-Crew-Token": String(token ?? "") } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode === 200));
          res.on("error", () => resolve(false));
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
      req.end();
    } catch {
      resolve(false);
    }
  });
}

async function waitGone(pid, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (!pidAlive(pid)) return true;
    await sleep(100);
  }
  return !pidAlive(pid);
}

// Stops the dashboard named in server.json / server-manual.json.
// Kills only a pid that our dashboard's /api/health confirms on the recorded port.
// match: stop only a server whose info passes it. kill: false only asks it to shut down: what /api/health
// says can be faked with a leftover info file and a reused pid, so the forced kill needs an explicit stop.
// { stopped, pid, reason? }
export async function stopServer({ timeoutMs = 5000, match, kill = true } = {}) {
  const found = findServerInfo(match);
  if (!found) return { stopped: false, pid: null, reason: "not running" };
  const { info, path } = found;
  const pid = info.pid;
  const port = info.port;
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { stopped: false, pid: null, reason: "server info is invalid" };
  }
  if (!pidAlive(pid)) {
    removeInfoIfPid(path, pid);
    return { stopped: false, pid, reason: "not running" };
  }
  if (!ownPid(pid)) return { stopped: false, pid, reason: `pid ${pid} belongs to another user` };
  const health = await probeHealth(port);
  if (!health) return { stopped: false, pid, reason: `no dashboard answers on port ${port}` };
  if (health.pid !== pid) return { stopped: false, pid, reason: `port ${port} is served by pid ${health.pid}, not ${pid}` };
  await postShutdown(port, info.token);
  let gone = await waitGone(pid, timeoutMs);
  if (!gone && kill) {
    try {
      process.kill(pid);
    } catch {
      // Exited meanwhile, or not ours to kill.
    }
    gone = await waitGone(pid, 3000);
  }
  if (gone || kill) removeInfoIfPid(path, pid); // a server left running keeps its key
  return gone ? { stopped: true, pid } : { stopped: false, pid, reason: "process did not exit" };
}

// Starts a manual-mode dashboard (no --auto: it does not exit with the last chat), or with auto: true
// an auto one.
// { state: "running" | "failed" | "unsupported", url, pid, reason? }
export async function startServer({ port = configuredPort(), timeoutMs = 20000, auto = false } = {}) {
  const url = `http://127.0.0.1:${port}/`;
  if (!nodeSupportsSqlite()) return { state: "unsupported", url, pid: null, reason: "needs Node 22.13+" };
  const before = await probeHealth(port);
  if (before) return { state: "running", url, pid: before.pid };
  let exited = false;
  const child = spawnServer([...(auto ? ["--auto"] : []), "--port", String(port)]);
  child.on("exit", () => {
    exited = true;
  });
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const h = await probeHealth(port, { timeoutMs: 3000 });
    if (h) return { state: "running", url, pid: h.pid };
    if (exited) return { state: "failed", url, pid: null, reason: `server exited; port ${port} may be in use${seeStderr()}` };
    await sleep(150);
  }
  return { state: "failed", url, pid: child.pid ?? null, reason: `server did not answer in time${seeStderr()}` };
}
