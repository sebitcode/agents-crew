// crew assets ...: list the images of a chat, or open one image in the dashboard.
import { spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { gitRoot } from "../hooks/lib.mjs";
import { chatImages, chatRoot } from "../lib/assets.mjs";
import { IMAGE_REF_RE } from "../lib/backup.mjs";
import { isNetworkPath } from "../lib/preview.mjs";
import { shown } from "../lib/safety.mjs";
import { out, parseArgs, printJson, runCli, UsageError } from "./common.mjs";
import { ensureStarted, openDashboard } from "./server.mjs";

const USAGE = `Usage: crew assets <command>

  chat --transcript <file> [--json]
                      list the images of a chat, newest first
  open --path=<p> [--repo=<root>] [--transcript=<file>]
                      open an image of a repo in the dashboard. The root is that of the chat with
                      --transcript, else --repo, else the git root of this folder
  open --transcript=<file> --ref=<r>
                      open a pasted image of a chat in the dashboard`;

function transcriptOf(flags) {
  const file = flags.transcript;
  if (file === undefined) return undefined;
  if (!isAbsolute(file) || isNetworkPath(file)) throw new UsageError("--transcript must be an absolute local path");
  return file;
}

async function chat(flags) {
  const transcript = transcriptOf(flags);
  if (!transcript) throw new UsageError("chat needs --transcript <file>");
  const images = await chatImages(transcript);
  if (flags.json) printJson(images);
  // Names come from the chat: nothing in them may drive the terminal.
  else for (const { name, path, ref } of images) out(shown(path ?? `${name} (--ref=${ref})`));
}

async function targetOf(flags) {
  const { path, ref, repo } = flags;
  const transcript = transcriptOf(flags);
  if (!path === !ref) throw new UsageError("open needs --path or --ref, and only one of them");
  if (ref) {
    if (!IMAGE_REF_RE.test(ref)) throw new UsageError("bad --ref");
    if (!transcript) throw new UsageError("--ref needs --transcript");
    return { transcript, ref };
  }
  if (repo !== undefined && isNetworkPath(repo)) throw new UsageError("--repo must be a local path");
  const root = (transcript && (await chatRoot(transcript))) || (repo ? resolve(repo) : gitRoot(process.cwd()));
  if (!root) throw new Error("this folder is not in a git repo: pass --repo=<root>");
  // With the transcript the server takes the chat's own repo before anything else knows it.
  return { repo: root, path, ...(transcript ? { transcript } : {}) };
}

async function open(target, spawnFn) {
  const { liveLeaseCount } = await import("../dashboard/lifecycle.mjs");
  // As `server start --auto`: an auto server without a live chat lease would exit at once.
  const started = await ensureStarted(undefined, { auto: liveLeaseCount() > 0 });
  try {
    await openDashboard(started, spawnFn, undefined, target);
  } catch (e) {
    if (e.code !== "UNKNOWN_REPO") throw e;
    throw new Error(
      `the dashboard does not know the repo ${shown(target.repo ?? "of this chat")} yet. It knows a repo once a chat of it is backed up, ` +
        "the crew log has a dispatch in it, or it has a todo, memory, rule or idea: for example run `crew todo add <text>` in it, then try again.",
    );
  }
}

async function handler(argv, spawnFn) {
  const [sub, ...rest] = argv;
  const { flags, pos } = parseArgs(rest, { bool: ["json"], str: ["transcript", "path", "repo", "ref"] });
  if (pos.length) throw new UsageError(`unexpected argument ${pos[0]}`);
  switch (sub) {
    case "chat":
      await chat(flags);
      return 0;
    case "open":
      await open(await targetOf(flags), spawnFn);
      return 0;
    default:
      throw new UsageError(sub ? `unknown command ${sub}` : "missing command");
  }
}

// spawnFn: tests pass their own.
export async function run(argv, spawnFn = spawn) {
  return runCli("assets", USAGE, argv, (args) => handler(args, spawnFn));
}
