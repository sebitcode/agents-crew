// Claude Code plugin helpers shared by `crew update` and scripts/install.mjs. No dependencies.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { findOnPath } from "../hooks/lib.mjs";

export const SLUG = "agents-crew";
const SAFE = /^[A-Za-z0-9._@-]+$/;

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

export const claudeBin = () => process.env.AGENTS_CREW_CLAUDE_BIN || findOnPath("claude");

// Installed entry for this plugin: { key, installPath, version, scope } or null.
export function installedEntry() {
  try {
    const data = JSON.parse(readFileSync(join(claudeDir(), "plugins", "installed_plugins.json"), "utf8"));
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

// Runs bin with args, no shell. A Windows .cmd/.bat needs cmd.exe; all args here are validated safe text.
export function runBin(bin, args) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    // /s strips the first and last quote of the line, so the whole line gets one extra pair (paths with spaces).
    // cmd.exe looks in the current folder before PATH: run from the home folder and turn that lookup off.
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${bin}" ${args.join(" ")}"`], {
      stdio: "inherit",
      windowsVerbatimArguments: true,
      cwd: homedir(),
      env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" },
    });
  }
  return spawnSync(bin, args, { stdio: "inherit", shell: false });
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
