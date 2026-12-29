// crew update: update the plugin for Claude Code, refresh the launcher, reinstall OpenCode, hint Codex.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { ROOT, crewBinDir, findOnPath } from "../hooks/lib.mjs";
import { SLUG, claudeBin, installedEntry, runSteps, updateSteps } from "../lib/claude-plugin.mjs";
import { ensureLauncher } from "../lib/launcher.mjs";
import { readInstallTargets } from "../install-opencode.mjs";
import { out, parseArgs, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew update [--dry-run]

Updates the agents-crew plugin in Claude Code (marketplace refresh + plugin update),
refreshes the crew launcher, reinstalls OpenCode targets and prints the Codex step.
  --dry-run   print the commands without running them`;

const versionOf = (root) => {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
};

// Marketplace name from a root like .../plugins/cache/<mkt>/agents-crew/<ver>.
function marketFromPath(root) {
  const parts = root.split(sep);
  const i = parts.lastIndexOf(SLUG);
  return i >= 2 && parts[i - 2] === "cache" ? parts[i - 1] : null;
}

function newestVersionDir(root) {
  try {
    const base = dirname(root);
    const dirs = readdirSync(base).filter((d) => /^\d/.test(d));
    dirs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return dirs.length ? join(base, dirs[dirs.length - 1]) : null;
  } catch {
    return null;
  }
}

function updateClaude(dry) {
  const bin = claudeBin();
  const entry = installedEntry();
  const market = entry ? entry.key.slice(SLUG.length + 1) : marketFromPath(ROOT);
  const steps = updateSteps(market);
  if (!bin) {
    out("Claude Code not found on PATH. Run these yourself:");
    for (const s of steps) out(`  claude ${s.join(" ")}`);
    return true;
  }
  return runSteps(bin, steps, { dry, log: out });
}

function newInstall() {
  const e = installedEntry();
  if (e?.installPath && existsSync(e.installPath)) return { root: e.installPath, version: e.version ?? versionOf(e.installPath) };
  const dir = marketFromPath(ROOT) ? newestVersionDir(ROOT) : null;
  if (dir) return { root: dir, version: versionOf(dir) };
  return { root: ROOT, version: versionOf(ROOT) };
}

async function handler(argv) {
  const { flags, pos } = parseArgs(argv, { bool: ["dry-run"] });
  if (pos.length) throw new UsageError(`unexpected argument ${pos[0]}`);
  const dry = Boolean(flags["dry-run"]);
  const oldVersion = versionOf(ROOT);

  if (existsSync(join(ROOT, ".git"))) {
    out(`Running from a git checkout: run \`git pull\` in ${ROOT}`);
    return 0;
  }

  let ok = updateClaude(dry);
  if (dry) {
    out("Dry run: nothing changed.");
    return 0;
  }

  const next = newInstall();
  try {
    ensureLauncher({ root: next.root, version: next.version, dir: crewBinDir() });
  } catch (err) {
    out(`warning: could not refresh the crew launcher: ${err.message}`);
  }

  for (const dest of readInstallTargets()) {
    const res = spawnSync(process.execPath, [join(next.root, "scripts", "install-opencode.mjs"), "--dest", dest], { stdio: "inherit" });
    if (res.status !== 0) {
      out(`failed: OpenCode reinstall into ${dest}`);
      ok = false;
    }
  }

  if (findOnPath("codex")) out("Codex: update the plugin in the Codex app (run `codex plugin --help` for the CLI options).");

  out(`agents-crew ${oldVersion} -> ${next.version}`);
  out("Restart open chats to load it.");
  return ok ? 0 : 1;
}

export async function run(argv) {
  return runCli("update", USAGE, argv, handler, { helpOnEmpty: false });
}
