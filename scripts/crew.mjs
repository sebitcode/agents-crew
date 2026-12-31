#!/usr/bin/env node
// crew: one command for logs, stats, notes, todos, memories, rules, ideas, findings, backups, dashboard, assets, database, config, agents, setup and updates.
// Subcommands load lazily so `crew log` stays fast.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { ROOT } from "./hooks/lib.mjs";

const USAGE = `Usage: crew <command> [args]

  log        show recent crew events
  stats      show crew statistics
  notes      read and write crew notes
  todo       pending work (add, done, list)
  memory     lessons and preferences that prevent mistakes
  rules      mandatory instructions you set, loaded first
  ideas      the dreamer's ideas and the opinions on them
  findings   defects the crew found in this project (security, bug, ui and more)
  backup     back up and read session transcripts
  dashboard  print the dashboard URL or why it is off
  assets     list the images of a chat, or open one in the dashboard
  server     start | stop | restart | status | open the dashboard server
  db         info | reindex | backup | vacuum | reset the crew database
  config     get | set | edit the crew configuration
  agents     list | add | edit | rm crew agents
  update     update Claude Code, Codex, caveman, CodeGraph and the plugin
  setup      install and check caveman, caveman-blocks (with Python) and CodeGraph
  init       set up this git repo (CodeGraph index, caveman-blocks, config)
  version    print the version
  help       show this help

Run \`crew <command> --help\` for details.`;

const SCRIPTS = {
  log: "crew-log.mjs",
  stats: "crew-stats.mjs",
  notes: "crew-notes.mjs",
  todo: "crew-todo.mjs",
  memory: "crew-memory.mjs",
  rules: "crew-rules.mjs",
  ideas: "crew-ideas.mjs",
  findings: "crew-findings.mjs",
  backup: "crew-backup.mjs",
  dashboard: join("dashboard", "status.mjs"),
};
const MODULES = {
  assets: "./cli/assets.mjs",
  db: "./cli/db.mjs",
  config: "./cli/config.mjs",
  agents: "./cli/agents.mjs",
  server: "./cli/server.mjs",
  update: "./cli/update.mjs",
  setup: "./cli/setup.mjs",
  init: "./cli/init.mjs",
};

function version() {
  try {
    return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

// The panel starts node in the plugin's folder (Windows looks for a program in the current folder first)
// and names the repo here. First argument only, and applied before anything reads the current folder.
function enterCwd(argv) {
  if (!argv[0]?.startsWith("--cwd=")) return argv;
  const dir = argv[0].slice("--cwd=".length);
  if (!isAbsolute(dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  process.chdir(dir);
  return argv.slice(1);
}

async function main(args) {
  const argv = enterCwd(args);
  if (argv === null) {
    process.stderr.write(`crew: --cwd needs an absolute existing folder, got ${JSON.stringify(args[0].slice("--cwd=".length))}\n`);
    return 2;
  }
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    process.stdout.write(`agents-crew ${version()}\n${ROOT}\n`);
    return 0;
  }
  if (Object.hasOwn(SCRIPTS, cmd)) {
    const res = spawnSync(process.execPath, [join(ROOT, "scripts", SCRIPTS[cmd]), ...rest], { stdio: "inherit" });
    return res.status ?? 1;
  }
  if (Object.hasOwn(MODULES, cmd)) {
    const mod = await import(MODULES[cmd]);
    return (await mod.run(rest)) ?? 0;
  }
  process.stderr.write(`crew: unknown command "${cmd}"\n${USAGE}\n`);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
