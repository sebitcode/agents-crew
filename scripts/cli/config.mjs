// crew config ...: show and change the Agents Crew config files.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { editFile, getKey, parseValue, readFileData, setKey, targetFile, unsetKey } from "../lib/config-edit.mjs";
import { assertLogDir } from "../hooks/lib.mjs";
import { out, parseArgs, printJson, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew config [--json]            show effective routes
       crew config get <key> [--repo]
       crew config set <key> <value> [--repo]
       crew config unset <key> [--repo]
       crew config edit [--repo]
       crew config path [--repo]

Keys use dots (budget.daily_usd). Values are JSON when they parse, else text.
Default file: user config.json. --repo: .agents-crew.json from the current folder.`;

const CREW_CONFIG = join(dirname(fileURLToPath(import.meta.url)), "..", "crew-config.mjs");
const SUBS = ["get", "set", "unset", "edit", "path"];

const warn = (warnings) => {
  for (const w of warnings ?? []) out(`warning: ${w}`);
};

async function handle(argv) {
  if (argv.length === 0 || argv[0].startsWith("-")) {
    // Pass through to the read-only routes view (--help is handled by the wrapper).
    const res = spawnSync(process.execPath, [CREW_CONFIG, ...argv], { stdio: "inherit" });
    if (res.error) throw res.error;
    return res.status ?? 1;
  }
  const [cmd, ...rest] = argv;
  if (!SUBS.includes(cmd)) throw new UsageError(`unknown command ${cmd}`);
  const { flags, pos } = parseArgs(rest, { bool: ["repo"] });
  const need = { get: 1, set: 2, unset: 1, edit: 0, path: 0 }[cmd];
  if (pos.length !== need) throw new UsageError(`${cmd} takes ${need} argument(s)`);
  if (!flags.repo && ["set", "unset", "edit"].includes(cmd)) assertLogDir(); // the user file is in the data folder
  const { path } = targetFile({ repo: Boolean(flags.repo) });

  if (cmd === "path") out(path);
  else if (cmd === "get") {
    const v = getKey(readFileData(path), pos[0]);
    if (v === undefined) throw new Error(`${pos[0]} is not set in ${path}`);
    printJson(v);
  } else if (cmd === "set") {
    const r = setKey({ path, key: pos[0], value: parseValue(pos[1]) });
    out(`set ${pos[0]} in ${r.path}`);
    warn(r.warnings);
  } else if (cmd === "unset") {
    const r = unsetKey({ path, key: pos[0] });
    out(`unset ${pos[0]} in ${r.path}`);
    warn(r.warnings);
  } else {
    const r = editFile({ path });
    out(`edited ${r.path}`);
    warn(r.warnings);
  }
  return 0;
}

export const run = (argv) => runCli("config", USAGE, argv, handle, { helpOnEmpty: false });
