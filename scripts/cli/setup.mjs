// `crew setup`: install and smoke-test the companion tools. Logic in scripts/lib/toolchain.mjs.
import { TOOLS, runSetup } from "../lib/toolchain.mjs";
import { confirm } from "./common.mjs";

const USAGE = `Usage: crew setup [--check] [--yes] [--dry-run] [--only caveman,blocks,python,codegraph]

Checks caveman, caveman-blocks and CodeGraph, installs what is missing after you confirm,
and smoke-tests them. Healthy tools are never upgraded or downgraded.
caveman-blocks needs Python 3.10+: it is installed or repaired too (on Windows this can reorder your
user Path; on Linux crew only tells you what to do).
The checks also store one small test record in caveman's local recovery store.
  --check       checks only
  --dry-run     checks and the install plan; changes nothing
  --yes         install without asking
  --only LIST   only these tools (repeatable, or comma separated). Name blocks here to let
                --yes run \`caveman setup --yes\` for a missing caveman-blocks, and python to
                set it up even without caveman-blocks`;

export function parseSetupArgs(argv) {
  const opts = { only: [], check: false, yes: false, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--yes") opts.yes = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--help" || arg === "-h" || arg === "help") opts.help = true;
    else if (arg === "--only") {
      const names = String(argv[++i] ?? "").split(",").filter(Boolean);
      if (!names.length) throw new Error("--only needs a value: caveman, blocks, python or codegraph");
      for (const name of names) {
        if (!TOOLS.includes(name)) throw new Error(`unknown tool ${name}: use caveman, blocks, python or codegraph`);
        opts.only.push(name);
      }
    } else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

export async function run(argv) {
  let opts;
  try {
    opts = parseSetupArgs(argv);
  } catch (error) {
    process.stderr.write(`crew setup: ${error.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  return runSetup({ ...opts, only: opts.only.length ? opts.only : null, confirm, isTTY: Boolean(process.stdin.isTTY) });
}
