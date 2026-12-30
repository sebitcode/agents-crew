// crew agents ...: list, add, edit and remove crew agents.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAgent, editAgent, getAgent, listAgents, removeAgent, resetAgent, setDisabled, stateProblem } from "../lib/agents.mjs";
import { assertLogDir } from "../hooks/lib.mjs";
import { openEditor, out, parseArgs, printJson, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew agents <command>

  list [--json]
  show <id> [--json]
  add <id> --description <text> [--tools a,b] [--body-file <path> | --body <text>]
  edit <id> [--description <text>] [--tools a,b] [--body-file <path> | --body <text>]
                          with no field options: open the agent in your editor
  rm <id> [--force]       delete a user agent; disable a plugin agent
  enable <id>
  disable <id> [--force]
  reset <id>              drop your override of a plugin agent`;

const SUBS = ["list", "show", "add", "edit", "rm", "enable", "disable", "reset"];
const NEXT = "Takes effect in the next chat.";
const FIELD_OPTS = ["description", "tools", "body-file", "body"];

const tools = (s) => String(s).split(",").map((t) => t.trim()).filter(Boolean);
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

function report(result) {
  const s = result.sync;
  if (s && s.error) out(`warning: sync failed: ${s.error}`);
  else if (s) {
    for (const c of s.conflicts ?? []) out(`conflict: ${typeof c === "string" ? c : JSON.stringify(c)}`);
    for (const id of s.invalid ?? []) out(`warning: ${id} has a mistake and was not copied to Claude Code; see crew agents list`);
  }
  out(NEXT);
}

function bodyFrom(flags) {
  if (flags["body-file"] !== undefined && flags.body !== undefined) throw new UsageError("use --body-file or --body, not both");
  if (flags["body-file"] !== undefined) return readFileSync(flags["body-file"], "utf8");
  return flags.body;
}

function editInEditor(id) {
  const cur = getAgent(id);
  const dir = mkdtempSync(join(tmpdir(), "crew-agent-"));
  const file = join(dir, `${id}.md`);
  try {
    writeFileSync(file, `---\nname: ${id}\ndescription: ${cur.description}\ntools: ${cur.tools.join(", ")}\n---\n\n${cur.body}\n`);
    openEditor(file);
    const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) throw new Error("edited file lost its --- frontmatter block");
    const fm = {};
    for (const line of m[1].split("\n")) {
      const k = line.match(/^([A-Za-z][\w-]*):[ \t]*(.*)$/);
      if (k) fm[k[1]] = k[2].trim();
    }
    const next = { description: fm.description ?? "", tools: tools(fm.tools ?? ""), body: m[2].trim() };
    const patch = {};
    if (next.description !== cur.description) patch.description = next.description;
    if (next.tools.join(",") !== cur.tools.join(",")) patch.tools = next.tools;
    if (next.body !== cur.body.trim()) patch.body = next.body;
    return patch;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function handle(argv) {
  const [cmd, ...rest] = argv;
  if (!SUBS.includes(cmd)) throw new UsageError(`unknown command ${cmd}`);
  const { flags, pos } = parseArgs(rest, { bool: ["json", "force"], str: FIELD_OPTS });
  const need = cmd === "list" ? 0 : 1;
  if (pos.length !== need) throw new UsageError(`${cmd} takes ${need} argument(s)`);
  const id = pos[0];
  const fieldGiven = FIELD_OPTS.some((k) => flags[k] !== undefined);
  if (fieldGiven && cmd !== "add" && cmd !== "edit") throw new UsageError(`field options are not valid for ${cmd}`);
  if (flags.json && cmd !== "list" && cmd !== "show") throw new UsageError(`--json is not valid for ${cmd}`);
  if (flags.force && cmd !== "rm" && cmd !== "disable") throw new UsageError(`--force is not valid for ${cmd}`);

  if (cmd !== "list" && cmd !== "show") assertLogDir();

  if (cmd === "list") {
    const rows = listAgents();
    // stderr, so that --json stays clean.
    const problem = stateProblem();
    if (problem) console.error(`warning: ${problem} Until then, disabled agents show as enabled here and nothing is synced.`);
    if (flags.json) return void printJson(rows);
    for (const a of rows) {
      out([a.id, a.source, a.disabled ? "disabled" : "-", a.baseChanged ? "base-changed" : "-", cut(a.description, 60)].join("\t"));
    }
    for (const a of rows) if (a.invalid) out(`warning: ${a.id} has a mistake and is not used: ${a.invalid}`);
  } else if (cmd === "show") {
    const a = getAgent(id);
    if (flags.json) return void printJson(a);
    out(`id: ${a.id}`);
    out(`source: ${a.source}${a.disabled ? " (disabled)" : ""}${a.baseChanged ? " (plugin base changed)" : ""}`);
    out(`description: ${a.description}`);
    out(`tools: ${a.tools.join(", ")}`);
    out("");
    out(a.body);
  } else if (cmd === "add") {
    if (flags.description === undefined) throw new UsageError("add needs --description");
    const body = bodyFrom(flags) ?? `You are ${id}. ${flags.description}\n\nDo that job and report briefly.`;
    const r = addAgent({ id, description: flags.description, tools: flags.tools === undefined ? undefined : tools(flags.tools), body });
    out(`added ${r.id}`);
    report(r);
  } else if (cmd === "edit") {
    const patch = {};
    if (fieldGiven) {
      if (flags.description !== undefined) patch.description = flags.description;
      if (flags.tools !== undefined) patch.tools = tools(flags.tools);
      const body = bodyFrom(flags);
      if (body !== undefined) patch.body = body;
    } else {
      Object.assign(patch, editInEditor(id));
      if (!Object.keys(patch).length) {
        out("no changes");
        return 0;
      }
    }
    const r = editAgent(id, patch);
    out(`edited ${r.id}`);
    report(r);
  } else {
    const r =
      cmd === "rm" ? removeAgent(id, { force: Boolean(flags.force) })
      : cmd === "enable" ? setDisabled(id, false)
      : cmd === "disable" ? setDisabled(id, true, { force: Boolean(flags.force) })
      : resetAgent(id);
    out(`${cmd} ${id}${r.action ? `: ${r.action}` : ""}`);
    report(r);
  }
  return 0;
}

export const run = (argv) => runCli("agents", USAGE, argv, handle);
