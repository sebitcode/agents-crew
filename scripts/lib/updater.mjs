// `crew update` core: update Claude Code, Codex, caveman, CodeGraph and the crew plugin, and repair the
// Python that caveman-blocks needs. Only what is installed is updated, never to an older version. Every import is static: the last
// step replaces the plugin's own folder. No dependencies.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { ROOT, crewBinDir } from "../hooks/lib.mjs";
import { readInstallTargets } from "../install-opencode.mjs";
import { SLUG, installedEntry, showCommand, updateSteps } from "./claude-plugin.mjs";
import { noteDropped } from "./safety.mjs";
import { codexHasPlugin, codexUpdateSteps } from "./codex-plugin.mjs";
import { ensureLauncher } from "./launcher.mjs";
import { checkPython, fixPython, planPython } from "./python.mjs";
import {
  CAVEMAN_VERSION, CODEGRAPH_VERSION, addToPath, checkBlocks, checkCaveman, checkCodegraph,
  clean, context, find, lines, locate, nodeTooOld, ownedByPnpm, printRows, run, tail,
} from "./toolchain.mjs";

export const TARGETS = ["claude", "codex", "caveman", "python", "codegraph", "crew"];
const NAMES = { claude: "Claude Code", codex: "Codex", caveman: "caveman", blocks: "caveman-blocks", python: "Python", codegraph: "codegraph", crew: "agents-crew" };
const PACKAGES = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex", caveman: "@caveman-ai/cli" };
const PLUGIN_URL = "https://raw.githubusercontent.com/sebitcode/agents-crew/main/.claude-plugin/plugin.json";
const LATEST_TIMEOUT = 10_000;
const SETUP_HINT = "not installed: crew setup installs it";
const WARNING =
  `Warning: this installs the LATEST versions. They may be newer than the ones we tested ` +
  `(caveman ${CAVEMAN_VERSION}, CodeGraph ${CODEGRAPH_VERSION}), and there is no automatic rollback.`;
// semver.org, without build metadata in the captured order.
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const FOUND = /\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?/;

export const isSemver = (v) => typeof v === "string" && SEMVER.test(v);

// True when version a is newer than b. Unknown versions are never newer.
export function newer(a, b) {
  if (!isSemver(a) || !isSemver(b)) return false;
  const split = (v) => {
    const plain = v.split("+")[0];
    const dash = plain.indexOf("-");
    return { core: (dash < 0 ? plain : plain.slice(0, dash)).split(".").map(Number), pre: dash < 0 ? [] : plain.slice(dash + 1).split(".") };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] > y.core[i];
  if (!x.pre.length || !y.pre.length) return !x.pre.length && y.pre.length > 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    if (x.pre[i] === undefined || y.pre[i] === undefined) return y.pre[i] === undefined;
    if (x.pre[i] !== y.pre[i]) return x.pre[i].localeCompare(y.pre[i], "en", { numeric: true }) > 0;
  }
  return false;
}

// True only when both versions are known and equal: then there is nothing to run.
const same = (a, b) => isSemver(a) && isSemver(b) && !newer(a, b) && !newer(b, a);

async function fetchVersion(ctx, url) {
  try {
    const version = JSON.parse((await ctx.download(url, LATEST_TIMEOUT)).toString("utf8")).version;
    return isSemver(version) ? version : "unknown";
  } catch {
    return "unknown";
  }
}
const npmLatest = (ctx, tool) => fetchVersion(ctx, `https://registry.npmjs.org/${PACKAGES[tool]}/latest`);

async function versionOfBin(ctx, bin) {
  const res = await run(ctx, bin, ["--version"]);
  if (res.code !== 0) return { version: "-", error: tail(res) };
  return { version: FOUND.exec(clean(res.stdout.toString("utf8")))?.[0] ?? "-" };
}

const skipped = (note, extra = {}) => ({ before: "-", latest: "-", skip: note, ...extra });

// Shows one command, runs it and echoes its output.
async function command(ctx, bin, args) {
  ctx.log(`\n$ ${binName(bin)} ${args.join(" ")}`);
  return run(ctx, bin, args, { timeout: ctx.timeouts.install, echo: true });
}
const binName = (bin) => bin.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, "");

const row = (result, after, note = "") => ({ result, after, note });
const changed = (before, after, note = "") => row(before === after ? "already latest" : "updated", after, note);

// An updater that exits 0 and leaves an older version did not do its job.
const stillOld = (version, latest, result = "needs action") => row(result, version, `still ${version}, latest is ${latest}`);

// Claude Code and Codex update themselves.
function agentTool(tool) {
  const binOf = (ctx) => (tool === "claude" && ctx.env.AGENTS_CREW_CLAUDE_BIN) || find(ctx, tool);
  return {
    async inspect(ctx) {
      const bin = binOf(ctx);
      if (!bin) return skipped("not installed", { missing: true });
      const [{ version }, latest] = await Promise.all([versionOfBin(ctx, bin), npmLatest(ctx, tool)]);
      // Claude Code has release channels: npm's latest is information only there.
      const ahead = tool === "codex" && newer(version, latest);
      return { bin, before: version, latest, commands: ahead || same(version, latest) ? [] : [`${tool} update`], note: ahead ? "newer than the latest release, not changed" : "" };
    },
    async update(ctx, info) {
      if (!info.commands.length) return row("already latest", info.before, info.note);
      const res = await command(ctx, info.bin, ["update"]);
      const { version, error } = await versionOfBin(ctx, info.bin);
      if (res.code !== 0) return row("failed", version, tail(res));
      if (error) return row("failed", version, `--version fails after the update: ${error}`);
      if (version === info.before && newer(info.latest, version)) {
        // Claude Code has release channels: there it is only a note.
        return stillOld(version, info.latest, tool === "claude" ? "already latest" : "needs action");
      }
      return changed(info.before, version);
    },
  };
}

const caveman = {
  async inspect(ctx) {
    if (nodeTooOld(ctx)) return skipped(`needs Node 22.13+, found ${ctx.nodeVersion}`, { missing: true });
    const at = await locate(ctx, "caveman");
    if (!at) return skipped(SETUP_HINT, { missing: true });
    if (at.offPath) addToPath(ctx, at.offPath);
    const [{ version }, latest, owned] = await Promise.all([versionOfBin(ctx, at.bin), npmLatest(ctx, "caveman"), ownedByPnpm(ctx, at)]);
    const info = { bin: at.bin, before: version, latest, owned, commands: ["caveman update"], note: "" };
    if (same(version, latest)) return { ...info, commands: [] };
    if (newer(version, latest)) return { ...info, commands: [], note: "newer than the latest release, not changed" };
    // latest is strict semver here, so it is safe as an argument.
    if (newer(latest, version)) {
      if (owned) info.commands.unshift(`pnpm add -g ${PACKAGES.caveman}@${latest}`);
      else info.note = "not installed with pnpm: update the CLI with the package manager you installed it with";
    }
    return info;
  },
  async update(ctx, info) {
    if (!info.commands.length) return row("already latest", info.before, info.note);
    if (info.commands.length > 1) {
      const res = await command(ctx, find(ctx, "pnpm"), ["add", "-g", `${PACKAGES.caveman}@${info.latest}`]);
      if (res.code !== 0) return row("failed", (await versionOfBin(ctx, info.bin)).version, `pnpm add failed: ${tail(res)}`);
    }
    // Never `caveman setup` here.
    const res = await command(ctx, info.bin, ["update"]);
    const check = await checkCaveman(ctx);
    const after = check.version;
    // caveman prints the command to run on the line after "is out".
    const all = lines(res.text);
    const out = all.findIndex((l) => l.includes("is out"));
    const hint = out < 0 ? "" : all.slice(out, out + 2).join(" ");
    const stale = newer(info.latest, info.before) && !info.owned;
    if (check.state === "broken") return row("failed", after, check.note);
    if (res.code !== 0 && !hint) return row("failed", after, `caveman update failed: ${tail(res)}`);
    if (hint || stale) return row("needs action", after, hint || info.note);
    if (after === info.before && newer(info.latest, after)) return stillOld(after, info.latest);
    return changed(info.before, after, check.state === "unconfigured" ? "not set up: crew setup configures it" : "");
  },
};

const CODEGRAPH_PACKAGE = "@colbymchenry/codegraph";
const BY_OWNER = "update it with the package manager you installed it with";

// How CodeGraph was installed, from the file `codegraph` resolves to. `codegraph upgrade` runs npm for
// a package install and does nothing for npx or a source checkout, so only its own bundle goes there.
async function codegraphMethod(ctx, at) {
  let real = at.bin;
  try {
    real = realpathSync(at.bin);
  } catch {
    // Keep the path as found.
  }
  const root = dirname(dirname(real));
  const inPackage = /[\\/]node_modules[\\/]/.test(real);
  if (!inPackage && basename(dirname(real)) === "bin" && existsSync(join(root, ctx.win ? "node.exe" : "node")) && existsSync(join(root, "lib", "dist"))) {
    return "bundle";
  }
  if (!(await ownedByPnpm(ctx, at))) return "other";
  // pnpm puts a shim script (or a link into the package) in its bin folder.
  let text = real;
  try {
    if (statSync(real).size < 65_536) text += readFileSync(real, "utf8");
  } catch {
    // Unreadable: the path alone decides.
  }
  return /@colbymchenry[\\/+]codegraph/.test(text) ? "pnpm" : "other";
}

const codegraph = {
  async inspect(ctx) {
    const at = await locate(ctx, "codegraph");
    if (!at) return skipped(SETUP_HINT, { missing: true });
    if (at.offPath) addToPath(ctx, at.offPath);
    const [{ version }, check, method] = await Promise.all([
      versionOfBin(ctx, at.bin),
      run(ctx, at.bin, ["upgrade", "--check"]),
      codegraphMethod(ctx, at),
    ]);
    const latest = check.code === 0 ? (/latest\s+v?(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)/i.exec(clean(check.text))?.[1] ?? "unknown") : "unknown";
    const info = { bin: at.bin, before: version, latest, method, commands: [], note: "" };
    if (newer(version, latest)) return { ...info, note: "newer than the latest release, not changed" };
    if (same(version, latest)) return info;
    if (method === "bundle") return { ...info, commands: ["codegraph upgrade"] };
    // latest is strict semver here, so it is safe as an argument.
    if (method === "pnpm" && isSemver(latest)) return { ...info, commands: [`pnpm add -g ${CODEGRAPH_PACKAGE}@${latest}`] };
    const needs = method === "pnpm" ? "latest version unknown: run crew update again later" : BY_OWNER;
    return { ...info, needs, note: needs };
  },
  async update(ctx, info) {
    if (info.needs) return row("needs action", info.before, info.needs);
    if (!info.commands.length) return row("already latest", info.before, info.note);
    const res =
      info.method === "bundle"
        ? await command(ctx, info.bin, ["upgrade"])
        : await command(ctx, find(ctx, "pnpm"), ["add", "-g", `${CODEGRAPH_PACKAGE}@${info.latest}`]);
    const check = await checkCodegraph(ctx);
    if (res.code !== 0) {
      return row("failed", check.version, `${tail(res)}${ctx.win ? ". Close open chats and run it again" : ""}`);
    }
    if (check.state === "broken") return row("failed", check.version, check.note);
    if (check.version === info.before && newer(info.latest, check.version)) return stillOld(check.version, info.latest);
    return changed(info.before, check.version, check.version === info.before ? "" : "rebuild your indexes: codegraph index");
  },
};

const versionOf = (root) => {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    return "unknown";
  }
};

// Marketplace name from a root like .../plugins/cache/<mkt>/agents-crew/<ver>.
function marketFromPath(root) {
  const parts = root.split(sep);
  const i = parts.lastIndexOf(SLUG);
  return i >= 2 && parts[i - 2] === "cache" ? parts[i - 1] : null;
}

function newestVersionDir(root) {
  try {
    const base = dirname(root);
    const dirs = readdirSync(base).filter((d) => /^\d/.test(d));
    dirs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return dirs.length ? join(base, dirs[dirs.length - 1]) : null;
  } catch {
    return null;
  }
}

function newInstall(ctx, root) {
  const e = installedEntry(ctx.env);
  if (e?.installPath && existsSync(e.installPath)) return { root: e.installPath, version: e.version ?? versionOf(e.installPath) };
  const dir = marketFromPath(root) ? newestVersionDir(root) : null;
  if (dir) return { root: dir, version: versionOf(dir) };
  return { root, version: versionOf(root) };
}

async function codexPlugin(ctx) {
  const bin = find(ctx, "codex");
  if (!bin) return { bin: null, has: false };
  const res = await run(ctx, bin, ["plugin", "list"]);
  return { bin, has: res.code === 0 && codexHasPlugin(clean(res.text)), error: res.code === 0 ? null : tail(res) };
}

const INSTALLER = "https://raw.githubusercontent.com/sebitcode/agents-crew/main/install";
const reinstallHint = (win) =>
  `run the installer again: ${win ? `irm ${INSTALLER}.ps1 | iex` : `curl -fsSL ${INSTALLER}.sh | bash`}` +
  " (a project install: from a clone, git pull, then pnpm opencode:install --dest <folder>)";

// The crew plugin: Claude Code, Codex, the launcher and the OpenCode copies.
async function updatePlugin(ctx, root, dry, latest = "unknown") {
  const before = installedEntry(ctx.env)?.version ?? versionOf(root);
  const gitHint = `git checkout: run \`git pull\` in ${root}`;
  if (existsSync(join(root, ".git"))) {
    ctx.log(`Running from a git checkout: run \`git pull\` in ${root}`);
    return { before, ...row("skipped", before, gitHint) };
  }
  let ok = true;
  // What the user still has to do.
  const todo = [];
  // Runs the steps in order and stops at the first failure.
  const steps = async (bin, list) => {
    for (const args of list) {
      ctx.log(showCommand(bin, args));
      if (dry) continue;
      const res = await run(ctx, bin, args, { timeout: ctx.timeouts.install, echo: true });
      if (res.code !== 0) {
        ctx.log(`failed: ${binName(bin)} ${args.join(" ")}: ${tail(res)}`);
        ok = false;
        return;
      }
    }
  };

  const codex = await codexPlugin(ctx);
  const entry = installedEntry(ctx.env);
  const market = entry ? entry.key.slice(SLUG.length + 1) : marketFromPath(root);
  const claude = ctx.env.AGENTS_CREW_CLAUDE_BIN || find(ctx, "claude");
  // A plugin that only Codex has is not updated through Claude Code.
  if (entry || !codex.has) {
    if (claude) await steps(claude, updateSteps(market));
    else {
      if (entry) todo.push("the plugin is installed in Claude Code, but claude is not on PATH");
      ctx.log("Claude Code not found on PATH. Run these yourself:");
      for (const s of updateSteps(market)) ctx.log(`  claude ${s.join(" ")}`);
    }
  }
  if (codex.has) await steps(codex.bin, codexUpdateSteps());
  else if (codex.error) {
    todo.push("codex plugin list failed");
    ctx.log(`Codex: could not list plugins (${codex.error}). Run: ${codexUpdateSteps().map((s) => `codex ${s.join(" ")}`).join("; ")}`);
  }
  else if (codex.bin) ctx.log("Codex: agents-crew is not installed there.");

  if (dry) return { before, ...row(todo.length ? "needs action" : "skipped", before, todo.join("; ") || "dry run") };

  const next = newInstall(ctx, root);
  try {
    ensureLauncher({ root: next.root, version: next.version, dir: crewBinDir() });
  } catch (err) {
    ctx.log(`warning: could not refresh the crew launcher: ${err.message}`);
  }

  for (const dest of readInstallTargets()) {
    const res = await run(ctx, process.execPath, [join(next.root, "scripts", "install-opencode.mjs"), "--dest", dest], {
      timeout: ctx.timeouts.install,
      echo: true,
    });
    if (res.code !== 0) {
      ctx.log(`failed: OpenCode reinstall into ${dest}`);
      ok = false;
    }
  }

  ctx.log(`agents-crew ${before} -> ${next.version}`);
  ctx.log("Restart open chats to load it.");
  if (!ok) return { before, ...row("failed", next.version, "see the output above") };
  if (todo.length) return { before, ...row("needs action", next.version, todo.join("; ")) };
  if (next.version === before && newer(latest, before)) {
    const still = stillOld(before, latest);
    // With OpenCode only, nothing above downloads the plugin: say what does.
    if (!entry && !codex.has && readInstallTargets().length) still.note += `: ${reinstallHint(ctx.win)}`;
    return { before, ...still };
  }
  return { before, ...changed(before, next.version) };
}

async function blocksVersion(ctx) {
  const at = await locate(ctx, "blocks");
  return at ? (await versionOfBin(ctx, at.bin)).version : "-";
}

// Not an updater: a Python that works is left as it is, another one is installed or repaired.
const python = {
  async inspect(ctx, { named }) {
    // Python matters only to caveman-blocks, unless the user named it.
    if (!named && !(await locate(ctx, "blocks"))) return skipped("only caveman-blocks needs it, and that is not installed");
    const check = await checkPython(ctx, run);
    const info = { before: check.version, latest: "-", status: check.state, commands: [], note: check.note };
    if (check.state === "ok") return info;
    const plan = await planPython(ctx, run, check);
    if (plan.needs) return { ...info, needs: plan.needs, note: [check.note, plan.needs].join("; ") };
    return { ...info, commands: plan.lines, plan };
  },
  async update(ctx, info) {
    if (info.needs) return row("needs action", info.before, info.needs);
    if (!info.plan) return row("ok", info.before, info.note);
    const done = await fixPython(ctx, run, info.plan);
    const check = await checkPython(ctx, run);
    if (done.needs && check.state !== "ok") return row("needs action", check.version, done.needs);
    if (done.why || check.state !== "ok") return row("failed", check.version, done.why ?? `still ${check.state}: ${check.note}`);
    return row("fixed", check.version, done.note || check.note);
  },
};

const TOOL = { claude: agentTool("claude"), codex: agentTool("codex"), caveman, python, codegraph };

async function inspectCrew(ctx, root) {
  const entry = installedEntry(ctx.env);
  const before = entry?.version ?? versionOf(root);
  const latest = await fetchVersion(ctx, PLUGIN_URL);
  if (existsSync(join(root, ".git"))) return { before, latest, commands: [], note: `git checkout: run \`git pull\` in ${root}` };
  if (newer(before, latest)) return { before, latest, commands: [], note: "newer than the latest release, not changed" };
  const codex = await codexPlugin(ctx);
  if (same(before, latest)) {
    // Only one copy's version is known here, so say that the others were not compared.
    const others = [(codex.has || codex.error) && "Codex", readInstallTargets().length && "OpenCode"].filter(Boolean);
    const note = others.length ? `${others.join(" and ")} copies not checked: crew update --only crew refreshes them` : "";
    return { before, latest, commands: [], note };
  }
  const market = entry ? entry.key.slice(SLUG.length + 1) : marketFromPath(root);
  const commands = [];
  if (entry || !codex.has) commands.push(...updateSteps(market).map((s) => `claude ${s.join(" ")}`));
  if (codex.has) commands.push(...codexUpdateSteps().map((s) => `codex ${s.join(" ")}`));
  commands.push("refresh the crew launcher");
  for (const dest of readInstallTargets()) commands.push(`reinstall OpenCode files in ${dest}`);
  return { before, latest, commands, note: "" };
}

const status = (info) => {
  if (info.skip) return "skipped";
  if (info.status) return info.status;
  if (newer(info.before, info.latest)) return "newer than latest";
  if (newer(info.latest, info.before)) return "update available";
  return info.latest === "unknown" ? "unknown" : "up to date";
};

// opts: only, check, yes, dryRun, isTTY, confirm, root, plus the test hooks of toolchain's context.
// Python has its own question.
// Returns the exit code.
export async function runUpdate(opts = {}) {
  const ctx = context(opts);
  const root = opts.root ?? ROOT;
  const only = opts.only?.length ? opts.only : null;

  // `--only crew` keeps the behaviour of the old `crew update`: no checks, no question.
  if (only && only.every((t) => t === "crew") && !opts.check) {
    const res = await updatePlugin(ctx, root, opts.dryRun);
    if (opts.dryRun && !existsSync(join(root, ".git"))) ctx.log("Dry run: nothing changed.");
    if (res.result === "needs action") ctx.log(`needs action: ${res.note}`);
    return res.result === "failed" || res.result === "needs action" ? 1 : 0;
  }

  const selected = TARGETS.filter((t) => !only || only.includes(t));
  noteDropped(ctx);
  ctx.log("Checking versions...");
  const inspected = new Map(
    await Promise.all(selected.map(async (t) => [t, await (t === "crew" ? inspectCrew(ctx, root) : TOOL[t].inspect(ctx, { named: Boolean(only) && only.includes(t) }))])),
  );
  // Something named in --only that is not there is a failure.
  const namedMissing = selected.filter((t) => only && inspected.get(t).missing);

  const versions = () => {
    printRows(ctx, ["tool", "installed", "latest", "status", "note"], selected.map((t) => {
      const i = inspected.get(t);
      return [NAMES[t], i.before, i.latest, status(i), i.skip ?? i.note];
    }));
  };
  if (opts.check) {
    const blocks = selected.includes("caveman") && !inspected.get("caveman").skip ? await checkBlocks(ctx) : null;
    versions();
    const why = blocks?.state === "limited" && blocks.note ? `: ${blocks.note}` : "";
    if (blocks) ctx.log(`caveman-blocks: ${blocks.version} (${blocks.state}${why}); no updater of its own`);
    return namedMissing.length ? 1 : 0;
  }

  versions();
  const planned = selected.filter((t) => inspected.get(t).commands?.length);
  if (!planned.length) {
    ctx.log("\nNothing to update.");
    const waiting = selected.filter((t) => inspected.get(t).needs);
    for (const t of waiting) ctx.log(`needs action: ${NAMES[t]}: ${inspected.get(t).needs}`);
    return namedMissing.length || waiting.length ? 1 : 0;
  }
  ctx.log("\nPlan:");
  for (const t of planned) for (const c of inspected.get(t).commands) ctx.log(`  ${c}`);
  if (planned.some((t) => t !== "python" || inspected.get(t).plan.steps.length)) ctx.log(WARNING);
  if (opts.dryRun) {
    ctx.log("\nDry run: nothing changed.");
    return namedMissing.length ? 1 : 0;
  }
  if (!opts.yes) {
    if (!opts.isTTY) {
      ctx.log("\nNothing changed: no terminal to ask. Run again with --yes.");
      return 1;
    }
    const tools = planned.filter((t) => t !== "python");
    let agreed = Boolean(tools.length) && (await opts.confirm(`Update ${tools.map((t) => NAMES[t]).join(", ")}?`));
    if (!agreed) for (const t of tools) Object.assign(inspected.get(t), { skip: "you said no" });
    if (planned.includes("python")) {
      const info = inspected.get("python");
      if (await opts.confirm(info.plan.question)) agreed = true;
      else info.skip = "you said no";
    }
    if (!agreed) {
      ctx.log("Nothing changed.");
      return 1;
    }
  }

  const rows = [];
  const add = (tool, before, res) => rows.push({ tool, before, ...res });
  // The caveman-blocks row comes after caveman and Python, which both change what it can do.
  const active = (t) => selected.includes(t) && !inspected.get(t).skip;
  const touchesBlocks = active("caveman") || (active("python") && Boolean(inspected.get("python").plan));
  const blocksAfter = selected.includes("python") ? "python" : "caveman";
  const blocksBefore = touchesBlocks ? await blocksVersion(ctx) : null;
  const addBlocks = async () => {
    const blocks = await checkBlocks(ctx).catch((error) => ({ state: "broken", version: "-", note: error.message }));
    const before = blocksBefore === "-" ? blocks.version : blocksBefore;
    if (blocks.state === "missing") add("blocks", "-", row("skipped", "-", SETUP_HINT));
    else if (blocks.state === "broken") add("blocks", before, row("failed", blocks.version, blocks.note));
    else add("blocks", before, row(before === blocks.version ? "checked" : "updated", blocks.version, blocks.state === "limited" ? blocks.note : ""));
  };
  // TARGETS order: crew is last because it replaces the plugin's own folder.
  for (const t of selected) {
    const info = inspected.get(t);
    let res;
    try {
      if (info.skip) res = row("skipped", "-", info.skip);
      else if (t === "crew") res = info.commands.length ? await updatePlugin(ctx, root, false, info.latest) : row(same(info.before, info.latest) && !existsSync(join(root, ".git")) ? "already latest" : "skipped", info.before, info.note);
      else res = await TOOL[t].update(ctx, info);
    } catch (error) {
      res = row("failed", "-", error.message);
    }
    add(t, info.before, res);
    if (touchesBlocks && t === blocksAfter) await addBlocks();
  }

  ctx.log("");
  printRows(ctx, ["tool", "result", "version", "note"], rows.map((r) => {
    const version = r.after && r.after !== "-" && r.after !== r.before ? `${r.before} -> ${r.after}` : r.before;
    return [NAMES[r.tool], r.result, version, r.note];
  }));
  return namedMissing.length || rows.some((r) => r.result === "failed" || r.result === "needs action") ? 1 : 0;
}
