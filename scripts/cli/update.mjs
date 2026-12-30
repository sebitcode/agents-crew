// `crew update`: update Claude Code, Codex, caveman, CodeGraph and the crew plugin, and repair the Python
// that caveman-blocks needs. Logic in scripts/lib/updater.mjs.
import { TARGETS, runUpdate } from "../lib/updater.mjs";
import { confirm, parseArgs, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew update [--check] [--yes] [--dry-run] [--only claude,codex,caveman,python,codegraph,crew]

Updates what is installed: Claude Code, Codex, caveman, CodeGraph and the agents-crew plugin
(Claude Code, Codex, OpenCode and the crew launcher). It installs no new tools: use crew setup.
The one exception is Python 3.10+, which caveman-blocks needs: it is installed or repaired after
its own question, and a Python that works is never upgraded.
  --check       installed and latest versions; changes nothing
  --dry-run     the plan; changes nothing
  --yes         update without asking
  --only LIST   only these (comma separated). --only crew updates just the plugin, without a question

It installs the latest versions, which may be newer than the tested ones. No automatic rollback.`;

async function handler(argv) {
  const { flags, pos } = parseArgs(argv, { bool: ["check", "yes", "dry-run"], str: ["only"] });
  if (pos.length) throw new UsageError(`unexpected argument ${pos[0]}`);
  const only = flags.only === undefined ? null : flags.only.split(",").filter(Boolean);
  if (only && !only.length) throw new UsageError("--only needs a value");
  for (const name of only ?? []) {
    if (!TARGETS.includes(name)) throw new UsageError(`unknown target ${name}: use ${TARGETS.join(", ")}`);
  }
  return runUpdate({
    only,
    check: Boolean(flags.check),
    yes: Boolean(flags.yes),
    dryRun: Boolean(flags["dry-run"]),
    confirm,
    isTTY: Boolean(process.stdin.isTTY),
  });
}

export async function run(argv) {
  return runCli("update", USAGE, argv, handler, { helpOnEmpty: false });
}
