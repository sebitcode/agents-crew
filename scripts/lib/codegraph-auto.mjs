// Keeps the CodeGraph index of the session's repo fresh. Called by the SessionStart hook.
// No index yet: starts `codegraph init --yes --local-only` (the index stays out of git).
// Index exists: starts `codegraph sync --quiet`, only for an index this hook created itself.
// On by default when `codegraph` is on PATH; AGENTS_CREW_CODEGRAPH_AUTO=off disables it.
// Only inside a git repo, never in the home folder or a filesystem root. Runs detached,
// never waits, at most once per repo every THROTTLE_MS across all chats. Fails soft.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureLogDir, findOnPath, gitRoot, logDir, unsafeRoot } from "../hooks/lib.mjs";
import { systemCmd } from "./claude-plugin.mjs";
import { accountHome, codegraphDir, codegraphProblem, gitDir, gitSafeEnv, guardedRoot, inside, present, safePathEnv } from "./safety.mjs";

export const THROTTLE_MS = 10 * 60 * 1000;
// The longest one `codegraph` call of `crew init` may take.
export const INIT_TIMEOUT = 600_000;

export const sameKey = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

export const codegraphAutoOn = (env = process.env) =>
  String(env.AGENTS_CREW_CODEGRAPH_AUTO ?? "on").toLowerCase() !== "off";

function badGit(root) {
  try {
    const at = lstatSync(join(root, ".git"));
    if (at.isSymbolicLink()) return true;
    if (!at.isFile()) return false;
  } catch {
    return false; // no .git here
  }
  try {
    gitDir(root);
    return false;
  } catch {
    return true;
  }
}

// What to do for this session. Pure apart from reading the file system.
// t: toolkit() result. Returns { action: "off" | "none" | "init" | "sync", root? }.
export function codegraphPlan({ t, cwd, source, env = process.env, home = accountHome() }) {
  if (!codegraphAutoOn(env)) return { action: "off" };
  if (!t?.codegraph) return { action: "none" };
  if (source === "compact") return { action: "none" }; // same chat continues; it was handled at its start
  // A .codegraph that a clone could use against the user (link, embedded git repo) is left alone.
  // So is a .git that is a link or names another machine: git would follow it.
  const refused = (root) => unsafeRoot(root, home) || badGit(root) || codegraphProblem(root) !== null;
  if (t.codegraphIndex) {
    const root = dirname(t.codegraphIndex);
    return refused(root) ? { action: "none" } : { action: "sync", root };
  }
  const root = gitRoot(cwd);
  return !root || refused(root) ? { action: "none" } : { action: "init", root };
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

// The record is keyed by path. A random id inside the repo's git folder, which no clone can bring,
// tells this checkout from another one at the same path.
const idFile = (root) => join(gitDir(root), "agents-crew-id");

function readId(root) {
  try {
    const file = idFile(root);
    return (lstatSync(file).isFile() && readFileSync(file, "utf8").trim()) || null;
  } catch {
    return null;
  }
}

export function ensureId(root) {
  try {
    // Even an exclusive create follows a link on Windows, so look first.
    const file = idFile(root);
    if (!present(file)) writeFileSync(file, `${randomUUID()}\n`, { flag: "wx" });
  } catch {
    // It exists already, or the git folder cannot be written.
  }
  return readId(root);
}

// A record from an earlier version has no id. It still counts, so current users keep their synced index,
// unless the repo's .git is newer than the record: then this is another clone. The next write adds the id.
function clonedSince(root, at) {
  try {
    return statSync(join(root, ".git")).birthtimeMs > at + 1000;
  } catch {
    return false;
  }
}

// true when this hook ran `init` for this repo, so the index is ours and safe to auto-sync.
// A cloned repo can ship its own .codegraph/codegraph.db; that one is never synced automatically.
export function createdByHook(root) {
  const d = readStamp(root);
  if (d?.created !== true || typeof d.root !== "string" || sameKey(d.root) !== sameKey(root)) return false;
  return typeof d.id === "string" ? d.id === readId(root) : !clonedSince(root, Number(d.at));
}

// The record of an index that the user had us create (`crew init`). `at: 0` keeps it from reading as
// "started moments ago"; a run is alive only while its pid is.
function writeOwn(root, fields) {
  try {
    const file = stampPath(root);
    ensureLogDir(dirname(file));
    const id = ensureId(root);
    writeFileSync(file, JSON.stringify({ at: 0, root, created: true, ...(id ? { id } : {}), ...fields }));
  } catch {
    // Best effort: without a stamp the index is not synced automatically.
  }
}

// Before and during `crew init` (pid), and after a run that did not finish (no pid). Never auto-synced.
export const markPending = (root, pid) => writeOwn(root, { pending: true, ...(pid ? { pid, since: Date.now() } : {}) });

// After a successful run: later chats keep the index synced.
export const markCreated = (root) => writeOwn(root, {});

// null, or { running } for an index of ours whose `crew init` run has not succeeded.
export function pendingIndex(root) {
  if (!createdByHook(root)) return null;
  const d = readStamp(root);
  return d.pending === true ? { running: childRunning(root) } : null;
}

// Why a repo was skipped, for the next session start. The text reaches the model and the key name comes
// from the repo: only fixed words and a plain key.
export function refusalText(problem) {
  const key = /local setting (.*) could run a program$/s.exec(problem)?.[1];
  if (key !== undefined) return /^[A-Za-z0-9._-]+$/.test(key) ? `local git setting ${key.slice(0, 60)}` : "a local git setting";
  if (/in the repo would run in place of (git|tar)$/.test(problem)) return "a program in the repo";
  return /post-index-change/.test(problem) ? "a git hook in the repo" : "the git config could not be checked";
}
const REFUSAL = /^(local git setting [A-Za-z0-9._-]{1,60}|a local git setting|a git hook in the repo|a program in the repo|the git config could not be checked)$/;

export function refusal(root) {
  const text = readStamp(root)?.refused;
  return typeof text === "string" && REFUSAL.test(text) ? text : null;
}

function writeStamp(root, data) {
  try {
    writeFileSync(stampPath(root), JSON.stringify(data));
  } catch {
    // Best effort.
  }
}

// The hook's check refused the repo. Before `init` nothing there is ours; an index we made earlier stays
// ours. The time keeps the throttle.
export function markRefused(root, problem, action, now = Date.now()) {
  const kept = action === "sync" ? readStamp(root) : null;
  writeStamp(root, { at: now, root, ...kept, refused: refusalText(problem) });
}

export function clearRefused(root) {
  const { refused, ...rest } = readStamp(root) ?? {};
  if (refused !== undefined) writeStamp(root, rest);
}

// The hook's background `init` or `sync` ended with an error. The next run's record replaces it.
export function markFailed(root, code) {
  const prev = readStamp(root);
  if (prev) writeStamp(root, { ...prev, failed: Number.isInteger(code) ? code : -1 });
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
    const created = extra.created === true || createdByHook(root);
    const id = created ? ensureId(root) : null;
    // With no index file there is nothing unfinished left: the hook's own init starts over.
    const pending = created && prev?.pending === true && existsSync(join(root, codegraphDir(), "codegraph.db"));
    writeFileSync(file, JSON.stringify({ at: now, root, ...(created ? { created: true } : {}), ...(id ? { id } : {}), ...(pending ? { pending: true } : {}), ...(prev?.refused ? { refused: prev.refused } : {}) }));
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
  const d = readStamp(root);
  // A `crew init` call cannot outlive its timeout: an older pid belongs to another program by now.
  if (d?.pending === true && d.pid && !(Date.now() - d.since <= INIT_TIMEOUT + 10_000)) return false;
  return pidAlive(d?.pid);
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
  if (!createdByHook(root)) return false;
  if (existsSync(join(root, codegraphDir(), "codegraph.db"))) return false;
  const age = now - Number(d.at);
  return childRunning(root) || (d.failed === undefined && age >= 0 && age < THROTTLE_MS);
}

// true while the hook's background `init` of this repo runs and has written no index file yet.
export function hookIndexing(root) {
  if (!createdByHook(root)) return false;
  const { pid } = readStamp(root);
  // A recorded child decides; without one it may still be starting.
  if (!Number.isInteger(pid)) return initInProgress(root);
  return childRunning(root) && !existsSync(join(root, codegraphDir(), "codegraph.db"));
}

// Characters that cmd.exe would read as syntax even inside quotes, or that break the quoting.
const CMD_UNSAFE = /["%!^&|<>\r\n]/;

// How to start `codegraph <args> <root>`. Returns { cmd, argv, opts } or null when it cannot be done safely.
// The child never runs in the repo: cmd.exe looks in the current folder before PATH, so a cloned repo
// with a node.bat could otherwise run code. The repo goes in as a path argument instead.
export function spawnPlan(bin, args, root, { platform = process.platform, env = process.env, home = accountHome() } = {}) {
  const cwd = home && existsSync(home) ? home : tmpdir();
  // git settings and, on Windows, no program lookup in the current folder, for CodeGraph's own children.
  const childEnv = gitSafeEnv(env, platform, { root: guardedRoot(root, home) });
  if (platform === "win32") childEnv.NoDefaultCurrentDirectoryInExePath = "1";
  const opts = { cwd, detached: true, stdio: "ignore", windowsHide: true, env: childEnv };
  // npm-style .cmd shims cannot be spawned directly on Windows.
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    if (CMD_UNSAFE.test(bin) || CMD_UNSAFE.test(root)) return null;
    // /s strips the first and last quote of the line, so the whole line gets one extra pair.
    const line = `"${bin}" ${args.join(" ")} "${root}"`;
    return {
      cmd: systemCmd(env),
      argv: ["/d", "/s", "/c", `"${line}"`],
      opts: { ...opts, windowsVerbatimArguments: true },
    };
  }
  return { cmd: bin, argv: [...args, root], opts };
}

// The detached child's arguments: it checks the repo's git config, then runs the planned command.
export const childArgs = ({ cmd, argv, opts, root, action }) => [
  fileURLToPath(new URL("./index-child.mjs", import.meta.url)),
  Buffer.from(JSON.stringify({ cmd, argv, verbatim: opts.windowsVerbatimArguments === true, root, action })).toString("base64url"),
];

function start(plan) {
  const { windowsVerbatimArguments, ...opts } = plan.opts;
  const child = spawn(process.execPath, childArgs(plan), opts);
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
    // Looked up without what the repo could fill, so that a real one later on PATH is still found.
    const env = { ...process.env };
    safePathEnv(env, process.platform, { root: guardedRoot(plan.root) });
    const bin = binIn || findOnPath("codegraph", env);
    // Never a program that the repo brought, or one found through a relative PATH entry.
    if (!bin || !isAbsolute(bin) || inside(plan.root, bin)) return { ...plan, started: false };
    // An index the user (or the repo) made is left alone; only ours is kept fresh.
    // Nor an unfinished one: `crew init` has to complete it first.
    if (plan.action === "sync" && (!createdByHook(plan.root) || pendingIndex(plan.root))) return { ...plan, started: false };
    const args = plan.action === "init" ? ["init", "--yes", "--local-only"] : ["sync", "--quiet"];
    const sp = spawnPlan(bin, args, plan.root);
    if (!sp) return { ...plan, started: false };
    // What the last check found. It stays until a check passes.
    const why = refusal(plan.root);
    const refused = why ? { refused: why } : {};
    // Read before throttled() starts a new record.
    const last = readStamp(plan.root)?.failed;
    if (Number.isInteger(last)) refused.failed = last;
    // A child from an earlier chat still runs: never start a second one, whatever the throttle says.
    if (childRunning(plan.root)) return { ...plan, ...refused, started: false, indexing: plan.action === "init" };
    if (throttled(plan.root, Date.now(), plan.action === "init" ? { created: true } : {})) {
      return { ...plan, ...refused, started: false, indexing: plan.action === "init" && initInProgress(plan.root) };
    }
    recordPid(plan.root, starter({ ...sp, root: plan.root, action: plan.action }));
    return { ...plan, ...refused, started: true };
  } catch {
    return { action: "none", started: false };
  }
}
