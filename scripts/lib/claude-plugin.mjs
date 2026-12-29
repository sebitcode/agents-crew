// Claude Code plugin helpers shared by `crew update`, `crew setup` and scripts/install.mjs. No dependencies.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { findOnPath } from "../hooks/lib.mjs";

export const SLUG = "agents-crew";
const SAFE = /^[A-Za-z0-9._@-]+$/;

const claudeDir = (env) => env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

export const claudeBin = () => process.env.AGENTS_CREW_CLAUDE_BIN || findOnPath("claude");

// Installed entry for this plugin: { key, installPath, version, scope } or null.
export function installedEntry(env = process.env) {
  try {
    const data = JSON.parse(readFileSync(join(claudeDir(env), "plugins", "installed_plugins.json"), "utf8"));
    for (const [key, list] of Object.entries(data?.plugins ?? {})) {
      if (!key.startsWith(`${SLUG}@`) || !Array.isArray(list) || !list.length) continue;
      const e = list.find((x) => x?.scope === "user") ?? list[0];
      return { key, installPath: e.installPath, version: e.version, scope: e.scope };
    }
  } catch {
    // No file: fall back to the path.
  }
  return null;
}

// cmd.exe by its full path: the child may run in a repo that brings its own.
export const systemCmd = (env) => env.ComSpec || env.COMSPEC || `${env.SystemRoot || env.SYSTEMROOT || "C:\\Windows"}\\System32\\cmd.exe`;

// Spawn plan for bin and args, no shell. A Windows .cmd/.bat needs cmd.exe: plain args go as they are,
// others are quoted, and text that cmd.exe would expand inside quotes is refused.
export function binPlan(bin, args, env = process.env, platform = process.platform) {
  // cmd.exe looks in the current folder before PATH: turn that lookup off, for the child's children too.
  const safe = platform === "win32" ? { env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" } } : {};
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(bin)) return { cmd: bin, argv: args, opts: { shell: false, ...safe } };
  if (bin.includes("%")) throw new Error(`cannot run ${bin}: cmd.exe expands "%" in a path. Move it to a folder without "%".`);
  const line = args.map((a) => {
    if (/^[A-Za-z0-9._@=:\\/-]+$/.test(a)) return a;
    if (/["%!\r\n]/.test(a)) throw new Error(`unsafe argument ${a}`);
    return `"${a}"`;
  });
  // /s strips the first and last quote of the line, so the whole line gets one extra pair (paths with spaces).
  return {
    cmd: systemCmd(env),
    argv: ["/d", "/s", "/c", `""${bin}" ${line.join(" ")}"`],
    opts: { shell: false, windowsVerbatimArguments: true, ...safe },
  };
}

// Runs bin with args and shows its output. A .cmd runs from the home folder.
export function runBin(bin, args) {
  const plan = binPlan(bin, args);
  const cwd = plan.cmd === bin ? undefined : homedir();
  return spawnSync(plan.cmd, plan.argv, { stdio: "inherit", cwd, ...plan.opts });
}

export const showCommand = (bin, args) => `$ ${basename(bin, process.platform === "win32" ? undefined : "")} ${args.join(" ")}`;

export function pluginId(market) {
  const id = market ? `${SLUG}@${market}` : SLUG;
  if (!SAFE.test(id)) throw new Error(`unsafe plugin id ${id}`);
  return id;
}

export function updateSteps(market) {
  const id = pluginId(market);
  const steps = [];
  if (market) steps.push(["plugin", "marketplace", "update", market]);
  steps.push(["plugin", "update", id]);
  return steps;
}

// Prints and runs each step; stops at the first failure. Returns true when all succeeded.
export function runSteps(bin, steps, { dry = false, log = console.log, run = "claude" } = {}) {
  for (const s of steps) {
    log(showCommand(bin, s));
    if (dry) continue;
    const res = runBin(bin, s);
    if (res.error || res.status !== 0) {
      log(`failed: ${run} ${s.join(" ")}${res.error ? ` (${res.error.message})` : ` (exit ${res.status})`}`);
      return false;
    }
  }
  return true;
}
