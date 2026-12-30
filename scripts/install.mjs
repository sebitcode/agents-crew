#!/usr/bin/env node
// Installs Agents Crew for Claude Code, Codex and OpenCode. install.sh and install.ps1 run this.
//
// Usage: node scripts/install.mjs [--only claude,codex,opencode] [--setup] [--no-path] [--dry-run] [--help]

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crewBinDir, findOnPath } from "./hooks/lib.mjs";
import { forwardSignals, groupOptions, killTree } from "./lib/child-tree.mjs";
import { installOpenCode, opencodeConfigDir } from "./install-opencode.mjs";
import { MARKET, REPO, codexUpdateSteps } from "./lib/codex-plugin.mjs";
import { SLUG, claudeBin, installedEntry, pluginId, runBin, runSteps, showCommand, updateSteps } from "./lib/claude-plugin.mjs";
import { setupCrewCommand } from "./lib/user-path.mjs";

const TARGETS = ["claude", "codex", "opencode"];

const USAGE = `Usage: node scripts/install.mjs [--only claude,codex,opencode] [--setup] [--no-path] [--dry-run]

Installs the agents-crew plugin for every supported tool found on this machine.
  --only LIST   install only these targets (repeatable, or comma separated)
  --setup       then run crew setup --yes (installs caveman, CodeGraph and Python). The flag is your
                consent: it does not ask again. They change agent settings (hooks, MCP, permissions)
  --no-path     do not add the crew command folder to your PATH (same as AGENTS_CREW_NO_PATH=1).
                By default, after a Claude Code or Codex install, it is added to the user PATH
                (Windows) or your shell profile
  --dry-run     print what would happen; change nothing
  --help        show this help`;

const MANUAL = `Install by hand:
  Claude Code: claude plugin marketplace add ${REPO}
               claude plugin install ${SLUG}@${MARKET}
  Codex:       codex plugin marketplace add ${REPO}
               codex plugin add ${SLUG}@${MARKET}
  OpenCode:    node scripts/install-opencode.mjs --global (from a clone of the repo)`;

const log = (text) => console.log(text);
const failed = (note) => ({ ok: false, note });
const done = (note) => ({ ok: true, note });

function installClaude(dry) {
  const bin = claudeBin();
  if (!bin) {
    log(`Claude Code CLI not found. Run these yourself:\n  claude plugin marketplace add ${REPO}\n  claude plugin install ${SLUG}@${MARKET}`);
    return failed("claude CLI not found on PATH");
  }
  const entry = installedEntry();
  // A project-only install does not count: install for the user too.
  if (entry && (entry.scope ?? "user") === "user") {
    if (!runSteps(bin, updateSteps(entry.key.slice(SLUG.length + 1)), { dry, log })) return failed("update failed, see above");
    return done(dry ? "would update the installed plugin" : "updated. Restart open chats.");
  }
  // `marketplace add` may fail or keep an old copy when the marketplace exists:
  // tolerate its result and let the update that follows decide, so the install gets the current version.
  const add = ["plugin", "marketplace", "add", REPO];
  log(showCommand(bin, add));
  if (!dry) {
    const res = runBin(bin, add);
    if (res.error || res.status !== 0) log("marketplace add failed; trying to update an existing marketplace");
  }
  const steps = [["plugin", "marketplace", "update", MARKET], ["plugin", "install", pluginId(MARKET)]];
  if (!runSteps(bin, steps, { dry, log })) return failed("install failed, see above");
  return done(dry ? "would install the plugin" : "installed. Restart open chats.");
}

function installCodex(dry) {
  const bin = findOnPath("codex");
  if (!bin) {
    log(`Codex CLI not found. Run these yourself:\n  codex plugin marketplace add ${REPO}\n  codex plugin add ${SLUG}@${MARKET}`);
    return failed("codex CLI not found on PATH");
  }
  const run = { dry, log, run: "codex" };
  // `marketplace add` fails when the marketplace is there already: the upgrade that follows decides.
  const add = ["plugin", "marketplace", "add", REPO];
  log(showCommand(bin, add));
  let added = true;
  if (!dry) {
    const res = runBin(bin, add);
    added = !res.error && res.status === 0;
    if (!added) log("marketplace add failed; trying to upgrade an existing marketplace");
  }
  const notInstalled = `plugin not installed, see above. Install or update ${SLUG} from the Codex plugin directory.`;
  const [upgrade, install] = codexUpdateSteps();
  if (!runSteps(bin, [upgrade], run)) return failed(added ? notInstalled : "marketplace add failed, see above");
  if (!runSteps(bin, [install], run)) return failed(notInstalled);
  if (dry) return done("would install the plugin");
  return done("installed. Restart Codex, and trust the plugin's hooks when Codex asks.");
}

function installIntoOpenCode(dry) {
  const dest = opencodeConfigDir();
  if (dry) {
    log(`would copy skills, agents and commands into ${dest}`);
    return done(`would install into ${dest}`);
  }
  const { root } = installOpenCode({ dest });
  return { ...done(`installed into ${dest}. Restart OpenCode.`), root };
}

const INSTALL = { claude: installClaude, codex: installCodex, opencode: installIntoOpenCode };

const detected = () => {
  const found = [];
  if (claudeBin()) found.push("claude");
  if (findOnPath("codex")) found.push("codex");
  if (findOnPath("opencode") || existsSync(opencodeConfigDir())) found.push("opencode");
  return found;
};

function parse(argv) {
  const opts = { only: [], dry: false, help: false, setup: false, noPath: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dry = true;
    else if (arg === "--setup") opts.setup = true;
    else if (arg === "--no-path") opts.noPath = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--only") {
      const names = String(argv[++i] ?? "").split(",").filter(Boolean);
      if (!names.length) throw new Error("--only needs a value: claude, codex or opencode");
      for (const name of names) {
        if (!TARGETS.includes(name)) throw new Error(`unknown target ${name}: use claude, codex or opencode`);
        if (!opts.only.includes(name)) opts.only.push(name);
      }
    } else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

async function main(argv) {
  let opts;
  try {
    opts = parse(argv);
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 1;
  }
  if (opts.help) {
    log(USAGE);
    return 0;
  }
  const targets = opts.only.length ? opts.only : detected();
  if (!targets.length) {
    console.error(`No supported tool found (Claude Code, Codex, OpenCode).\n${MANUAL}`);
    return 1;
  }
  if (process.env.AGENTS_CREW_REF && targets.some((t) => t !== "opencode")) {
    log("Note: AGENTS_CREW_REF does not apply to Claude Code or Codex; they install the default branch.");
  }
  const results = [];
  for (const target of targets) {
    log(`\n== ${target} ==`);
    try {
      results.push([target, INSTALL[target](opts.dry)]);
    } catch (error) {
      log(`failed: ${error.message}`);
      results.push([target, failed(error.message)]);
    }
  }
  log("\nSummary:");
  for (const [target, r] of results) log(`  ${target}: ${r.ok ? "ok" : "FAILED"} - ${r.note}`);
  try {
    setupCrewCommand({ targets: results.filter(([, r]) => r.ok).map(([t]) => t), dry: opts.dry, noPath: opts.noPath });
  } catch (error) {
    log(`crew command not set up: ${error.message}`);
  }
  if (opts.dry) log("Dry run: nothing changed.");
  const setupOk = opts.setup ? await runSetup(opts.dry, opts.noPath) : (log(setupHint(results)), true);
  return setupOk && results.every(([, r]) => r.ok) ? 0 : 1;
}

function runSetup(dry, noPath) {
  log("\n== crew setup ==");
  const crew = join(fileURLToPath(new URL(".", import.meta.url)), "crew.mjs");
  return new Promise((resolve) => {
    // --no-path covers the Python folder that setup would move to the front of the user Path, too.
    const env = noPath ? { ...process.env, AGENTS_CREW_NO_PATH: "1" } : process.env;
    const child = spawn(process.execPath, [crew, "setup", dry ? "--dry-run" : "--yes"], { env, stdio: ["ignore", "inherit", "inherit"], ...groupOptions });
    const untrack = forwardSignals(child);
    let hard;
    // SIGTERM first: the setup process passes it on to its own children.
    const timer = setTimeout(() => {
      killTree(child, "SIGTERM");
      hard = setTimeout(() => killTree(child), 5000);
    }, 1_800_000);
    const finish = (code) => {
      clearTimeout(timer);
      clearTimeout(hard);
      untrack();
      if (code !== 0) log("crew setup: FAILED, see above. The targets in the summary are not affected.");
      resolve(code === 0);
    };
    child.on("error", () => finish(1));
    child.on("exit", finish);
  });
}

// The launcher is written by the plugin's SessionStart hook, so it exists only after a new chat.
// This script may run from a temporary folder, so its own path is of no use later.
// (For Claude Code, setupCrewCommand also writes it, from the installed plugin.)
// OpenCode has no hooks, so it alone never gets one: then crew.mjs runs from where its commands do.
function setupHint(results) {
  const again = "\nOptional tools (caveman, CodeGraph): run this installer again with --setup";
  const ok = results.filter(([, r]) => r.ok);
  if (!ok.some(([target]) => target !== "opencode")) {
    const root = ok[0]?.[1].root;
    return root ? `${again},\nor run: node "${root}/scripts/crew.mjs" setup` : `${again}.`;
  }
  const launcher = join(crewBinDir(), process.platform === "win32" ? "crew.cmd" : "crew");
  const quoted = /\s/.test(launcher) ? `${process.platform === "win32" ? "& " : ""}"${launcher}"` : launcher;
  return `${again},\nor start a new Claude Code or Codex chat and then run: ${quoted} setup`;
}

process.exitCode = await main(process.argv.slice(2));
