#!/usr/bin/env node
// Install this plugin's skills, agents and commands into OpenCode.
//
// The plugin's files are written in Claude Code format. This script copies
// them into OpenCode's discovery folders, namespaced under the plugin slug,
// and converts agent/command frontmatter to OpenCode's fields.
// Agents come from the live catalog: user overrides and new user agents win,
// disabled roles are skipped (and removed if installed before).
//
// Usage:
//   pnpm opencode:install --global      # into $XDG_CONFIG_HOME/opencode, or ~/.config/opencode
//   pnpm opencode:install --dest DIR    # into DIR (for example <project>/.opencode)
//   pnpm opencode:uninstall --global    # remove what was installed (also accepts --dest)
//   --only skills,agents,commands       # limit the kinds (repeatable)
// With no option, it installs into ./.opencode of the current directory.
// Each install target is recorded in <log dir>/opencode-installs.json.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentCatalog, logDir } from "./hooks/lib.mjs";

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

const sameDest = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function recordFile() {
  return join(logDir(), "opencode-installs.json");
}

function readRecord() {
  try {
    const data = JSON.parse(readFileSync(recordFile(), "utf8"));
    return Array.isArray(data?.targets) ? data.targets.filter((t) => t && typeof t.dest === "string") : [];
  } catch {
    return [];
  }
}

// OpenCode's global config folder.
export const opencodeConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");

// Destinations where the installer last wrote, so later agent edits can refresh them.
export function readInstallTargets() {
  return readRecord().map((t) => t.dest);
}

function updateRecord(dest, uninstall) {
  try {
    const targets = readRecord().filter((t) => !sameDest(t.dest, dest));
    if (!uninstall) targets.push({ dest, at: new Date().toISOString() });
    const file = recordFile();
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
    writeFileSync(join(target, `${id}.md`), convert(readFileSync(file, "utf8"), "agents"));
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
        cpSync(source, target, { recursive: true });
        installed[kind] = readdirSync(source).length;
      } else {
        const files = readdirSync(source).filter((name) => name.endsWith(".md"));
        for (const file of files) {
          writeFileSync(join(target, file), convert(readFileSync(join(source, file), "utf8"), kind));
        }
        installed[kind] = files.length;
      }
    }
    console.log(`installed ${kind} -> ${target}`);
  }

  if (!uninstall || kinds.length === KINDS.length) updateRecord(dest, uninstall);
  return { dest, installed, removed };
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
  installOpenCode({ dest, only, uninstall: args.includes("--uninstall") });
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
