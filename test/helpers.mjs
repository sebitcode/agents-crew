// Shared test helpers. No dependencies.
import "./account-home.mjs"; // first: a temp home folder for this run and its children
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

export const HOOKS = join(REPO, "scripts", "hooks");
export const repoUrl = (rel) => pathToFileURL(join(REPO, rel)).href;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// node:sqlite exists from Node 22.13 without a flag. Probe by importing.
export async function sqliteAvailable() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) return false;
  try {
    await import("node:sqlite");
    return true;
  } catch {
    return false;
  }
}

export function tempDir(prefix = "crew-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function rmTemp(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows may hold a handle briefly; the temp dir is disposable.
  }
}

// Env for a child process: no inherited AGENTS_CREW_* settings, dashboard off by default.
export function crewEnv(logDir, extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("AGENTS_CREW_")) delete env[k];
  env.AGENTS_CREW_UI = "off";
  // Never let an installer run edit the real user PATH: a temp HOME does not sandbox the Windows registry.
  env.AGENTS_CREW_NO_PATH = "1";
  // Never let a hook run the real caveman-blocks on a test repo, or on this one.
  env.AGENTS_CREW_BLOCKS_AUTO = "off";
  env.AGENTS_CREW_LOG_DIR = logDir;
  Object.assign(env, extra);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return env;
}

// Runs a hook script with JSON on stdin. Returns { status, stdout, stderr, json, ms }.
export function runHook(name, input, env) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(HOOKS, name)], {
    input: JSON.stringify(input ?? {}),
    env,
    encoding: "utf8",
    timeout: 20000,
  });
  let json = null;
  try {
    json = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  } catch {
    json = undefined; // not a single JSON object
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json, ms: Date.now() - t0 };
}

// Async node child (for concurrency tests). Resolves { code, stdout, stderr }.
export function runNode(args, { env, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

export const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A port the OS hands out: a random number can fall in a range Windows reserves (EACCES).
export const randomPort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
