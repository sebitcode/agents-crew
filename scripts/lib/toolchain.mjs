// `crew setup` core: check, plan, confirm, install and smoke-test caveman, caveman-blocks and CodeGraph,
// and the Python that caveman-blocks needs. Healthy tools are never reinstalled; broken ones are only
// reported (Python is repaired). No dependencies.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findOnPath, gitRoot } from "../hooks/lib.mjs";
import { forwardSignals, groupOptions, killTree } from "./child-tree.mjs";
import { binPlan } from "./claude-plugin.mjs";
import { clean, lines, tail } from "./format.mjs";
import { checkPython, fixPython, listed, planPython, probeEnv, userPath } from "./python.mjs";
import { echoFilter, gitSafeEnv, guardedRoot, noteDropped, safePath, safePathEnv } from "./safety.mjs";

export const TOOLS = ["caveman", "blocks", "python", "codegraph"];
const NAMES = { caveman: "caveman", blocks: "caveman-blocks", python: "Python", codegraph: "codegraph" };
export const CAVEMAN_VERSION = "5.1.0";
export const CODEGRAPH_VERSION = "1.6.7";
const CAVEMAN_PACKAGE = `@caveman-ai/cli@${CAVEMAN_VERSION}`;
const CODEGRAPH_URL = `https://raw.githubusercontent.com/colbymchenry/codegraph/v${CODEGRAPH_VERSION}`;
// SHA-256 of the CodeGraph installers at that tag. A mismatch is refused.
export const CODEGRAPH_SHA256 = {
  "install.sh": "e8bbcc694584d5c88fa7c25103fc0f9c238d63a86c1494ca03448b680dbcc86e",
  "install.ps1": "21dd55ac739c718317055c246567b9b8cbd8d70690e659ae515976dcfc9226ea",
};
const TIMEOUTS = { check: 30_000, install: 300_000 };
const PNPM_HELP = "pnpm not found: install it (https://pnpm.io/installation), then run crew setup again";
const NO_GLOBAL_BIN = "pnpm has no global bin folder: run `pnpm setup`, open a new terminal, run crew setup again";
const WARNING =
  "Warning: caveman and CodeGraph change your agent settings (hooks, MCP servers, permissions).\nCodeGraph also writes ~/.claude/CLAUDE.md.";
// Git sets these inside hooks: with them `git init` in a temporary folder would act on another repo.
const GIT_LOCATION = /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|NAMESPACE|CEILING_DIRECTORIES)$/i;
const BLOCKS_WARNING = "Warning: `caveman setup --yes` can turn caveman modules that you turned off back on.";

async function fetchFile(url, timeout) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeout), redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

export function context(opts) {
  const platform = opts.platform ?? process.platform;
  const source = opts.env ?? process.env;
  // Windows variable names ignore case, but a copy of process.env does not: use upper case there.
  const env = platform === "win32" ? Object.fromEntries(Object.entries(source).map(([k, v]) => [k.toUpperCase(), v])) : { ...source };
  for (const key of Object.keys(env)) if (GIT_LOCATION.test(key)) delete env[key];
  const home = (platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  // No tool is looked up, and no child searches, where the repo of the current folder can put programs.
  // The account's home, not `home`: that one comes from HOME, which the repo's tooling can set.
  const guard = guardedRoot(gitRoot(opts.cwd ?? process.cwd()), opts.accountHome);
  const dropped = safePathEnv(env, platform, { root: guard });
  return {
    platform,
    env,
    guard,
    cwd: opts.cwd ?? process.cwd(),
    dropped,
    persistedPath: opts.persistedPath,
    machinePath: opts.machinePath,
    addUserPath: opts.addUserPath,
    // As the user has it. env.PATH grows during a run; this shows what a new shell would miss.
    userPath: env.PATH,
    win: platform === "win32",
    home,
    log: opts.log ?? console.log,
    write: opts.write ?? ((chunk) => process.stdout.write(chunk)),
    powershell: opts.powershell,
    download: opts.download ?? fetchFile,
    hashes: opts.hashes ?? CODEGRAPH_SHA256,
    nodeVersion: opts.nodeVersion ?? process.versions.node,
    timeouts: { ...TIMEOUTS, ...opts.timeouts },
  };
}

// Runs one child: no shell, stdin ignored, always with a timeout. Never throws.
// Returns { code, stdout: Buffer, text, timedOut, error }.
export function run(ctx, bin, args, { timeout = ctx.timeouts.check, cwd = ctx.home, env = ctx.env, echo = false } = {}) {
  return new Promise((resolve) => {
    const out = [];
    const all = [];
    let timedOut = false;
    let settled = false;
    let grace;
    let untrack;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      untrack?.();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      const text = Buffer.concat(all).toString("utf8") + (error ? error.message : "") + (timedOut ? `\ntimed out after ${timeout / 1000} s` : "");
      resolve({ code: timedOut ? null : code, stdout: Buffer.concat(out), text, timedOut, error });
    };
    let child;
    let timer;
    try {
      const safe = gitSafeEnv(env, ctx.platform, { root: ctx.guard });
      const plan = binPlan(bin, args, safe);
      child = spawn(plan.cmd, plan.argv, { cwd, env: safe, ...plan.opts, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...groupOptions });
      untrack = forwardSignals(child);
    } catch (error) {
      finish(null, error);
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      grace = setTimeout(() => finish(null), 2000);
    }, timeout);
    const take = (list) => {
      const filter = echoFilter();
      return (chunk) => {
        if (list) list.push(chunk);
        all.push(chunk);
        if (echo) ctx.write(filter(chunk));
      };
    };
    child.stdout.on("data", take(out));
    child.stderr.on("data", take(null));
    child.on("error", (error) => finish(null, error));
    // A daemon left by the child can hold the pipes open: do not wait for them for ever.
    child.on("exit", (code) => (grace = setTimeout(() => finish(code), 2000)));
    child.on("close", (code) => finish(code));
  });
}

export { clean, lines, tail };

// A broken tool: the table gets the first failing line and its fix, the full output goes below the table.
function broken(res, fix, version = "-", prefix = "") {
  const all = lines(res.text);
  const at = all.findIndex((l) => l.startsWith("\u2717"));
  const first = (at < 0 ? all.at(-1) : all[at]) ?? `exit ${res.code}`;
  const own = at >= 0 && /^(fix\b|run\b|\u2192|\u21b3)/i.test(all[at + 1] ?? "") ? all[at + 1] : "";
  const note = `${prefix}${first.slice(0, 200)}${own ? ` ${own}` : `. Fix: ${fix}`}`;
  return { ...result("broken", version, note), detail: all.length > 1 ? all.join("\n") : "" };
}

export const find = (ctx, name) => findOnPath(name, ctx.env, ctx.platform);

export async function pnpmBinDir(ctx) {
  const pnpm = find(ctx, "pnpm");
  if (!pnpm) return null;
  const res = await run(ctx, pnpm, ["bin", "-g"]);
  const dir = res.code === 0 ? res.stdout.toString("utf8").trim().split(/\r?\n/).at(-1) : "";
  return dir && existsSync(dir) ? dir : null;
}

// Where a tool is: on PATH, else in the folder its installer uses. { bin, offPath } or null.
export async function locate(ctx, tool) {
  const name = NAMES[tool];
  const found = findOnPath(name, { ...ctx.env, PATH: ctx.userPath }, ctx.platform);
  if (found) return { bin: found, offPath: null };
  let dirs = [];
  if (tool === "caveman") dirs = [await pnpmBinDir(ctx)];
  if (tool === "blocks") dirs = [join(ctx.home, ".caveman", "bin")];
  // The same folders and overrides as CodeGraph's installers.
  if (tool === "codegraph") {
    const local = ctx.env.LOCALAPPDATA || join(ctx.home, "AppData", "Local");
    dirs = ctx.win
      ? [join(ctx.env.CODEGRAPH_INSTALL_DIR || join(local, "codegraph"), "current", "bin")]
      : [ctx.env.CODEGRAPH_BIN_DIR || join(ctx.home, ".local", "bin")];
  }
  // A folder from an override variable gets the same rules as a PATH entry.
  for (const dir of dirs.filter((d) => d && safePath(d, { platform: ctx.platform, root: ctx.guard }).path)) {
    const bin = findOnPath(name, { ...ctx.env, PATH: dir }, ctx.platform);
    if (bin) return { bin, offPath: dir };
  }
  return null;
}

// Puts dir in front of PATH for later children.
export function addToPath(ctx, dir) {
  const sep = ctx.win ? ";" : ":";
  if (!String(ctx.env.PATH ?? "").split(sep).includes(dir)) ctx.env.PATH = `${dir}${sep}${ctx.env.PATH ?? ""}`;
}

async function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "crew-setup-"));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      // A daemon may still hold it. Cleanup never fails a check.
    }
  }
}

async function gitRepo(ctx, dir) {
  const git = find(ctx, "git");
  if (!git) return false;
  const res = await run(ctx, git, ["init", "-q"], { cwd: dir });
  return res.code === 0 && existsSync(join(dir, ".git"));
}

const result = (state, version = "-", note = "") => ({ state, version, note });
const offPathNote = (dir) => `not on PATH: add ${dir} to PATH, then open a new terminal`;
const samePath = (a, b) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

async function codegraphPathNote(ctx, dir) {
  if (!ctx.win) return offPathNote(dir);
  return listed(ctx, await userPath(ctx, run), dir) ? "open a new terminal to get it on PATH" : offPathNote(dir);
}

const pinNote = (version, pinned) => (version !== "-" && version !== pinned ? `pinned is ${pinned}, not changed` : "");

export const nodeTooOld = (ctx) => {
  const [major, minor] = ctx.nodeVersion.split(".").map(Number);
  return major < 22 || (major === 22 && minor < 13);
};

export async function checkCaveman(ctx) {
  const at = await locate(ctx, "caveman");
  if (!at) {
    return nodeTooOld(ctx) ? result("skipped", "-", `needs Node 22.13+, found ${ctx.nodeVersion}`) : result("missing");
  }
  if (at.offPath) addToPath(ctx, at.offPath);
  const ver = await run(ctx, at.bin, ["--version"]);
  if (ver.code !== 0) return broken(ver, `pnpm add -g ${CAVEMAN_PACKAGE}`);
  let version = "-";
  try {
    version = String(JSON.parse(ver.stdout.toString("utf8")).version);
  } catch {
    version = /\d+\.\d+\.\d+[\w.-]*/.exec(ver.text)?.[0] ?? "-";
  }
  const doctor = await run(ctx, at.bin, ["doctor"]);
  if (doctor.code !== 0) {
    if (existsSync(join(ctx.env.CAVEMAN_HOME || join(ctx.home, ".caveman"), "cloud.json"))) {
      return broken(doctor, "caveman doctor, then caveman setup --yes", version);
    }
    const note = ["installed but never set up: run `caveman setup --yes`", pinNote(version, CAVEMAN_VERSION)].filter(Boolean).join("; ");
    return result("unconfigured", version, note);
  }
  const smoke = await withTemp(async (dir) => {
    writeFileSync(
      join(dir, "gen.cjs"),
      'let s = "";\nfor (let i = 1; i <= 3000; i++) s += `crew smoke line ${i} status ok value ${(i * 7919) % 10007}\\n`;\nprocess.stdout.write(s);\n',
    );
    const original = await run(ctx, process.execPath, ["gen.cjs"], { cwd: dir });
    const shrunk = await run(ctx, at.bin, ["shrink", "--", process.execPath, "gen.cjs"], { cwd: dir });
    if (shrunk.code !== 0) return `shrink failed: ${tail(shrunk)}`;
    const id = [...shrunk.text.matchAll(/caveman retrieve (ccr_[0-9a-f]+)/g)].at(-1)?.[1];
    if (!id) return "shrink printed no `caveman retrieve` handle";
    const back = await run(ctx, at.bin, ["retrieve", id], { cwd: dir });
    if (back.code !== 0) return `retrieve failed: ${tail(back)}`;
    return back.stdout.equals(original.stdout) ? null : "retrieve did not return the original bytes";
  });
  if (smoke) return result("broken", version, `${smoke}. Fix: caveman doctor`);
  const notes = [at.offPath ? offPathNote(at.offPath) : "", pinNote(version, CAVEMAN_VERSION)];
  const healthy = /^\u2713 healthy\b/m.test(clean(doctor.text));
  if (!healthy) notes.unshift(`doctor: ${tail(doctor)}`);
  return result(healthy && !at.offPath ? "ok" : "limited", version, notes.filter(Boolean).join("; "));
}

export async function checkBlocks(ctx) {
  const at = await locate(ctx, "blocks");
  if (!at) return result("missing");
  const ver = await run(ctx, at.bin, ["--version"]);
  const version = ver.code === 0 ? (/\d+\.\d+\.\d+[\w.-]*/.exec(ver.text)?.[0] ?? "-") : "-";
  const fix = "caveman doctor, then caveman setup --yes";
  // Only ever in a temporary repo: `init` writes files into the repo it runs in.
  return withTemp(async (dir) => {
    if (!(await gitRepo(ctx, dir))) return result("limited", version, "not smoke-tested: git is needed");
    for (const args of [["init"], ["add", "json-peek"]]) {
      const res = await run(ctx, at.bin, args, { cwd: dir, env: probeEnv(ctx) });
      if (res.code === 0) continue;
      if (/Python 3\.10/i.test(res.text)) {
        const { newTerminal } = await checkPython(ctx, run);
        return result("limited", version, newTerminal ? "Python is already fixed in your user Path: open a new terminal and restart your agents" : "needs Python 3.10+");
      }
      return broken(res, fix, version);
    }
    return result("ok", version, at.offPath ? `in ${at.offPath} (not on PATH); per repo: caveman-blocks init` : "per repo: caveman-blocks init");
  });
}

export async function checkCodegraph(ctx) {
  const at = await locate(ctx, "codegraph");
  if (!at) return result("missing");
  const fix = "reinstall from https://github.com/colbymchenry/codegraph, then run crew setup";
  const ver = await run(ctx, at.bin, ["--version"]);
  if (ver.code !== 0) return broken(ver, fix);
  const version = /\d+\.\d+\.\d+[\w.-]*/.exec(ver.text)?.[0] ?? "-";
  return withTemp(async (dir) => {
    if (!(await gitRepo(ctx, dir))) return result("limited", version, "not smoke-tested: git is needed");
    const smoke = { cwd: dir };
    writeFileSync(join(dir, "probe.js"), "export function crewSmokeProbe(a) {\n  return a;\n}\n");
    const init = await run(ctx, at.bin, ["init", "--yes", "--local-only"], smoke);
    const query = init.code === 0 ? await run(ctx, at.bin, ["query", "crewSmokeProbe", "--json"], smoke) : init;
    const found = query.code === 0 && query.stdout.toString("utf8").includes('"crewSmokeProbe"');
    // Stops a daemon that would hold the temporary folder.
    if (init.code === 0) await run(ctx, at.bin, ["uninit", "--force"], smoke);
    if (!found) return broken(query, fix, version, "smoke test failed: ");
    const notes = [at.offPath ? await codegraphPathNote(ctx, at.offPath) : "", pinNote(version, CODEGRAPH_VERSION)].filter(Boolean);
    return result(at.offPath ? "limited" : "ok", version, notes.join("; "));
  });
}

const CHECKS = { caveman: checkCaveman, blocks: checkBlocks, python: (ctx) => checkPython(ctx, run), codegraph: checkCodegraph };

async function checkAll(ctx, tools) {
  // caveman first in the list: it may add the pnpm bin folder to PATH.
  const results = await Promise.all(tools.map((t) => CHECKS[t](ctx)));
  return new Map(tools.map((t, i) => [t, results[i]]));
}

// What to do for the missing tools. Adds a note to the state of a tool that gets no step.
function makePlan(ctx, state, { selected, only, assumeYes }) {
  const plan = { main: [], configure: false, blocks: null, python: null };
  const note = (tool, text) => (state.get(tool).note = text);
  const missing = (tool) => selected.includes(tool) && state.get(tool).state === "missing";

  if (missing("caveman")) {
    if (find(ctx, "pnpm")) plan.main.push("caveman");
    else note("caveman", PNPM_HELP);
  }
  // Installed but never set up: only `caveman setup`, never another version.
  plan.configure = selected.includes("caveman") && state.get("caveman").state === "unconfigured";
  if (missing("blocks")) {
    const caveman = state.get("caveman").state;
    if (plan.main.includes("caveman") || plan.configure) note("blocks", "comes with caveman");
    else if (caveman === "ok" || caveman === "limited") {
      note("blocks", "run `caveman setup --yes` (or: crew setup --yes --only blocks)");
      // With --yes only when the user named blocks: caveman setup can turn modules back on.
      if (!assumeYes || only?.includes("blocks")) plan.blocks = true;
    } else note("blocks", `comes with caveman (${caveman}): fix or install caveman first (crew setup --only caveman,blocks)`);
  }
  if (missing("codegraph")) plan.main.push("codegraph");
  return plan;
}

const codegraphScript = (ctx) => (ctx.win ? "install.ps1" : "install.sh");

function printPlan(ctx, plan) {
  ctx.log("\nPlan:");
  if (plan.main.includes("caveman")) {
    ctx.log(`  caveman ${CAVEMAN_VERSION} (and caveman-blocks), from the pnpm registry:`);
    ctx.log(`    pnpm add -g ${CAVEMAN_PACKAGE}`);
    ctx.log("    caveman setup --yes");
  }
  if (plan.configure) {
    ctx.log("  caveman is installed but not set up (no upgrade; caveman-blocks comes with it):");
    ctx.log("    caveman setup --yes");
  }
  if (plan.main.includes("codegraph")) {
    const script = codegraphScript(ctx);
    ctx.log(`  codegraph ${CODEGRAPH_VERSION}:`);
    ctx.log(`    download ${CODEGRAPH_URL}/${script} (installer script SHA-256 ${ctx.hashes[script]})`);
    ctx.log("    the CodeGraph bundle that script gets from GitHub Releases is not verified by us");
    ctx.log(`    run it with CODEGRAPH_VERSION=v${CODEGRAPH_VERSION}`);
    ctx.log("    codegraph install --yes   (wires the agents it finds, for all projects)");
  }
  if (plan.blocks) {
    ctx.log("  caveman-blocks (separate step):");
    ctx.log("    caveman setup --yes");
    ctx.log(`    ${BLOCKS_WARNING}`);
  }
  if (plan.python) {
    ctx.log("  Python 3.10+ (caveman-blocks needs it):");
    for (const line of plan.python.lines) ctx.log(`    ${line}`);
  }
  if (plan.main.length || plan.configure || plan.blocks) ctx.log(WARNING);
}

async function cavemanPreview(ctx) {
  const at = await locate(ctx, "caveman");
  if (!at) return;
  // Another version may not know --dry-run and do the real thing.
  const ver = await run(ctx, at.bin, ["--version"]);
  if (ver.code !== 0 || /\d+\.\d+\.\d+[\w.-]*/.exec(ver.text)?.[0] !== CAVEMAN_VERSION) return;
  ctx.log("\n$ caveman setup --yes --dry-run");
  const res = await run(ctx, at.bin, ["setup", "--yes", "--dry-run"]);
  ctx.log(res.stdout.toString("utf8").trimEnd() || tail(res));
}

// Runs one install command and shows its output. Returns null, or why it failed.
async function step(ctx, label, bin, args, env = ctx.env) {
  ctx.log(`\n$ ${label}`);
  const res = await run(ctx, bin, args, { timeout: ctx.timeouts.install, env, echo: true });
  if (res.code === 0) return null;
  if (res.text.includes("ERR_PNPM_NO_GLOBAL_BIN_DIR")) return NO_GLOBAL_BIN;
  return `${label} failed: ${tail(res)}`;
}

async function cavemanSetup(ctx) {
  const at = await locate(ctx, "caveman");
  if (!at) return "caveman not found after pnpm add: check `pnpm bin -g`";
  if (at.offPath) addToPath(ctx, at.offPath);
  // Never `--only`: it turns every other module off and removes the Claude wiring.
  return step(ctx, "caveman setup --yes", at.bin, ["setup", "--yes"]);
}

async function installCaveman(ctx) {
  const dir = await pnpmBinDir(ctx);
  if (dir) addToPath(ctx, dir);
  const failed = await step(ctx, `pnpm add -g ${CAVEMAN_PACKAGE}`, find(ctx, "pnpm"), ["add", "-g", CAVEMAN_PACKAGE]);
  if (failed) return failed;
  await cavemanPreview(ctx);
  return cavemanSetup(ctx);
}

async function installCodegraph(ctx) {
  const script = codegraphScript(ctx);
  const url = `${CODEGRAPH_URL}/${script}`;
  ctx.log(`\nDownloading ${url}`);
  let body;
  try {
    body = await ctx.download(url, ctx.timeouts.install);
  } catch (error) {
    return `download failed: ${error.message}`;
  }
  const hash = createHash("sha256").update(body).digest("hex");
  if (hash !== ctx.hashes[script]) return `refused ${script}: SHA-256 ${hash} does not match the pinned value`;
  const failed = await withTemp(async (dir) => {
    const file = join(dir, script);
    writeFileSync(file, body, { mode: 0o600 });
    chmodSync(file, 0o600);
    const env = { ...ctx.env, CODEGRAPH_VERSION: `v${CODEGRAPH_VERSION}` };
    let shell = find(ctx, "sh");
    let args = [file];
    if (ctx.win) {
      shell = ctx.powershell ?? join(ctx.env.SYSTEMROOT || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file];
      // Windows PowerShell must not load the modules of a PowerShell 7 parent.
      for (const key of Object.keys(env)) if (key.toUpperCase() === "PSMODULEPATH") delete env[key];
    }
    if (!shell) return "sh not found";
    return step(ctx, `${script} (CodeGraph v${CODEGRAPH_VERSION})`, shell, args, env);
  });
  if (failed) return failed;
  const at = await locate(ctx, "codegraph");
  if (!at) return "codegraph not found after its installer ran";
  if (at.offPath) addToPath(ctx, at.offPath);
  return step(ctx, "codegraph install --yes", at.bin, ["install", "--yes"]);
}

export function printRows(ctx, header, rows) {
  const all = [header, ...rows.map((r) => r.map(clean))];
  const widths = header.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  ctx.log("");
  for (const r of all) ctx.log(r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd());
}

function printTable(ctx, state, selected) {
  const row = (t) => [NAMES[t], state.get(t).state, state.get(t).version, state.get(t).note];
  printRows(ctx, ["tool", "state", "version", "note"], selected.map(row));
  for (const t of selected) {
    if (state.get(t).detail) ctx.log(`\nOutput of ${NAMES[t]}:\n${state.get(t).detail}`);
  }
}

export async function ownedByPnpm(ctx, at) {
  const dir = await pnpmBinDir(ctx);
  const real = (p) => (existsSync(p) ? realpathSync(p) : p);
  return Boolean(at && dir && samePath(real(dirname(at.bin)), real(dir)));
}

// caveman setup ran and there is still no caveman-blocks: an older caveman does not bring it.
async function blocksStillMissing(ctx, version, plan) {
  if (!plan.configure || version === CAVEMAN_VERSION) return "run `caveman setup --yes`";
  return (await ownedByPnpm(ctx, await locate(ctx, "caveman")))
    ? `update caveman: pnpm add -g ${CAVEMAN_PACKAGE}`
    : "update caveman with the package manager you installed it with";
}

// opts: only, check, yes, dryRun, isTTY, confirm, plus test hooks (env, platform, log, download, hashes,
// nodeVersion, timeouts, powershell, persistedPath, machinePath, addUserPath). Returns the exit code.
export async function runSetup(opts = {}) {
  const ctx = context(opts);
  let selected = TOOLS.filter((t) => !opts.only?.length || opts.only.includes(t));
  // blocks depends on caveman, so caveman is always checked.
  const checked = selected.includes("blocks") && !selected.includes("caveman") ? ["caveman", ...selected] : selected;
  noteDropped(ctx);
  ctx.log("Checking (with smoke tests in temporary folders)...");
  const state = await checkAll(ctx, checked);
  // Python matters only to caveman-blocks: without it, and without --only python, it is left out.
  const wantsPython = (installing) => Boolean(opts.only?.includes("python")) || installing || state.get("blocks")?.state !== "missing";
  const leaveOutPython = (installing) => {
    if (!wantsPython(installing)) selected = selected.filter((t) => t !== "python");
  };
  const finish = () => {
    printTable(ctx, state, selected);
    const ok = selected.every((t) => ["ok", "limited"].includes(state.get(t).state));
    if (ok && !opts.check) ctx.log("\nNext: run `crew init` inside a repo to set it up.");
    return ok ? 0 : 1;
  };
  if (opts.check) {
    leaveOutPython(false);
    return finish();
  }

  const assumeYes = Boolean(opts.yes);
  const plan = makePlan(ctx, state, { selected, only: opts.only, assumeYes });
  const bringsBlocks = () => plan.main.includes("caveman") || plan.configure || Boolean(plan.blocks);
  leaveOutPython(bringsBlocks());
  if (selected.includes("python") && state.get("python").state !== "ok") {
    const python = await planPython(ctx, run, state.get("python"));
    if (python.needs) Object.assign(state.get("python"), { state: "needs action", note: [state.get("python").note, python.needs].join("; ") });
    else plan.python = python;
  }
  if (!plan.main.length && !plan.configure && !plan.blocks && !plan.python) {
    ctx.log("Nothing to install.");
    return finish();
  }
  printTable(ctx, state, selected);
  printPlan(ctx, plan);
  if (plan.blocks || plan.configure) await cavemanPreview(ctx);
  if (opts.dryRun) {
    ctx.log("\nDry run: nothing changed.");
    return 0;
  }

  if (!assumeYes) {
    if (!opts.isTTY) {
      ctx.log("\nNothing changed: no terminal to ask. Run again with --yes.");
      return 1;
    }
    if (plan.main.length && !(await opts.confirm(`Install ${plan.main.map((t) => NAMES[t]).join(" and ")}?`))) plan.main = [];
    if (plan.configure && !(await opts.confirm("Set up the installed caveman with `caveman setup --yes`?"))) plan.configure = false;
    if (plan.blocks && !(await opts.confirm("Run `caveman setup --yes` to get caveman-blocks? It can turn modules back on."))) plan.blocks = null;
    // A declined caveman can leave nothing that needs Python.
    if (plan.python && (!wantsPython(bringsBlocks()) || !(await opts.confirm(plan.python.question)))) plan.python = null;
    if (!plan.main.length && !plan.configure && !plan.blocks && !plan.python) {
      ctx.log("Nothing changed.");
      return finish();
    }
  }

  const failures = new Map();
  const attempt = async (tool, install) => {
    try {
      const why = await install(ctx);
      if (why) failures.set(tool, why);
    } catch (error) {
      failures.set(tool, error.message);
    }
  };
  if (plan.main.includes("caveman")) await attempt("caveman", installCaveman);
  if (plan.configure) await attempt("caveman", cavemanSetup);
  if (plan.blocks) await attempt("blocks", cavemanSetup);
  let python = { note: "", needs: "" };
  if (plan.python) {
    await attempt("python", async () => {
      python = await fixPython(ctx, run, plan.python);
      return python.why;
    });
  }
  if (plan.main.includes("codegraph")) await attempt("codegraph", installCodegraph);

  const caveman = plan.configure || plan.main.includes("caveman");
  const again = [...plan.main, ...(plan.configure ? ["caveman"] : []), ...(plan.blocks ? ["blocks"] : [])];
  if (plan.python) again.push("python");
  if ((caveman || plan.python) && checked.includes("blocks")) again.push("blocks");
  ctx.log("\nChecking again...");
  for (const [tool, res] of await checkAll(ctx, checked.filter((t) => again.includes(t)))) {
    const why = failures.get(tool);
    // A failed install step is a failure even when the binary answers.
    if (why) res.note = [why, res.note].filter(Boolean).join("; ");
    if (why && (res.state === "ok" || res.state === "limited")) res.state = "broken";
    if (tool === "python" && python.note) res.note = [res.note, python.note].filter(Boolean).join("; ");
    if (tool === "python" && python.needs && res.state !== "ok") Object.assign(res, { state: "needs action", note: python.needs });
    if (tool === "blocks" && res.state === "missing" && !why) res.note = await blocksStillMissing(ctx, state.get("caveman").version, plan);
    state.set(tool, res);
  }
  return finish();
}
