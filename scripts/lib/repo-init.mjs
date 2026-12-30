// `crew init` core: set up one git repo for CodeGraph, caveman-blocks and the crew config.
// Installs nothing and never commits or stages. No dependencies.
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { gitRoot, unsafeRoot } from "../hooks/lib.mjs";
import { INIT_TIMEOUT, createdByHook, hookIndexing, markCreated, markPending, pendingIndex } from "./codegraph-auto.mjs";
import { blocksProblem, codegraphDir, codegraphProblem, configProblem, gitConfigProblem, gitSafeEnv, inside, noteDropped, shown } from "./safety.mjs";
import { addToPath, context, find, locate, printRows, run, tail } from "./toolchain.mjs";

export const STEPS = ["codegraph", "blocks", "config"];
const CONFIG_FILE = ".agents-crew.json";
const SETUP_HINT = "not installed: crew setup installs it";

const STEP = {
  codegraph: {
    tool: "codegraph",
    args: ["init", "--yes", "--local-only"],
    files: [".codegraph/codegraph.db"],
    // `init` does not rebuild a truncated index, and `index` refuses one without a schema: run both.
    repair: ["index"],
    changes: ".codegraph/ (local, not in git)",
    problem: codegraphProblem,
    data: ".codegraph",
  },
  blocks: {
    tool: "caveman-blocks",
    args: ["init"],
    files: [".blocks/config.toml", ".blocks/INDEX.md"],
    changes: ".blocks/, AGENTS.md, CLAUDE.md and GEMINI.md (commit them)",
    problem: blocksProblem,
    data: ".blocks",
  },
  config: { files: [CONFIG_FILE], changes: `${CONFIG_FILE} (commit it)`, problem: configProblem, data: CONFIG_FILE },
};

// The index folder can be renamed (CODEGRAPH_DIR).
const local = (ctx, text) => text.replace(/^\.codegraph(?=\/|$)/, codegraphDir(ctx.env));

const absent = (ctx, root, name) => STEP[name].files.map((file) => local(ctx, file)).find((file) => !existsSync(join(root, file)));

// A program that the repo brought, or one found through a relative PATH entry, is never run.
const foreign = (root, bin) => !isAbsolute(bin) || inside(root, bin);

// The exit code and output of git in the repo, or null without a git to trust.
async function git(ctx, root, args) {
  const bin = find(ctx, "git");
  return bin && !foreign(root, bin) ? run(ctx, bin, args, { cwd: root }) : null;
}

// A ready step, with a note when its files were not made here.
async function ready(ctx, root, name) {
  const res = await git(ctx, root, ["ls-files", "--", local(ctx, STEP[name].data)]);
  const came = (res?.code === 0 && res.stdout.length > 0) || (name === "codegraph" && !createdByHook(root));
  return { status: "ready", ...(came ? { note: "came with the repo, review it" } : {}) };
}

// ready | in progress | incomplete | missing | skipped (tool not installed) | refused. `at` is the tool
// to run.
async function inspect(ctx, root, name) {
  const step = STEP[name];
  // Before anything else: a repo file that leads elsewhere must not be read as done, nor written.
  const problem = step.problem(root, ctx.env);
  if (problem) return { status: "refused", note: `${shown(problem)}: check it, remove it and run again` };
  let status = "missing";
  if (name === "codegraph") {
    const pending = pendingIndex(root);
    if (pending?.running) return { status: "in progress", note: "another crew init is indexing this repo" };
    if (hookIndexing(root)) return { status: "in progress", note: "the session start hook is indexing this repo" };
    if (!absent(ctx, root, name)) {
      if (!pending) return ready(ctx, root, name);
      status = "incomplete";
    }
  } else if (!absent(ctx, root, name)) return ready(ctx, root, name);
  if (!step.tool) return { status };
  if (name === "codegraph") {
    // CodeGraph runs git here, and git runs what the repo's own config names.
    const runs = gitConfigProblem(root, find(ctx, "git"), gitSafeEnv(ctx.env, ctx.platform, { root: ctx.guard }), { limit: 60_000 });
    if (runs) return { status: "refused", note: `${shown(runs)}. If it is yours, run \`codegraph init\` yourself` };
  }
  const at = await locate(ctx, name);
  if (!at) return { status: "skipped", note: SETUP_HINT };
  if (foreign(root, at.bin)) {
    return { status: "refused", note: `${step.tool} is inside the repo or on a relative PATH: ${shown(at.bin)}` };
  }
  return { status, at };
}

const toRun = (info) => info.status === "missing" || info.status === "incomplete";

// The arguments of each call the step needs.
const calls = (name, info) => [STEP[name].args, ...(info.status === "incomplete" ? [STEP[name].repair] : [])];

// The commands as the user would type them in the repo root.
const commandTexts = (name, info) => {
  if (!STEP[name].tool) return [`create ${CONFIG_FILE} with {}`];
  // The full path: the user sees which program runs.
  const bin = shown(info.at.bin);
  return calls(name, info).map((args) => `${/\s/.test(bin) ? `"${bin}"` : bin} ${args.join(" ")}`);
};

// Runs one step. Returns null, or why it failed.
async function apply(ctx, root, name, info) {
  const step = STEP[name];
  if (!step.tool) {
    // wx: never over an existing file.
    writeFileSync(join(root, CONFIG_FILE), "{}\n", { flag: "wx" });
    return null;
  }
  if (info.at.offPath) addToPath(ctx, info.at.offPath);
  // Only an index that was not there, or is already ours, is recorded as ours: never a cloned repo's.
  const ours = name === "codegraph" && (absent(ctx, root, name) !== undefined || createdByHook(root));
  // Recorded before the run: a chat that starts now sees it and starts no second one, and a run that
  // fails or is stopped leaves it behind.
  if (ours) markPending(root, process.pid);
  let done = false;
  try {
    const texts = commandTexts(name, info);
    for (const [i, args] of calls(name, info).entries()) {
      // A fresh start time for each call: a record older than one call's timeout is stale.
      if (ours && i) markPending(root, process.pid);
      ctx.log(`\n$ ${texts[i]}`);
      const res = await run(ctx, info.at.bin, args, { cwd: root, timeout: ctx.timeouts.install, echo: true });
      if (res.code !== 0) return tail(res);
    }
    const lost = absent(ctx, root, name);
    if (lost) return `exit 0, but ${lost} is missing`;
    done = true;
    return null;
  } finally {
    if (ours) (done ? markCreated(root) : markPending(root));
  }
}

// The `changes` cell: a step that changes nothing shows "-" or why.
const changesCell = (ctx, name, { status, note }) => {
  if (status === "ready") return note ?? "-";
  if (status === "skipped" || status === "in progress" || status === "refused") return note;
  return local(ctx, STEP[name].changes);
};

// What a run would do, shown before the question and by --dry-run.
function preview(ctx, root, planned, state) {
  ctx.log(`\nCommands, run in ${shown(root)}:`);
  for (const name of planned) {
    for (const text of commandTexts(name, state.get(name))) ctx.log(`  ${text}`);
  }
  const docs = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"].filter((f) => isFile(join(root, f)));
  if (planned.includes("blocks") && docs.length) {
    ctx.log(`Note: caveman-blocks init edits your existing ${docs.join(" and ")}.`);
  }
}

// A regular file. A link is not followed: the repo could point it anywhere.
const isFile = (path) => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

// Content of every file that init may write and git should get: path -> text.
function snapshot(root) {
  const files = new Map();
  const add = (rel) => {
    try {
      if (isFile(join(root, rel))) files.set(rel, readFileSync(join(root, rel), "latin1"));
    } catch {
      // Not there.
    }
  };
  for (const rel of ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".gitignore", CONFIG_FILE]) add(rel);
  try {
    // A linked .blocks could lead anywhere: not listed.
    if (lstatSync(join(root, ".blocks")).isSymbolicLink()) return files;
    for (const entry of readdirSync(join(root, ".blocks"), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      // parentPath is Node 20+, path is its older name.
      add(join(entry.parentPath ?? entry.path, entry.name).slice(root.length + 1).replace(/\\/g, "/"));
    }
  } catch {
    // No .blocks folder.
  }
  return files;
}

// opts: only, withConfig, check, yes, dryRun, isTTY, confirm, cwd, plus the test hooks of toolchain's
// context. Returns the exit code.
export async function runInit(opts = {}) {
  const ctx = context({ ...opts, timeouts: { install: INIT_TIMEOUT, ...opts.timeouts } });
  const cwd = opts.cwd ?? process.cwd();
  const root = gitRoot(cwd);
  if (!root) {
    ctx.log(`Not in a git repository: ${shown(cwd)}\nRun crew init inside one (git init creates it). Nothing changed.`);
    return 1;
  }
  if (unsafeRoot(root, ctx.home)) {
    ctx.log(`Refused: the repository root is your home folder or a filesystem root: ${shown(root)}\nNothing changed.`);
    return 1;
  }

  const only = opts.only?.length ? opts.only : null;
  const wanted = new Set(only ?? ["codegraph", "blocks"]);
  if (opts.withConfig) wanted.add("config");
  const selected = STEPS.filter((s) => wanted.has(s));
  const state = new Map();
  for (const name of selected) state.set(name, await inspect(ctx, root, name));
  // A tool named in --only that is not there is a failure.
  const namedMissing = selected.some((s) => only?.includes(s) && state.get(s).status === "skipped");

  ctx.log(`Repo: ${shown(root)}`);
  noteDropped(ctx);
  printRows(ctx, ["step", "status", "changes"], selected.map((name) => [name, state.get(name).status, changesCell(ctx, name, state.get(name))]));
  const refused = selected.some((s) => state.get(s).status === "refused");
  const bad = namedMissing || refused;
  if (opts.check) return bad ? 1 : 0;

  const planned = selected.filter((s) => toRun(state.get(s)));
  if (!planned.length) {
    const skipped = selected.filter((s) => state.get(s).status === "skipped");
    const tools = skipped.map((s) => STEP[s].tool).join(" and ");
    if (skipped.length === selected.length) {
      ctx.log(`\nNothing was set up: ${tools} not installed. Run \`crew setup\`, then \`crew init\` again.`);
      return 1;
    }
    if (refused) ctx.log("\nRefused: see the table. Nothing changed.");
    else ctx.log(skipped.length ? `\nNothing else to do. Skipped, not installed: ${tools} (run \`crew setup\`).` : "\nNothing to do.");
    return bad ? 1 : 0;
  }
  if (opts.dryRun) {
    preview(ctx, root, planned, state);
    ctx.log("\nDry run: nothing changed.");
    return bad ? 1 : 0;
  }
  if (!opts.yes) {
    preview(ctx, root, planned, state);
    if (!opts.isTTY) {
      ctx.log("\nNothing changed: no terminal to ask. Run again with --yes.");
      return 1;
    }
    if (!(await opts.confirm(`Run ${planned.join(", ")} in this repo?`))) {
      ctx.log("Nothing changed.");
      return 1;
    }
  }

  const before = snapshot(root);
  const rows = [];
  // Files that a failed step wrote or changed: it may have left them half written.
  const suspect = new Set();
  const failedSteps = [];
  for (const name of planned) {
    const start = snapshot(root);
    let why;
    try {
      // The repo may have changed while we waited for the answer (a chat started the hook's init).
      const info = await inspect(ctx, root, name);
      if (!toRun(info)) {
        // Became unsafe while we waited.
        if (info.status !== "refused") {
          rows.push([name, info.status, changesCell(ctx, name, info)]);
          continue;
        }
        why = info.note;
      } else why = await apply(ctx, root, name, info);
    } catch (error) {
      why = error.message;
    }
    rows.push([name, why ? "failed" : "done", why ? shown(why) : local(ctx, STEP[name].changes)]);
    if (!why && name === "codegraph" && (await git(ctx, root, ["check-ignore", "-q", "--", local(ctx, ".codegraph/codegraph.db")]))?.code === 1) {
      ctx.log(`\nWarning: ${local(ctx, ".codegraph/codegraph.db")} is not ignored by git. Do not commit it.`);
    }
    if (!why) continue;
    failedSteps.push(name);
    for (const [file, text] of snapshot(root)) if (start.get(file) !== text) suspect.add(file);
  }

  printRows(ctx, ["step", "result", "changes"], rows);
  const written = [...snapshot(root)].filter(([file, text]) => before.get(file) !== text).map(([file]) => file);
  const list = (title, files) => {
    if (!files.length) return;
    ctx.log(`\n${title}`);
    for (const file of files) ctx.log(`  ${before.has(file) ? "changed" : "created"}  ${shown(file)}`);
  };
  list("To commit (crew init does not stage or commit):", written.filter((file) => !suspect.has(file)));
  list(`The ${failedSteps.join(" and ")} step failed. Check these files before you commit them:`, written.filter((file) => suspect.has(file)));
  if (rows.some(([name, result]) => name === "config" && result === "done")) {
    ctx.log("\nChange settings with: crew config set <key> <value> --repo");
  }
  return failedSteps.length || bad ? 1 : 0;
}
