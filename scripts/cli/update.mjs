// crew update: update the plugin for Claude Code, refresh the launcher, reinstall OpenCode, hint Codex.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { ROOT, crewBinDir, findOnPath } from "../hooks/lib.mjs";
import { ensureLauncher } from "../lib/launcher.mjs";
import { readInstallTargets } from "../install-opencode.mjs";
import { out, parseArgs, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew update [--dry-run]

Updates the agents-crew plugin in Claude Code (marketplace refresh + plugin update),
refreshes the crew launcher, reinstalls OpenCode targets and prints the Codex step.
  --dry-run   print the commands without running them`;

const SLUG = "agents-crew";
const SAFE = /^[A-Za-z0-9._@-]+$/;

const versionOf = (root) => {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
};

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

// Installed entry for this plugin: { key, installPath, version } or null.
function installedEntry() {
  try {
    const data = JSON.parse(readFileSync(join(claudeDir(), "plugins", "installed_plugins.json"), "utf8"));
    for (const [key, list] of Object.entries(data?.plugins ?? {})) {
      if (!key.startsWith(`${SLUG}@`) || !Array.isArray(list) || !list.length) continue;
      const e = list.find((x) => x?.scope === "user") ?? list[0];
      return { key, installPath: e.installPath, version: e.version };
    }
  } catch {
    // No file: fall back to the path.
  }
  return null;
}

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

// Runs bin with args, no shell. A Windows .cmd/.bat needs cmd.exe; all args here are validated safe text.
function runBin(bin, args) {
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

const show = (bin, args) => out(`$ ${basename(bin, process.platform === "win32" ? undefined : "")} ${args.join(" ")}`);

function updateClaude(dry) {
  const bin = process.env.AGENTS_CREW_CLAUDE_BIN || findOnPath("claude");
  const entry = installedEntry();
  const market = entry ? entry.key.slice(SLUG.length + 1) : marketFromPath(ROOT);
  const id = market ? `${SLUG}@${market}` : SLUG;
  if (!SAFE.test(id)) throw new Error(`unsafe plugin id ${id}`);
  const steps = [];
  if (market) steps.push(["plugin", "marketplace", "update", market]);
  steps.push(["plugin", "update", id]);
  if (!bin) {
    out("Claude Code not found on PATH. Run these yourself:");
    for (const s of steps) out(`  claude ${s.join(" ")}`);
    return true;
  }
  let ok = true;
  for (const s of steps) {
    show(bin, s);
    if (dry) continue;
    const res = runBin(bin, s);
    if (res.error || res.status !== 0) {
      out(`failed: claude ${s.join(" ")}${res.error ? ` (${res.error.message})` : ` (exit ${res.status})`}`);
      ok = false;
      break;
    }
  }
  return ok;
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
