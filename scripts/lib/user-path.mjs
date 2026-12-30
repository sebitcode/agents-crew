// Puts a folder on the user's persistent PATH: the crew bin folder for scripts/install.mjs, and the
// Python folder (at the front) for `crew setup` and `crew update`. No dependencies.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { crewBinDir } from "../hooks/lib.mjs";
import { installedEntry } from "./claude-plugin.mjs";
import { ensureLauncher } from "./launcher.mjs";

const START = "# >>> agents-crew PATH >>>";
const END = "# <<< agents-crew PATH <<<";

// Windows PowerShell scripts. Single quotes only, no cmdlets; all data comes in through the environment.
// The value is read unexpanded and sent back as base64, so no console code page can damage it.
const READ = `$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:AGENTS_CREW_PATH_KEY)
if ($null -eq $key) { throw 'registry key not found' }
$kind = 'None'
$value = ''
if ($key.GetValueNames() -contains 'Path') {
  $kind = $key.GetValueKind('Path').ToString()
  $value = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
}
[Console]::Out.Write('PATH ' + $kind + ' ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value)))`;

// Reads the value again right before writing, so a change made since READ is never overwritten.
const WRITE = `$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:AGENTS_CREW_PATH_KEY, $true)
$kind = 'None'
$value = ''
if ($key.GetValueNames() -contains 'Path') {
  $kind = $key.GetValueKind('Path').ToString()
  $value = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
}
if ($kind -ne $env:AGENTS_CREW_PATH_OLD_KIND -or -not [string]::Equals($value, [string]$env:AGENTS_CREW_PATH_OLD, [StringComparison]::Ordinal)) {
  [Console]::Out.Write('CHANGED')
} else {
  $key.SetValue('Path', $env:AGENTS_CREW_PATH_VALUE, [Microsoft.Win32.RegistryValueKind]$env:AGENTS_CREW_PATH_KIND)
  [Console]::Out.Write('WROTE')
}
$key.Close()`;

// Deleting a variable that does not exist changes nothing, but makes Windows tell running programs
// that the environment changed. It can be slow when a program does not answer, so it runs on its own.
const REFRESH = `[Environment]::SetEnvironmentVariable('AGENTS_CREW_PATH_REFRESH', $null, 'User')`;

const lookup = (env, name) => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
};

// How Windows sees a PATH entry: variables expanded, no quotes, any slash, any case, no trailing slash.
const winEntry = (entry, env) =>
  entry
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/%([^%]+)%/g, (all, name) => lookup(env, name) ?? all)
    .replace(/\//g, "\\")
    .replace(/\\+$/, "")
    .toLowerCase();

const result = (status, extra = {}) => ({ status, files: [], reason: "", ...extra });

function addWindows(dir, { env, runner, key, front }) {
  if (dir.includes(";") || /%[^%]*%/.test(dir)) return result("failed", { reason: `unsafe folder name ${dir}` });
  const root = lookup(env, "SystemRoot");
  if (!root) return result("failed", { reason: "SystemRoot is not set" });
  const exe = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  // Never from the current folder: it may be a repo that ships programs or DLLs.
  const cwd = lookup(env, "USERPROFILE") || homedir();
  const powershell = (script, extra) => {
    const res = runner(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
      cwd,
      env: { ...env, AGENTS_CREW_PATH_KEY: key, ...extra },
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    if (res.error || res.status !== 0) {
      const why = res.error?.message || String(res.stderr ?? "").trim().split("\n")[0] || `exit ${res.status}`;
      throw new Error(`PowerShell failed: ${why.trim()}`);
    }
    return String(res.stdout ?? "");
  };
  const read = () => {
    const found = /^PATH (None|String|ExpandString) ([A-Za-z0-9+/=]*)\s*$/.exec(powershell(READ));
    return found && { kind: found[1], value: Buffer.from(found[2], "base64").toString("utf8") };
  };
  const wanted = winEntry(dir, env);
  const is = (e) => Boolean(e) && winEntry(e, env) === wanted;
  // With `front` only the first entry counts.
  const has = (value) => (front ? is(value.split(";").find(Boolean)) : value.split(";").some(is));
  // Best effort: the value is already stored, a new sign-in picks it up in any case.
  const added = () => {
    if (key === "Environment") {
      try {
        powershell(REFRESH);
      } catch {}
    }
    return result("added");
  };

  // Two tries: another program may change the Path between our read and our write.
  for (let attempt = 0; attempt < 2; attempt++) {
    const old = read();
    if (!old) return result("failed", { reason: "could not read the user Path" });
    const { kind, value } = old;
    if (has(value)) return result("already");
    let next = !value ? dir : `${value}${value.endsWith(";") ? "" : ";"}${dir}`;
    // Moved, not copied: every other entry stays as it is.
    if (front && value) next = [dir, ...value.split(";").filter((e) => !is(e))].join(";");
    if (next.length > 32_000) return result("failed", { reason: "the user Path is too long" });
    let said;
    try {
      said = powershell(WRITE, {
        AGENTS_CREW_PATH_OLD: value,
        AGENTS_CREW_PATH_OLD_KIND: kind,
        AGENTS_CREW_PATH_VALUE: next,
        AGENTS_CREW_PATH_KIND: kind === "None" ? "ExpandString" : kind,
      }).trim();
    } catch (error) {
      // A timeout can strike after the value was stored: look before reporting a failure.
      const now = read();
      if (now && has(now.value)) return added();
      throw error;
    }
    if (said === "WROTE") return added();
    if (said !== "CHANGED") return result("failed", { reason: "could not write the user Path" });
  }
  return result("failed", { reason: "the user Path kept changing while it was being written" });
}

// Shells that read ~/.profile. An empty SHELL counts as plain sh.
const PROFILE_SHELLS = ["", "sh", "dash", "ksh", "ash"];

// The profile files the user's shell reads, and the block to put in them.
// When that cannot be told for sure, `files` is empty and `reason` says why.
export function shellProfiles(dir, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  const shell = basename(env.SHELL || "");
  if (shell === "fish") {
    const q = `'${dir.replace(/[\\']/g, "\\$&")}'`;
    const file = join(env.XDG_CONFIG_HOME || join(home, ".config"), "fish", "conf.d", "agents-crew.fish");
    return { files: [file], block: `${START}\nif not contains -- ${q} $PATH\n    set -gx PATH $PATH ${q}\nend\n${END}\n` };
  }
  const q = `'${dir.replace(/'/g, "'\\''")}'`;
  const block = `${START}\ncase ":$PATH:" in\n  *:${q}:*) ;;\n  *) export PATH="$PATH":${q} ;;\nesac\n${END}\n`;
  const unknown = (reason) => ({ files: [], block: "", reason });
  let files = [join(home, ".profile")];
  if (shell === "zsh") {
    if (!env.ZDOTDIR) {
      let zshenv = "";
      try {
        zshenv = readFileSync(join(home, ".zshenv"), "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") return unknown(`could not read ~/.zshenv (${error.code})`);
      }
      if (zshenv.includes("ZDOTDIR")) return unknown("~/.zshenv sets ZDOTDIR, so the folder of .zshrc is not known");
    }
    files = [join(env.ZDOTDIR || home, ".zshrc")];
  } else if (shell === "bash") {
    files = [join(home, ".bashrc")];
    if (platform === "darwin") {
      const login = [".bash_profile", ".bash_login", ".profile"].map((n) => join(home, n));
      files.push(login.find((f) => existsSync(f)) ?? login[0]);
    }
  } else if (!PROFILE_SHELLS.includes(shell)) return unknown(`the shell ${shell} is not supported`);
  return { files, block };
}

// Appends only: existing bytes stay, and a symlinked profile stays a link.
function addPosix(dir, options) {
  if (/[\r\n:]/.test(dir)) return result("failed", { reason: `unsafe folder name ${JSON.stringify(dir)}` });
  const { files, block, reason } = shellProfiles(dir, options);
  if (reason) return result("failed", { reason });
  const written = [];
  const failed = [];
  for (const file of files) {
    try {
      let old = Buffer.alloc(0);
      try {
        old = readFileSync(file);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (old.includes(block)) continue;
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, (old.length && old.at(-1) !== 10 ? "\n" : "") + block);
      written.push(file);
    } catch (error) {
      failed.push({ file, reason: String(error?.message || error) });
    }
  }
  if (failed.length) {
    return result("failed", { files: written, failed, reason: failed.map((x) => `${x.file}: ${x.reason}`).join("; ") });
  }
  return written.length ? result("added", { files: written }) : result("already", { files });
}

// Adds dir to the user's persistent PATH. Returns { status: added | already | skipped | failed, files, reason }.
// A failed result can still list changed `files`, when another profile file failed (see `failed`).
// `front` (Windows only) puts dir first, moving it there when it is listed later.
// Never throws. `key` is the registry key under HKCU; only tests change it.
export function addToUserPath(dir, {
  platform = process.platform,
  env = process.env,
  home = env.HOME || homedir(),
  runner = spawnSync,
  key = "Environment",
  front = false,
} = {}) {
  try {
    if (!dir) return result("skipped", { reason: "no folder given" });
    if (platform === "win32") return addWindows(dir, { env, runner, key, front });
    if (front) return result("skipped", { reason: "only the Windows user Path can be reordered" });
    return addPosix(dir, { platform, env, home });
  } catch (error) {
    return result("failed", { reason: String(error?.message || error) });
  }
}

function manualStep(dir, platform) {
  return platform === "win32"
    ? `add this folder to your user Path (Start > "Edit environment variables for your account" > Path > New): ${dir}`
    : `add this folder to PATH in your shell's startup file (sh syntax: export PATH="$PATH:${dir}"): ${dir}`;
}

// The installer's last step: write the crew launcher for the installed Claude Code plugin, then put its
// folder on PATH. The installer may run from a temporary clone, so the launcher never points at that.
export function setupCrewCommand({
  targets,
  dry = false,
  noPath = false,
  env = process.env,
  platform = process.platform,
  home = env.HOME || homedir(),
  binDir = crewBinDir(),
  addPath = addToUserPath,
  log = console.log,
}) {
  if (!targets.includes("claude") && !targets.includes("codex")) return;
  const dir = resolve(binDir);
  const off = noPath || env.AGENTS_CREW_NO_PATH === "1";
  log("\n== crew command ==");

  let ready = false;
  if (targets.includes("claude") && !dry) {
    const entry = installedEntry(env);
    if (entry?.installPath && existsSync(join(entry.installPath, "scripts", "crew.mjs"))) {
      const made = ensureLauncher({ root: entry.installPath, version: entry.version, dir });
      ready = !made.skipped || made.skipped === "newer install present";
      if (!ready) log(`Could not write the crew launcher: ${made.skipped}`);
    }
  }
  if (dry && targets.includes("claude")) log(`would write the crew launcher into ${dir}`);
  else if (!ready) log("The first new chat writes the crew launcher.");

  if (off) {
    log(`PATH not changed (opted out). To run crew by name, ${manualStep(dir, platform)}`);
    return;
  }
  if (dry) {
    const profiles = platform === "win32" ? null : shellProfiles(dir, { platform, env, home });
    if (profiles?.reason) log(`would not change PATH: ${profiles.reason}. To run crew by name, ${manualStep(dir, platform)}`);
    else log(`would add ${dir} to ${profiles ? profiles.files.join(" and ") : "the user PATH"}`);
    return;
  }
  const r = addPath(dir, { platform, env, home });
  const where = platform === "win32" ? "the user PATH" : r.files.join(" and ");
  if (r.status === "added") log(`Added ${dir} to ${where}. Open a new terminal to use crew.`);
  else if (r.status === "already") log(`${dir} is already in ${where}. Open a new terminal if crew is not found.`);
  else if (r.files.length) {
    log(`Added ${dir} to ${where}. Open a new terminal to use crew.`);
    log(`Could not change ${r.reason}. In that file, ${manualStep(dir, platform)}`);
  } else log(`PATH not changed: ${r.reason}. To run crew by name, ${manualStep(dir, platform)}`);
}
