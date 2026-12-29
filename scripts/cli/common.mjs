// Shared helpers for the crew admin CLI modules (db, config, agents). No dependencies.
import { spawnSync } from "node:child_process";
import { programPath } from "../hooks/lib.mjs";
import { createInterface } from "node:readline";

export class UsageError extends Error {}

// Parses argv. bool: flags without value; str: flags that take a value (--key value or --key=value).
// Short -h is mapped to --help. Returns { flags, pos }.
export function parseArgs(argv, { bool = [], str = [] } = {}) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === "-h") a = "--help";
    if (!a.startsWith("--") || a === "--") {
      pos.push(a);
      continue;
    }
    let [name, inline] = a.slice(2).split(/=(.*)/s, 2);
    if (name === "help" || bool.includes(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      flags[name] = true;
    } else if (str.includes(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      flags[name] = v;
    } else {
      throw new UsageError(`unknown option --${name}`);
    }
  }
  return { flags, pos };
}

export const out = (text = "") => process.stdout.write(`${text}\n`);
export const printJson = (value) => out(JSON.stringify(value, null, 2));
export const fail = (cmd, message) => process.stderr.write(`crew ${cmd}: ${message}\n`);

// Asks y/N on a TTY. Returns false when stdin is not a TTY.
export async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise((resolve) => rl.question(`${question} [y/N] `, resolve));
  rl.close();
  return /^y(es)?$/i.test(String(answer).trim());
}

function splitCommand(cmd) {
  return [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

// Opens a file in $VISUAL / $EDITOR / the OS default editor and waits. Throws on launch failure.
export function openEditor(path) {
  const cmd = String(process.env.VISUAL || process.env.EDITOR || "").trim();
  let parts;
  if (cmd) parts = splitCommand(cmd);
  else if (process.platform === "win32") parts = ["notepad"];
  else if (process.platform === "darwin") parts = ["open", "-W", "-t"];
  else parts = ["xdg-open"];
  const bin = programPath(parts[0]);
  if (!bin) throw new Error(`could not run editor ${parts[0]}: not found on PATH`);
  const res = spawnSync(bin, [...parts.slice(1), path], { stdio: "inherit", shell: false });
  if (res.error) throw new Error(`could not run editor ${parts[0]}: ${res.error.message}`);
}

// Wraps a subcommand handler: help -> 0, UsageError -> 2, other errors -> 1.
export async function runCli(name, usage, argv, handler, { helpOnEmpty = true } = {}) {
  try {
    if (argv.includes("--help") || argv.includes("-h") || (helpOnEmpty && argv.length === 0)) {
      out(usage);
      return 0;
    }
    return (await handler(argv)) ?? 0;
  } catch (err) {
    if (err instanceof UsageError) {
      fail(name, err.message);
      process.stderr.write(`${usage}\n`);
      return 2;
    }
    fail(name, err && err.message ? err.message : String(err));
    return 1;
  }
}
