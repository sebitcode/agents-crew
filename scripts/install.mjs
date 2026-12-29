#!/usr/bin/env node
// Installs Agents Crew for Claude Code, Codex and OpenCode. install.sh and install.ps1 run this.
//
// Usage: node scripts/install.mjs [--only claude,codex,opencode] [--dry-run] [--help]

import { existsSync } from "node:fs";
import { findOnPath } from "./hooks/lib.mjs";
import { installOpenCode, opencodeConfigDir } from "./install-opencode.mjs";
import { SLUG, claudeBin, installedEntry, pluginId, runBin, runSteps, showCommand, updateSteps } from "./lib/claude-plugin.mjs";

const TARGETS = ["claude", "codex", "opencode"];
const REPO = "sebitcode/agents-crew";
const MARKET = "agents-crew-marketplace";

const USAGE = `Usage: node scripts/install.mjs [--only claude,codex,opencode] [--dry-run]

Installs the agents-crew plugin for every supported tool found on this machine.
  --only LIST   install only these targets (repeatable, or comma separated)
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
  if (!runSteps(bin, [["plugin", "marketplace", "add", REPO]], run)) return failed("marketplace add failed, see above");
  const steps = [["plugin", "marketplace", "upgrade", MARKET], ["plugin", "add", pluginId(MARKET)]];
  if (!runSteps(bin, steps, run)) {
    return failed(`plugin not installed, see above. Install or update ${SLUG} from the Codex plugin directory.`);
  }
  if (dry) return done("would install the plugin");
  return done("installed. Restart Codex, and trust the plugin's hooks when Codex asks.");
}

function installIntoOpenCode(dry) {
  const dest = opencodeConfigDir();
  if (dry) {
    log(`would copy skills, agents and commands into ${dest}`);
    return done(`would install into ${dest}`);
  }
  installOpenCode({ dest });
  return done(`installed into ${dest}. Restart OpenCode.`);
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
  const opts = { only: [], dry: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dry = true;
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

function main(argv) {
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
  if (opts.dry) log("Dry run: nothing changed.");
  return results.every(([, r]) => r.ok) ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
