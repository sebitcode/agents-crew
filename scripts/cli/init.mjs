// `crew init`: set up the current git repo for the crew's tools. Logic in scripts/lib/repo-init.mjs.
import { STEPS, runInit } from "../lib/repo-init.mjs";
import { confirm, parseArgs, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew init [--check] [--yes] [--dry-run] [--with-config] [--only codegraph,blocks,config]

Sets up the current git repo: CodeGraph index, caveman-blocks and, on request, .agents-crew.json.
It never commits and installs no tools (use crew setup).
  --check         the table only; changes nothing
  --dry-run       the table and the commands; changes nothing
  --yes           run without asking
  --with-config   also create an empty .agents-crew.json
  --only LIST     only these steps (comma separated)

Exit codes: 0 done or nothing to do. 1 a step failed, no tool installed so nothing was set up, a tool
named in --only is not installed, a step was refused as unsafe, you said no, no terminal without --yes, or not a usable git repo.
2 bad usage. --check exits 0 whatever the table shows, except 1 for a missing --only tool, a refused
step or no repo.`;

async function handler(argv) {
  const { flags, pos } = parseArgs(argv, { bool: ["check", "yes", "dry-run", "with-config"], str: ["only"] });
  if (pos.length) throw new UsageError(`unexpected argument ${pos[0]}`);
  const only = flags.only === undefined ? null : flags.only.split(",").filter(Boolean);
  if (only && !only.length) throw new UsageError("--only needs a value");
  for (const name of only ?? []) {
    if (!STEPS.includes(name)) throw new UsageError(`unknown step ${name}: use ${STEPS.join(", ")}`);
  }
  return runInit({
    only,
    withConfig: Boolean(flags["with-config"]),
    check: Boolean(flags.check),
    yes: Boolean(flags.yes),
    dryRun: Boolean(flags["dry-run"]),
    confirm,
    isTTY: Boolean(process.stdin.isTTY),
  });
}

export async function run(argv) {
  return runCli("init", USAGE, argv, handler, { helpOnEmpty: false });
}
