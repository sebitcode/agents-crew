// Runs `caveman-blocks init` in the session's repo. Called by the SessionStart hook.
// The files it writes (.blocks/, AGENTS.md, CLAUDE.md) are meant for git; nothing is committed.
// On by default when the binary exists; AGENTS_CREW_BLOCKS_AUTO=off disables it.
// Once per checkout, only at the root of a git repo with a real .git folder and no .blocks,
// never in the home folder or a filesystem root, never in CI or with AGENTS_CREW_MODE=off. Fails soft.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { ensureLogDir, findOnPath, gitRoot, logDir, unsafeRoot } from "../hooks/lib.mjs";
import { ensureId, sameKey } from "./codegraph-auto.mjs";
import { accountHome, blocksProblem, gitSafeEnv, guardedRoot, inside, shown } from "./safety.mjs";

export const TIMEOUT_MS = 3000;
const FILES = [".blocks/config.toml", ".blocks/INDEX.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md"];

export const blocksAutoOn = (env = process.env) =>
  String(env.AGENTS_CREW_BLOCKS_AUTO ?? "on").toLowerCase() !== "off";

const inCi = (env) => !["", "0", "false", "no", "off"].includes(String(env.CI ?? "").trim().toLowerCase());

// lstat: a dangling link is an entry too.
const entry = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

// A link is not listed: its target is.
const read = (path) => {
  try {
    if (!entry(path)?.isFile()) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

// The environment of the child: no PATH entry that is relative or inside the repo.
function childEnv(root, env, home, platform) {
  const out = gitSafeEnv(env, platform, { root: guardedRoot(root, home) });
  // git and other helpers of the tool must not be looked up in the repo.
  if (platform === "win32") out.NoDefaultCurrentDirectoryInExePath = "1";
  return out;
}

function findBin(env, home) {
  // .exe only: a .cmd or .bat shim on PATH must not hide the program.
  const onPath = findOnPath("caveman-blocks", { ...env, PATH: env.PATH ?? env.Path, PATHEXT: ".exe" });
  if (onPath) return onPath;
  const file = join(home, ".caveman", "bin", process.platform === "win32" ? "caveman-blocks.exe" : "caveman-blocks");
  return existsSync(file) ? file : null;
}

// false when this checkout was tried before. Throws when the record cannot be written.
function record(root) {
  const id = ensureId(root);
  if (!id) throw new Error("no checkout id");
  const key = createHash("sha1").update(`${sameKey(root)}\n${id}`).digest("hex").slice(0, 16);
  const file = join(logDir(), "blocks-auto", `${key}.json`);
  ensureLogDir(dirname(file));
  try {
    writeFileSync(file, JSON.stringify({ at: Date.now(), root }), { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
}

const runInit = (bin, root, env) =>
  spawnSync(bin, ["init"], { cwd: root, env, timeout: TIMEOUT_MS, windowsHide: true, stdio: "ignore" });

// Returns { action: "off" | "none" | "refused" | "failed" | "done", root?, reason?, files? }.
// files: [{ file, created }] that the run wrote, also when it failed.
// Test hooks: bin (skip the lookup), runner (replaces spawnSync).
export function blocksAuto({ cwd, source, env = process.env, home = accountHome(), bin: binIn, runner = runInit }) {
  let root;
  try {
    if (!blocksAutoOn(env) || String(env.AGENTS_CREW_MODE ?? "").toLowerCase() === "off") return { action: "off" };
    const none = { action: "none" };
    if (source === "compact" || inCi(env)) return none;
    root = gitRoot(cwd);
    if (!root || unsafeRoot(root, home)) return none;
    // A linked worktree or submodule has a .git file.
    if (!entry(join(root, ".git"))?.isDirectory() || entry(join(root, ".blocks"))) return none;
    const run = childEnv(root, env, home, process.platform);
    const bin = binIn ?? findBin(run, home);
    // Never a program that the repo brought, or one found through a relative PATH entry.
    // A .cmd or .bat would need a shell.
    if (!bin || !isAbsolute(bin) || inside(root, bin) || /\.(cmd|bat)$/i.test(bin)) return none;
    const refused = (reason) => ({ action: "refused", root, reason: shown(reason) });
    const problem = blocksProblem(root);
    if (problem) return refused(problem);
    try {
      if (!record(root)) return none;
    } catch {
      return refused("the record of this run cannot be written");
    }
    const before = FILES.map((file) => read(join(root, file)));
    const res = runner(bin, root, run);
    const files = FILES.flatMap((file, i) => {
      const now = read(join(root, file));
      return now === null || now === before[i] ? [] : [{ file, created: before[i] === null }];
    });
    if (!res.error && res.status === 0) return { action: "done", root, files };
    const reason = res.error?.code === "ETIMEDOUT" ? "timed out" : (res.error?.code ?? `exit code ${res.status}`);
    return { action: "failed", root, files, reason: shown(reason) };
  } catch {
    return { action: "none" };
  }
}
