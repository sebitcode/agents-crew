#!/usr/bin/env node
// Install this plugin's skills, agents and commands into OpenCode.
//
// The plugin's files are written in Claude Code format. This script copies
// them into OpenCode's discovery folders, namespaced under the plugin slug,
// and converts agent/command frontmatter to OpenCode's fields.
// Agents come from the live catalog: user overrides and new user agents win,
// disabled roles are skipped (and removed if installed before).
// In commands, ${CLAUDE_PLUGIN_ROOT} becomes the absolute path of the folder this script runs from:
// OpenCode does not expand it. If that folder is moved or deleted, install again.
//
// Usage:
//   pnpm opencode:install --global      # into $XDG_CONFIG_HOME/opencode, or ~/.config/opencode
//   pnpm opencode:install --dest DIR    # into DIR (for example <project>/.opencode)
//   pnpm opencode:uninstall --global    # remove what was installed (also accepts --dest)
//   --only skills,agents,commands       # limit the kinds (repeatable)
// With no option, it installs into ./.opencode of the current directory.
// Each install target is recorded in <log dir>/opencode-installs.json.

import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentCatalog, logDir } from "./hooks/lib.mjs";
import { stateProblem } from "./lib/agents.mjs";
import { inside } from "./lib/safety.mjs";

const SLUG = "agents-crew";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Each kind is installed into <dest>/<kind>/<SLUG>/, so ids become "<SLUG>/<name>".
const KINDS = ["skills", "agents", "commands"];

// Claude Code frontmatter keys that OpenCode does not use or reads differently, per kind.
const DROP = {
  agents: new Set(["name", "tools", "model", "color"]),
  commands: new Set(["argument-hint", "allowed-tools", "model", "disable-model-invocation"]),
};

// Frontmatter keys added when missing, per kind.
const ADD = {
  agents: [["mode", "subagent"]],
  commands: [],
};

function convert(text, kind) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return text;
  const [, header, body] = match;
  // Drop a key together with its continuation lines (indented or YAML list items).
  const lines = [];
  let dropping = false;
  for (const line of header.split(/\r?\n/)) {
    const key = line.match(/^([A-Za-z0-9_-]+):/)?.[1];
    if (key) dropping = DROP[kind].has(key);
    else if (!/^(\s|-\s)/.test(line)) dropping = false;
    if (!dropping) lines.push(line);
  }
  for (const [key, value] of ADD[kind]) {
    if (!lines.some((line) => line.startsWith(`${key}:`))) lines.push(`${key}: ${value}`);
  }
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

// OpenCode names a command <folder>/<name>, not <plugin>:<name>. "agents-crew:<role>" without "/" stays.
const commandIds = (text) => text.replace(/\/agents-crew:(?=[a-z<*])/g, "/agents-crew/");

// Plain files only: a link would be written through. (readdirSync's recursive needs Node 18.17.)
function renameCommandIds(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) renameCommandIds(path);
    else if (entry.isFile() && entry.name.endsWith(".md")) writeFileSync(path, commandIds(readFileSync(path, "utf8")));
  }
}

const sameDest = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

// The same folder on disk, also through a link: Node gives ROOT as a real path.
const realPath = (path) => (existsSync(path) ? realpathSync.native(path) : path);
const sameFolder = (a, b) => sameDest(realPath(a), realPath(b));

// Two folders are deleted later: one under the system temp folder (the one-line installer downloads
// there) and a version folder of the Claude Code or Codex plugin cache (`crew update` runs from it).
// From those, the commands run a copy of the plugin kept in <dest>/agents-crew. A copy is removed with
// its target, so another target installed from it gets its own. The marker file says that the folder
// is ours to replace or remove: it could be a clone the user keeps there.
const COPIED = ["scripts", "agents", "commands", "skills", "hooks", ".claude-plugin", ".codex-plugin", "package.json", "LICENSE"];
const MARKER = ".agents-crew-runtime";

// The path goes between double quotes in a shell command. These would end the string or run code
// (PowerShell also takes curly quotes as double quotes).
const UNSAFE_IN_QUOTES = /["$`\\\r\n\u201c-\u201e]/;

const lstat = (path) => lstatSync(path, { throwIfNoEntry: false });

// A real folder with a real marker file. A link or junction is never followed.
const ourCopy = (copy) => Boolean(lstat(copy)?.isDirectory() && lstat(join(copy, MARKER))?.isFile());

// The installer deletes and writes under <dest>/<kind>/agents-crew: a link there would send that
// elsewhere. Only the global config folder may itself be a link, as dotfiles setups have it.
function refuseLinks(dest, kinds) {
  const paths = kinds.flatMap((kind) => [join(dest, kind), join(dest, kind, SLUG)]);
  // resolve drops a trailing separator, which would make lstat follow the link.
  if (!sameDest(resolve(dest), resolve(opencodeConfigDir()))) paths.unshift(resolve(dest));
  const link = paths.find((path) => lstat(path)?.isSymbolicLink());
  if (link) {
    throw new Error(`${link} is a link: the installer does not delete or write through links. Nothing was changed. Replace it with a real folder, or install into another folder.`);
  }
}

// Only the plugin's own kinds of file: a .env, key or dump lying in the folder must not travel.
const SHIPPED = /\.(mjs|js|css|html|json|md)$/;

function copyShipped(from, to) {
  cpSync(from, to, {
    recursive: true,
    filter: (path) => !basename(path).startsWith(".env") && (lstatSync(path).isDirectory() || SHIPPED.test(path) || basename(path) === "LICENSE"),
  });
}

// Every script that a command runs must be in the copy.
function checkCopy(copy) {
  for (const name of readdirSync(join(copy, "commands"))) {
    const text = readFileSync(join(copy, "commands", name), "utf8");
    for (const [, path] of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) {
      if (!existsSync(join(copy, path))) throw new Error(`${path}, which ${name} runs, is missing from the copy of ${ROOT}. Nothing was changed.`);
    }
  }
}

// Builds the new copy beside the old one and then swaps them, so a failure keeps the old one. That
// also holds if this script runs from the old copy under a name that sameFolder does not see through.
function replaceCopy(copy) {
  mkdirSync(dirname(copy), { recursive: true });
  const next = `${copy}.new-${process.pid}`;
  const old = `${copy}.old-${process.pid}`;
  mkdirSync(next);
  try {
    writeFileSync(join(next, MARKER), "");
    // A project's .opencode/ is often committed: the copy keeps itself out.
    writeFileSync(join(next, ".gitignore"), "*\n");
    for (const name of COPIED) {
      if (existsSync(join(ROOT, name))) copyShipped(join(ROOT, name), join(next, name));
    }
    checkCopy(next);
    if (lstat(copy)) renameSync(copy, old);
    try {
      renameSync(next, copy);
    } catch (error) {
      if (lstat(old)) renameSync(old, copy);
      throw error;
    }
  } finally {
    rmSync(next, { recursive: true, force: true });
  }
  try {
    rmSync(old, { recursive: true, force: true });
  } catch (error) {
    console.error(`warning: could not remove ${old}: ${error.message}`);
  }
}

// The folder the commands run their scripts from, made first when it is a copy. It refuses before
// the first write.
function scriptsRoot(dest) {
  const copy = join(dest, SLUG);
  const passing = inside(tmpdir(), ROOT) || ROOT.replaceAll("\\", "/").includes("/plugins/cache/") || existsSync(join(ROOT, MARKER));
  const root = passing ? copy : ROOT;
  // "/" works in every Windows shell.
  const path = process.platform === "win32" ? root.replaceAll("\\", "/") : root;
  if (UNSAFE_IN_QUOTES.test(path)) {
    throw new Error(`cannot write ${JSON.stringify(path)} into the commands: it holds a double quote, $, a backtick, a backslash or a line break. Use a folder without them.`);
  }
  if (!passing || sameFolder(copy, ROOT)) return path;
  if (lstat(copy) && !ourCopy(copy)) {
    throw new Error(`${copy} is a link, or was not made by this installer. Move it and install again.`);
  }
  replaceCopy(copy);
  console.log(`copied the scripts -> ${copy} (the installer runs from a folder that is deleted later)`);
  return path;
}

function recordFile() {
  return join(logDir(), "opencode-installs.json");
}

// The recorded targets: empty when there is no file, null when it is damaged. Other read errors throw.
function readRecord() {
  let text;
  try {
    text = readFileSync(recordFile(), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data?.targets)) return data.targets.filter((t) => t && typeof t.dest === "string");
  } catch {}
  return null;
}

// OpenCode's global config folder.
export const opencodeConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");

// Destinations where the installer last wrote, so later agent edits can refresh them.
let warned = false; // `crew update` reads more than once
export function readInstallTargets() {
  let problem = "is damaged";
  try {
    const targets = readRecord();
    if (targets) return targets.map((t) => t.dest);
  } catch (error) {
    problem = `cannot be read (${error.code ?? error.message})`;
  }
  if (!warned) console.error(`warning: ${recordFile()} ${problem}: the OpenCode targets in it are not updated. Run the installer again for each.`);
  warned = true;
  return [];
}

function updateRecord(dest, uninstall) {
  try {
    const file = recordFile();
    let recorded = readRecord();
    if (!recorded) {
      const aside = file.replace(/\.json$/, `.damaged-${Date.now()}.json`);
      copyFileSync(file, aside);
      console.error(`warning: ${file} is damaged; a copy is kept as ${aside}. Targets listed only there are forgotten: run the installer again for each of them.`);
      recorded = [];
    }
    const targets = recorded.filter((t) => !sameDest(t.dest, dest));
    if (!uninstall) targets.push({ dest, at: new Date().toISOString() });
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ targets }, null, 2) + "\n");
    renameSync(tmp, file);
  } catch (error) {
    console.error(`warning: could not record install target: ${error.message}`);
  }
}

function installAgents(target, removed) {
  const catalog = agentCatalog();
  mkdirSync(target, { recursive: true });
  let count = 0;
  for (const id of catalog.active) {
    const file = catalog.user.get(id) ?? catalog.plugin.get(id);
    if (!file) continue;
    const to = join(target, `${id}.md`);
    rmSync(to, { force: true }); // writing over a linked file would change what it links to
    writeFileSync(to, commandIds(convert(readFileSync(file, "utf8"), "agents")));
    count++;
  }
  // Drop files of roles now disabled or removed (only crew-*.md).
  for (const name of readdirSync(target)) {
    if (/^crew-.*\.md$/.test(name) && !catalog.active.has(name.slice(0, -3))) {
      rmSync(join(target, name), { force: true });
      removed.push(join(target, name));
    }
  }
  return count;
}

export function installOpenCode({ dest, only, uninstall = false } = {}) {
  dest = resolve(dest ?? ".opencode");
  const kinds = only?.length ? KINDS.filter((k) => only.includes(k)) : KINDS;
  const installed = {};
  const removed = [];

  refuseLinks(dest, kinds);
  // Skills and commands are deleted and written anew: a clone the user keeps there must survive.
  for (const kind of kinds) {
    const target = join(dest, kind, SLUG);
    if (kind !== "agents" || uninstall) {
      if (existsSync(join(target, ".git"))) throw new Error(`${target} holds a .git entry, so it may be your own clone. Move it away and run again. Nothing was changed.`);
    }
  }
  // A damaged agents.json reads as "nothing disabled": installing would bring disabled agents back.
  const problem = !uninstall && kinds.includes("agents") ? stateProblem() : null;
  if (problem) throw new Error(problem);
  const withCommands = kinds.includes("commands");
  const root = !uninstall && withCommands && existsSync(join(ROOT, "commands")) ? scriptsRoot(dest) : "";
  const copy = join(dest, SLUG);
  if (uninstall && withCommands && lstat(copy)) {
    if (ourCopy(copy)) {
      rmSync(copy, { recursive: true, force: true });
      removed.push(copy);
      console.log(`removed ${copy}`);
    } else {
      console.log(`kept ${copy}: it is a link, or this installer did not make it`);
    }
  }

  for (const kind of kinds) {
    const source = join(ROOT, kind);
    const target = join(dest, kind, SLUG);

    if (uninstall) {
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
        removed.push(target);
        console.log(`removed ${target}`);
      }
      continue;
    }

    if (kind === "agents") {
      installed[kind] = installAgents(target, removed);
    } else {
      if (!existsSync(source)) continue;
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      if (kind === "skills") {
        copyShipped(source, target);
        renameCommandIds(target);
        installed[kind] = readdirSync(source).length;
      } else {
        const files = readdirSync(source).filter((name) => name.endsWith(".md"));
        for (const file of files) {
          const text = commandIds(convert(readFileSync(join(source, file), "utf8"), kind));
          writeFileSync(join(target, file), text.replaceAll("${CLAUDE_PLUGIN_ROOT}", () => root));
        }
        installed[kind] = files.length;
      }
    }
    console.log(`installed ${kind} -> ${target}`);
  }

  if (!uninstall || kinds.length === KINDS.length) updateRecord(dest, uninstall);
  return { dest, installed, removed, root };
}

function main() {
  const args = process.argv.slice(2);
  let dest = resolve(".opencode");
  if (args.includes("--global")) dest = opencodeConfigDir();
  const destIndex = args.indexOf("--dest");
  if (destIndex !== -1) {
    if (!args[destIndex + 1]) {
      console.error("--dest needs a directory");
      process.exit(1);
    }
    dest = resolve(args[destIndex + 1]);
  }
  const only = [];
  args.forEach((arg, i) => {
    if (arg === "--only") only.push(...String(args[i + 1] ?? "").split(",").filter(Boolean));
  });
  if (args.includes("--only") && (!only.length || only.some((k) => !KINDS.includes(k)))) {
    console.error(`--only accepts: ${KINDS.join(", ")}`);
    process.exit(1);
  }
  try {
    installOpenCode({ dest, only, uninstall: args.includes("--uninstall") });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    let a = realpathSync(fileURLToPath(import.meta.url));
    let b = realpathSync(resolve(process.argv[1]));
    if (process.platform === "win32") {
      a = a.toLowerCase();
      b = b.toLowerCase();
    }
    return a === b;
  } catch {
    return false;
  }
}

if (isMain()) main();
