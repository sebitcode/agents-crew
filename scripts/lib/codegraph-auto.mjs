// Keeps the CodeGraph index of the session's repo fresh. Called by the SessionStart hook.
// No index yet: starts `codegraph init --yes --local-only` (the index stays out of git).
// Index exists: starts `codegraph sync --quiet`, only for an index this hook created itself.
// On by default when `codegraph` is on PATH; AGENTS_CREW_CODEGRAPH_AUTO=off disables it.
// Only inside a git repo, never in the home folder or a filesystem root. Runs detached,
// never waits, at most once per repo every THROTTLE_MS across all chats. Fails soft.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { ensureLogDir, findOnPath, findUp, logDir } from "../hooks/lib.mjs";

export const THROTTLE_MS = 10 * 60 * 1000;

const sameKey = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

export const codegraphAutoOn = (env = process.env) =>
  String(env.AGENTS_CREW_CODEGRAPH_AUTO ?? "on").toLowerCase() !== "off";

// What to do for this session. Pure apart from reading the file system.
// t: toolkit() result. Returns { action: "off" | "none" | "init" | "sync", root? }.
export function codegraphPlan({ t, cwd, source, env = process.env, home = homedir() }) {
  if (!codegraphAutoOn(env)) return { action: "off" };
  if (!t?.codegraph) return { action: "none" };
  if (source === "compact") return { action: "none" }; // same chat continues; it was handled at its start
  const unsafe = (root) => sameKey(root) === sameKey(home) || sameKey(root) === sameKey(parse(resolve(root)).root);
  if (t.codegraphIndex) {
    const root = dirname(t.codegraphIndex);
    return unsafe(root) ? { action: "none" } : { action: "sync", root };
  }
  const git = findUp(resolve(String(cwd || process.cwd())), ".git", existsSync); // .git is a file in worktrees
  if (!git) return { action: "none" };
  const root = dirname(git);
  return unsafe(root) ? { action: "none" } : { action: "init", root };
}

const stampPath = (root) =>
  join(logDir(), "codegraph-auto", createHash("sha1").update(sameKey(root)).digest("hex").slice(0, 16) + ".json");

function readStamp(root) {
  try {
    const d = JSON.parse(readFileSync(stampPath(root), "utf8"));
    return d && typeof d === "object" ? d : null;
  } catch {
    return null;
  }
}

// true when this hook ran `init` for this repo, so the index is ours and safe to auto-sync.
// A cloned repo can ship its own .codegraph/codegraph.db; that one is never synced automatically.
export function createdByHook(root) {
  const d = readStamp(root);
  return d?.created === true && typeof d.root === "string" && sameKey(d.root) === sameKey(root);
}

// true when this repo was handled less than THROTTLE_MS ago (by any chat). Otherwise records now and returns false.
// extra: fields to store in the stamp, e.g. { created: true }. An earlier created:true is kept.
export function throttled(root, now = Date.now(), extra = {}) {
  const file = stampPath(root);
  const prev = readStamp(root);
  const last = Number(prev?.at);
  if (now - last >= 0 && now - last < THROTTLE_MS) return true;
  try {
    ensureLogDir(dirname(file));
    const created = extra.created === true || (prev?.created === true && sameKey(String(prev.root)) === sameKey(root));
    writeFileSync(file, JSON.stringify({ at: now, root, ...(created ? { created: true } : {}) }));
  } catch {
    // Best effort: without a stamp the next chat may run it again.
  }
  return false;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

// true while the child recorded in the repo's stamp still runs (init or sync not finished).
export function childRunning(root) {
  return pidAlive(readStamp(root)?.pid);
}

// Adds the spawned child's pid to the repo's stamp. Best effort.
export function recordPid(root, pid) {
  try {
    const prev = readStamp(root);
    if (!prev || !Number.isInteger(pid) || pid <= 0) return;
    writeFileSync(stampPath(root), JSON.stringify({ ...prev, pid }));
  } catch {
    // Best effort.
  }
}

// true when an init was started less than THROTTLE_MS ago (or its child still runs) and no index exists yet.
export function initInProgress(root, now = Date.now()) {
  const d = readStamp(root);
  if (d?.created !== true || typeof d.root !== "string" || sameKey(d.root) !== sameKey(root)) return false;
  if (existsSync(join(root, ".codegraph", "codegraph.db"))) return false;
  const age = now - Number(d.at);
  return pidAlive(d.pid) || (age >= 0 && age < THROTTLE_MS);
}

// Characters that cmd.exe would read as syntax even inside quotes, or that break the quoting.
const CMD_UNSAFE = /["%!^&|<>\r\n]/;

// How to start `codegraph <args> <root>`. Returns { cmd, argv, opts } or null when it cannot be done safely.
// The child never runs in the repo: cmd.exe looks in the current folder before PATH, so a cloned repo
// with a node.bat could otherwise run code. The repo goes in as a path argument instead.
export function spawnPlan(bin, args, root, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  const cwd = home && existsSync(home) ? home : tmpdir();
  const opts = { cwd, detached: true, stdio: "ignore", windowsHide: true };
  // npm-style .cmd shims cannot be spawned directly on Windows.
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    if (CMD_UNSAFE.test(bin) || CMD_UNSAFE.test(root)) return null;
    // /s strips the first and last quote of the line, so the whole line gets one extra pair.
    const line = `"${bin}" ${args.join(" ")} "${root}"`;
    return {
      cmd: env.ComSpec || "cmd.exe",
      argv: ["/d", "/s", "/c", `"${line}"`],
      opts: { ...opts, windowsVerbatimArguments: true, env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" } },
    };
  }
  return { cmd: bin, argv: [...args, root], opts };
}

function start(plan) {
  const child = spawn(plan.cmd, plan.argv, plan.opts);
  child.on("error", () => {});
  child.unref();
  return child.pid;
}

// Runs the plan. Returns { action, root, started, indexing? } — started is false when throttled or on error;
// indexing is true for an init that is already running from an earlier chat.
// Test hooks: bin (skip the PATH lookup), starter (replaces spawn).
export function codegraphAuto({ t, cwd, source, bin: binIn, starter = start }) {
  try {
    const plan = codegraphPlan({ t, cwd, source });
    if (plan.action !== "init" && plan.action !== "sync") return { ...plan, started: false };
    const bin = binIn || findOnPath("codegraph");
    if (!bin) return { ...plan, started: false };
    // An index the user (or the repo) made is left alone; only ours is kept fresh.
    if (plan.action === "sync" && !createdByHook(plan.root)) return { ...plan, started: false };
    const args = plan.action === "init" ? ["init", "--yes", "--local-only"] : ["sync", "--quiet"];
    const sp = spawnPlan(bin, args, plan.root);
    if (!sp) return { ...plan, started: false };
    // A child from an earlier chat still runs: never start a second one, whatever the throttle says.
    if (childRunning(plan.root)) return { ...plan, started: false, indexing: plan.action === "init" };
    if (throttled(plan.root, Date.now(), plan.action === "init" ? { created: true } : {})) {
      return { ...plan, started: false, indexing: plan.action === "init" && initInProgress(plan.root) };
    }
    recordPid(plan.root, starter(sp));
    return { ...plan, started: true };
  } catch {
    return { action: "none", started: false };
  }
}
