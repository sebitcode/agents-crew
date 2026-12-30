// Python 3.10+, which caveman-blocks needs: check, plan and repair, for `crew setup` and `crew update`.
// toolchain.mjs imports this file, so its `run` is passed in instead of imported. No dependencies.
import { lstatSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { tail } from "./format.mjs";
import { inside } from "./safety.mjs";
import { addToUserPath } from "./user-path.mjs";

const MANAGER_ID = "Python.PythonInstallManager";
const DOWNLOADS = "https://www.python.org/downloads/";
const WINGET_ARGS = ["install", "--id", MANAGER_ID, "-e", "--source", "winget", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"];

const separator = (ctx) => (ctx.win ? ";" : ":");
const localData = (ctx) => ctx.env.LOCALAPPDATA || join(ctx.home, "AppData", "Local");
const usable = (version) => {
  const [major, minor] = String(version).split(".").map(Number);
  return major > 3 || (major === 3 && minor >= 10);
};
const dirKey = (dir) => String(dir).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
// A folder that comes from a variable: never relative, never inside the current repo.
const safeDir = (ctx, dir) => isAbsolute(dir) && !(ctx.guard && inside(ctx.guard, dir));

// Never the venv of a repo: a Python Install Manager alias starts %VIRTUAL_ENV%\Scripts\python.exe.
const cleanEnv = (ctx, extra = {}) => ({
  ...Object.fromEntries(Object.entries(ctx.env).filter(([key]) => key.toUpperCase() !== "VIRTUAL_ENV")),
  ...extra,
});

// Why crew must not store `dir` first on the user Path, or "". Windows path rules, on every host.
export function unsafeFolder(dir, { local, home, cwd }) {
  const within = (root, path) => {
    const rest = win32.relative(root, path);
    return !/^\.\.(\\|$)/.test(rest) && !win32.isAbsolute(rest);
  };
  const usual = win32.join(home, "AppData", "Local");
  if (!/^[a-z]:[\\/]/i.test(dir)) return `${dir} is not a folder on a local drive`;
  if (win32.relative(usual, local) !== "") return `LOCALAPPDATA is not ${usual}`;
  if (cwd && within(cwd, dir) && !within(cwd, home)) return `${dir} is inside the current folder`;
  return "";
}

const noMove = (ctx, dir) =>
  ctx.env.AGENTS_CREW_NO_PATH === "1" ? "AGENTS_CREW_NO_PATH is set" : unsafeFolder(dir, { local: localData(ctx), home: ctx.home, cwd: ctx.cwd });
const byHand = (reason, dir) => `${reason}: put ${dir} first in your user Path yourself`;

// Like findOnPath, but it also sees a Windows app alias (the Store stub, winget, pymanager): that one
// cannot be stat'ed, only seen as a link, and other programs still run it.
function onPath(ctx, name, path = ctx.env.PATH) {
  const exts = ctx.win ? String(ctx.env.PATHEXT || ".exe;.cmd;.bat").toLowerCase().split(";").filter(Boolean) : [""];
  for (const raw of String(path ?? "").split(separator(ctx))) {
    const dir = ctx.win ? raw.replace(/^"(.*)"$/, "$1") : raw;
    if (!dir || !isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = join(dir, name + ext);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        try {
          if (ctx.win && lstatSync(file).isSymbolicLink()) return file;
        } catch {
          // Not here.
        }
      }
    }
  }
  return null;
}

// winget and pymanager: on PATH, else in the folder of the Windows app aliases.
function app(ctx, name) {
  const found = onPath(ctx, name);
  if (found || !ctx.win) return found;
  const dir = join(localData(ctx), "Microsoft", "WindowsApps");
  return safeDir(ctx, dir) ? onPath(ctx, name, dir) : null;
}

// For a child that may start Python only to look at it: a probe never installs a runtime.
export const probeEnv = (ctx) => cleanEnv(ctx, { PYTHON_MANAGER_AUTOMATIC_INSTALL: "false" });

async function versionOf(ctx, run, bin) {
  const res = await run(ctx, bin, ["--version"], { env: probeEnv(ctx) });
  return (res.code === 0 && /\bPython (\d+\.\d+\.\d+[\w.+-]*)/.exec(res.text)?.[1]) || null;
}

// The same lookup as caveman-blocks: the first python3 on the whole PATH, and only without any python3
// the first python. It does not go on to another one when that one is broken.
// `newTerminal`: ok only for a new terminal, this one still has the old PATH.
export async function checkPython(ctx, run) {
  const found = onPath(ctx, "python3") ?? onPath(ctx, "python");
  const version = found ? await versionOf(ctx, run, found) : null;
  if (usable(version)) return { state: "ok", version, note: "" };
  // Windows: where the Python Install Manager puts its python3. PATH may have it too late, or not at all.
  const dir = ctx.win ? join(localData(ctx), "Python", "bin") : null;
  const other = dir && safeDir(ctx, dir) ? onPath(ctx, "python3", dir) : null;
  if (other && !(found && dirKey(dirname(found)) === dirKey(dir))) {
    const better = await versionOf(ctx, run, other);
    if (usable(better)) {
      if (await fixedForNewTerminal(ctx, run, dir)) {
        return { state: "ok", version: better, note: "already fixed in your user Path: open a new terminal and restart your agents", newTerminal: true };
      }
      const note = found
        ? `${found} ${version ? `is ${version}` : "does not run"} and comes before ${other} (${better}) on PATH`
        : `${other} (${better}) is not on PATH`;
      return { state: "shadowed", version: version ?? "-", note, found, dir };
    }
  }
  if (version) return { state: "too old", version, note: `${found} is older than 3.10`, found };
  return { state: "missing", version: "-", note: found ? `${found} does not run` : "no python3 or python on PATH", found };
}

// Reads a stored Path value of Windows, read only. Null when it cannot be read.
async function registryPath(ctx, run, key) {
  const reg = join(ctx.env.SYSTEMROOT || "C:\\Windows", "System32", "reg.exe");
  const res = await run(ctx, reg, ["query", key, "/v", "Path"]);
  return /\bREG(?:_EXPAND)?_SZ\s+(.*)/i.exec(String(res.stdout ?? ""))?.[1]?.trim() ?? null;
}

// A new terminal searches the machine Path first, then the user Path.
const machinePath = (ctx, run) =>
  ctx.machinePath ? ctx.machinePath(ctx) : registryPath(ctx, run, "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment");
export const userPath = (ctx, run) => (ctx.persistedPath ? ctx.persistedPath(ctx) : registryPath(ctx, run, "HKCU\\Environment"));

const expand = (ctx, value) => String(value ?? "").replace(/%([^%;]+)%/g, (all, name) => ctx.env[name.toUpperCase()] ?? all);
export const listed = (ctx, value, dir) => expand(ctx, value).split(";").some((p) => p && dirKey(p) === dirKey(dir));

// Whether the stored Path already gives a new terminal the python3 of `dir`: this one is just old.
async function fixedForNewTerminal(ctx, run, dir) {
  const user = await userPath(ctx, run);
  if (!user || !listed(ctx, user, dir)) return false;
  const machine = await machinePath(ctx, run);
  if (machine === null) return false;
  const hit = onPath(ctx, "python3", `${expand(ctx, machine)};${expand(ctx, user)}`);
  return Boolean(hit) && dirKey(dirname(hit)) === dirKey(dir);
}

// macOS: what is left to do when brew's python3 is usable but another one is found first, else "".
async function brewBehind(ctx, run) {
  const brew = ctx.platform === "darwin" && app(ctx, "brew");
  if (!brew) return "";
  const dir = dirname(brew);
  const theirs = onPath(ctx, "python3", dir);
  const version = theirs ? await versionOf(ctx, run, theirs) : null;
  return usable(version) ? `put ${dir} first on PATH: its python3 is ${version}` : "";
}

// What would repair `check`, a result of checkPython that is not ok. `needs`: crew cannot do it, and why.
// `lines` is the plan as shown to the user.
export async function planPython(ctx, run, check) {
  const plan = { steps: [], dir: null, needs: "", lines: [], question: "" };
  const needs = (text) => ({ ...plan, needs: text });
  if (ctx.win) {
    // Only a python3 there is in the way: any python3 on PATH wins over every python.
    if (check.found && /^python3/i.test(basename(check.found)) && listed(ctx, await machinePath(ctx, run), dirname(check.found))) {
      return needs(`${check.found} is in the machine Path, which comes before your user Path: remove or update that Python yourself`);
    }
    if (check.state === "shadowed") {
      const reason = noMove(ctx, check.dir);
      if (reason) return needs(byHand(reason, check.dir));
      plan.dir = check.dir;
      plan.lines = [`move ${check.dir} to the front of your user Path`];
      plan.question = `Move ${check.dir} to the front of your user Path, so that caveman-blocks finds its python3? Other programs then get that python and python3 too.`;
      return plan;
    }
    if (!app(ctx, "pymanager")) {
      if (!app(ctx, "winget")) return needs(`winget not found: install Python 3.10+ from ${DOWNLOADS}`);
      plan.steps.push({ tool: "winget", args: WINGET_ARGS });
    }
    plan.steps.push({ tool: "pymanager", args: ["install", "--yes", "3"] });
    plan.dir = join(localData(ctx), "Python", "bin");
  } else if (ctx.platform === "darwin" && app(ctx, "brew")) {
    const first = await brewBehind(ctx, run);
    if (first) return needs(first);
    plan.steps.push({ tool: "brew", args: ["install", "python"] });
  } else {
    const how = ctx.platform === "darwin" ? `install Python 3.10+ from ${DOWNLOADS}` : "install Python 3.10+ with your package manager";
    return needs(`${how}, then run crew setup again`);
  }
  plan.lines = plan.steps.map((s) => `${s.tool} ${s.args.join(" ")}`);
  plan.question = "Install Python 3.10+ for caveman-blocks?";
  if (plan.dir) {
    const reason = noMove(ctx, plan.dir);
    const then = reason ? byHand(reason, plan.dir) : `move ${plan.dir} to the front of your user Path`;
    plan.lines.push(`if python3 then still is not found first: ${then}`);
    if (!reason) plan.question += " If needed, its folder goes first on your user Path: other programs then get that python and python3 too.";
    if (plan.steps.some((s) => s.tool === "winget")) plan.question += " This accepts the winget agreements.";
  }
  return plan;
}

// PATH of later children: dir first, once.
function frontOfPath(ctx, dir) {
  const rest = String(ctx.env.PATH ?? "").split(separator(ctx)).filter((p) => p && dirKey(p) !== dirKey(dir));
  ctx.env.PATH = [dir, ...rest].join(separator(ctx));
}

// Runs the plan. Returns { why, note, needs }: why it failed (or null), what to tell the user after it
// worked, and the step that is left to the user.
// Success is only what a new checkPython says afterwards.
export async function fixPython(ctx, run, plan) {
  const outcome = (more) => ({ why: null, note: "", needs: "", ...more });
  for (const { tool, args } of plan.steps) {
    const label = `${tool} ${args.join(" ")}`;
    const bin = app(ctx, tool);
    if (!bin) return outcome({ why: `${tool} not found: open a new terminal and run it again` });
    ctx.log(`\n$ ${label}`);
    const res = await run(ctx, bin, args, { env: cleanEnv(ctx), timeout: ctx.timeouts.install, echo: true });
    if (res.code !== 0) {
      return outcome({ why: `${label} failed: ${tail(res)}` });
    }
  }
  const now = await checkPython(ctx, run);
  if (now.state === "ok") return outcome();
  if (now.state !== "shadowed") return outcome({ needs: await brewBehind(ctx, run) });
  const reason = noMove(ctx, now.dir);
  if (reason) return outcome({ needs: byHand(reason, now.dir) });
  const added = (ctx.addUserPath ?? addToUserPath)(now.dir, { front: true, platform: ctx.platform, env: ctx.env });
  if (added.status !== "added" && added.status !== "already") return outcome({ why: `user Path not changed: ${added.reason}` });
  ctx.log(`\n${added.status === "added" ? "Moved" : "Already first:"} ${now.dir} ${added.status === "added" ? "to the front of" : "in"} your user Path.`);
  frontOfPath(ctx, now.dir);
  return outcome({ note: "open a new terminal and restart your agents" });
}
