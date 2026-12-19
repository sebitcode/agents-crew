// Dashboard lifecycle for the hooks: one lease file per chat, one shared server.
// No dependencies. Every function fails soft and never waits on the server.
//
// Lease: <logDir>/dashboard/leases/s-<session_id> (empty file). Its mtime is the
// heartbeat. A lease is live when its mtime is less than 2h old.
// Server info: <logDir>/dashboard/server.json {pid, port, startedAt}.

import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { logDir } from "../hooks/lib.mjs";

export const LEASE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_PORT = 4319;

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(HERE, "server.mjs");

export const dashboardDir = () => join(logDir(), "dashboard");
export const leasesDir = () => join(dashboardDir(), "leases");
export const serverInfoPath = () => join(dashboardDir(), "server.json");
export const portBusyPath = () => join(dashboardDir(), "port-busy.json");
export const spawnPath = () => join(dashboardDir(), "spawn.json");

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

// Server info when its pid is alive and server.json was touched in the last 45s
// (the auto server refreshes it every watchdog tick), else null.
export function serverRunning() {
  try {
    const info = JSON.parse(readFileSync(serverInfoPath(), "utf8"));
    if (!Number.isInteger(info?.pid) || info.pid <= 0) return null;
    if (Date.now() - statSync(serverInfoPath()).mtimeMs >= SERVER_FRESH_MS) return null;
    process.kill(info.pid, 0);
    return info;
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

// { state: "running" | "starting" | "busy" | "off" | "unsupported", url }
export function ensureServer() {
  const port = configuredPort();
  const url = `http://127.0.0.1:${port}/`;
  try {
    const en = dashboardEnabled();
    if (!en.ok) return { state: en.state, url };
    const info = serverRunning();
    if (info) return { state: "running", url: `http://127.0.0.1:${info.port ?? port}/` };
    try {
      const busy = JSON.parse(readFileSync(portBusyPath(), "utf8"));
      if (busy?.port === port && Date.now() - Date.parse(busy.at) < BUSY_TTL_MS) {
        // ours: a manual `pnpm crew:ui` holds the port. Nothing to spawn.
        return { state: busy.ours === true ? "running" : "busy", url, port };
      }
    } catch {
      // No busy marker.
    }
    try {
      const last = JSON.parse(readFileSync(spawnPath(), "utf8"));
      if (Date.now() - Number(last?.lastSpawnAt) < SPAWN_THROTTLE_MS) return { state: "starting", url };
    } catch {
      // Never spawned.
    }
    const cwd = dashboardDir();
    try {
      mkdirSync(cwd, { recursive: true });
      writeFileSync(spawnPath(), JSON.stringify({ lastSpawnAt: Date.now() }));
    } catch {
      // Best effort.
    }
    const child = spawn(process.execPath, [SERVER_PATH, "--auto", "--port", String(port)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd,
    });
    child.on("error", () => {});
    child.unref();
    return { state: "starting", url };
  } catch {
    return { state: "starting", url };
  }
}
