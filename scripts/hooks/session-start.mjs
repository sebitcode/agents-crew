#!/usr/bin/env node
// SessionStart hook for Claude Code and Codex. Runs on every new chat,
// resume, /clear and compaction.
// Injects the crew protocol plus the full role roster (what each role does,
// default tier and effort, whether it edits files) so the lead can route
// without loading the skill first. The roster is built at run time from
// agents/*.md, routing.md and platforms.md, so it never drifts from them.
// Optional: the crew-orchestrator skill works without it.
// Set AGENTS_CREW_MODE=off to disable.
// Also indexes the repo with CodeGraph in the background when `codegraph` is on PATH
// (scripts/lib/codegraph-auto.mjs). AGENTS_CREW_CODEGRAPH_AUTO=off disables it.
// Also keeps session backups fresh (scripts/lib/backup.mjs): backs up this chat's transcript on resume
// and catches up on up to 5 changed ones within about 150 ms. AGENTS_CREW_BACKUP=off disables it.

import { dirname, join, resolve } from "node:path";
import { ROOT, agentCatalog, crewBinDir, crewMode, loadConfig, notify, readStdin, readText, routeInfo, statusSummary, subagentType, toolkit, toolkitLines } from "./lib.mjs";
import { dashboardEnabled, ensureServer, touchLease } from "../dashboard/lifecycle.mjs";

const read = readText;
// Session ids go into a shell line the lead runs: only plain id characters.
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  for (const line of (m?.[1] ?? "").split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

// Claude Code shows a file preview instead of more than 10000 chars of context: stay below this.
const CONTEXT_LIMIT = 9500;
const STATUS_NOTE = "\nUser sees a plugin status summary at start. Its Enable items are suggestions: user decides; never run them yourself.";
const clip = (text, width) => (text.length > width ? `${text.slice(0, width - 3).trimEnd()}...` : text);

// rows: one { id, name, head, text } per active role; extra: the lines that only name agents.
function roster(cwd) {
  const { routes: rawRoutes, variants, tierModel, config } = routeInfo(cwd);
  const routes = new Map([...rawRoutes].map(([k, v]) => [k, `${v.tier ?? "balanced"}/${v.effort ?? "medium"}`]));
  const models = [...tierModel].map(([tier, model]) => `${tier}=${model}`).join(", ");

  const cat = agentCatalog();
  const rows = [];
  for (const id of cat.active) {
    {
      const fm = frontmatter(read(cat.user.get(id) ?? cat.plugin.get(id)));
      const edits = /\b(Edit|Write)\b/.test(fm.tools ?? "") ? "edits" : "read-only";
      const route = routes.get(id) ?? "balanced/medium";
      const alt = variants.has(id) ? ` (${variants.get(id)})` : "";
      const sentences = (fm.description ?? "").replace(/\s+for the crew\b/g, "").split(/(?<=\.)\s+/);
      const what = sentences[0] ?? "";
      const when = sentences.find((s) => /^Use\b/.test(s)) ?? "";
      const name = subagentType(id);
      rows.push({ name, head: `- ${name} | ${route}${alt} | ${edits}`, text: `${what}${when ? " " + when : ""}` });
    }
  }
  const userIds = [...cat.user.keys()].filter((id) => cat.active.has(id)).sort();
  const extra = [];
  if (userIds.length) extra.push(`User agents: ${userIds.join(", ")} (call by bare name)`);
  if (cat.disabled.size) extra.push(`Disabled by user: ${[...cat.disabled].sort().join(", ")} (do not dispatch)`);
  return { rows, extra, models, config, activeCount: cat.active.size };
}

// Role lines with descriptions cut to `width` chars (0: none). Under 0: names only, on one line.
function roleLines({ rows, extra }, width) {
  if (width < 0) return [rows.map((r) => r.name).filter((n) => n.startsWith("agents-crew:")).join(", "), ...extra]; // user agents: in extra
  return [...rows.map((r) => (width ? `${r.head} | ${clip(r.text, width)}` : r.head)), ...extra];
}

// How the lead uses the three stores (notes on): exact commands and what belongs where.
function storeRules() {
  const cli = (name) => `node "${join(ROOT, "scripts", name).replace(/\\/g, "/")}"`;
  return [
    "Stores (manage silently; mention only if asked or for approval; no secrets or chatter):",
    `- TODO, pending or half-finished work: ${cli("crew-todo.mjs")} add --source lead "<text>" [--priority 1-5] [--due 7d]; start|block|done <id>; list. Mark it done when finished.`,
    `- MEMORY, rules and preferences: ${cli("crew-memory.mjs")} add --source lead "<when X, do/avoid Y>" --why "<reason>" --kind preference|complaint|convention|gotcha (--always | --topic a,b | --path glob | --role crew-ui) [--importance 1-5] [--scope global]; edit <id> --source lead; supersede <old> <new>; rm <id>; search <q>.`,
    "  Save only if ALL hold: changes a future action; useful for this project, or how the user works everywhere; needed again; not in AGENTS.md, code or a memory. From a user correction or instruction, or a verified costly mistake; never a guess. In doubt, do not save; no trivia, personal or off-topic data. Max 2 new per task, usually 0. --scope global only if asked or clearly their habit. --source lead saves await user approval: never run approve. --source user only if asked to remember that thing.",
    "  Topic triggers: synonyms; Spanish and English for Spanish users. Approved rule corrected again: raise importance; new text: add one, --why naming the old id; ask user to approve it and retire old. Repo beats global, then newest; supersede in one scope.",
    `- NOTE, decision, command or fact: ${cli("crew-notes.mjs")} add --source lead --kind decision|command|fact --keywords a,b --category <slug> --importance 1-5 "<text>"; rm <id>; edit <id>; search <q>; categories. Reuse a category below. Max 3 note changes per task.`,
  ];
}

const input = await readStdin();

// Package version, as the status block shows it.
let version = "?";
try {
  version = JSON.parse(read(join(ROOT, "package.json"))).version ?? "?";
} catch {}
// `crew` launcher and user agents -> Claude Code. Skipped on compaction. Never blocks or fails the hook.
let syncConflicts = [];
if (input.source !== "compact") {
  try {
    const { ensureLauncher } = await import("../lib/launcher.mjs");
    ensureLauncher({ root: ROOT, version, dir: crewBinDir() });
  } catch {}
  try {
    const { syncClaude } = await import("../lib/agents.mjs");
    const r = syncClaude();
    if (Array.isArray(r?.conflicts)) syncConflicts = r.conflicts;
  } catch {}
}

const mode = crewMode();
let config;
let compactLine = "";
let activeCount = 0;
const t = toolkit(input.cwd ?? process.cwd());
// CodeGraph: index the repo (init) or refresh it (sync) in the background. Never blocks or fails the hook.
try {
  const { codegraphAuto } = await import("../lib/codegraph-auto.mjs");
  const cg = codegraphAuto({ t, cwd: input.cwd ?? process.cwd(), source: input.source });
  if (cg.action === "init" && (cg.started || cg.indexing)) t.codegraphIndexing = cg.root;
} catch {
  // Optional.
}
// Dashboard: this chat holds a lease; the server starts if none runs and stops when no lease is live.
let ui;
if (mode !== "off") {
  try {
    if (touchLease(input.session_id)) ui = ensureServer();
    else {
      const en = dashboardEnabled();
      if (!en.ok) ui = ensureServer(); // reports off / unsupported, writes nothing
    }
  } catch {}
}
let context = "";
let notes = null; // context notes: { state, count, shown, lines } or null
if (mode !== "off") {
  const crew = roster(input.cwd ?? process.cwd());
  const { models, config: cfg, activeCount: n } = crew;
  config = cfg;
  activeCount = n;
  const tk = toolkitLines(t, "lead");
  let forget; // drops left-out notes from the session's injected list
  // Context notes: optional, fail-soft, loaded only when enabled (keeps startup fast when off).
  if (String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off") {
    try {
      const nl = await import("../lib/notes.mjs");
      // The injected text may be gone from context: let memories and notes be injected again.
      if (input.source === "compact" || input.source === "clear") nl.resetInjected(input.session_id);
      notes = await nl.sessionNotes(input.cwd ?? process.cwd(), undefined, input.session_id);
      forget = (ids) => nl.forgetInjected(input.session_id, ids);
      if (input.source === "compact") {
        nl.resetPressure(input.session_id);
        compactLine = "Context was just compacted. Before continuing, save from the summary above: unfinished work into todos, user corrections and preferences into memories (max 2 new, in doubt none), durable facts and decisions into notes (silent, max 5 changes in all).";
      }
    } catch {}
  }
  // Over CONTEXT_LIMIT, notes go first (last ones first), then role descriptions get shorter. Memories,
  // todos, store rules and role names stay.
  const build = (width, shown) => [
    "Agents Crew active. You are LEAD orchestrator.",
    "Multi-step task: load `crew-orchestrator` skill, follow it:",
    "triage -> scout -> plan -> route -> dispatch -> integrate -> verify.",
    "Use cheapest tier+effort that works. Trivial request: answer directly.",
    "Every crew dispatch sets `model` and `effort`. Final report has dispatch table with Model, Tokens, Time and Result columns.",
    ...(input.session_id && SAFE_ID.test(input.session_id)
      ? [`Report data (model, tokens, time per dispatch): node "${join(ROOT, "scripts", "crew-log.mjs").replace(/\\/g, "/")}" --session ${input.session_id}`]
      : []),
    "",
    "Crew roles: role | default tier/effort | file access | what, when. Claude Code subagent_type = the first field (`agents-crew:<role>` for plugin roles).",
    ...roleLines(crew, width),
    models ? `Tier -> model (Claude Code): ${models}.` : "",
    ...(cfg.sources.length ? [`Route overrides: ${cfg.sources.join(", ")}. Use these defaults over routing.md.`] : []),
    "Failed attempt: retry once with better brief, then raise one step (effort first, then tier). Full rules: crew-orchestrator references/routing.md.",
    ...(tk.length ? ["Toolkit:", ...tk] : []),
    ...(ui && (ui.state === "running" || ui.state === "starting")
      ? [`Dashboard: ${ui.url} (auto, closes when last chat ends).`]
      : []),
    ...(notes?.state === "on"
      ? [
          ...notes.memories.lines,
          ...notes.todos.lines,
          ...(shown ? [`Context notes (${shown} of ${notes.count}):`, ...notes.lines.slice(0, shown)] : []),
          ...(shown < (notes.shown ?? 0) ? [`${notes.shown - shown} context notes left out for size: see the NOTE commands below.`] : []),
          ...storeRules(),
          ...(notes.categories?.length ? [`Categories here: ${notes.categories.join(", ")}`] : []),
        ]
      : []),
    ...(compactLine ? [compactLine] : []),
    `Session source: ${input.source ?? "unknown"}.`,
  ]
    .filter((l) => l !== "")
    .join("\n");

  const fits = (text) => text.length + STATUS_NOTE.length <= CONTEXT_LIMIT;
  let shown = notes?.shown ?? 0;
  let width = Infinity;
  context = build(width, shown);
  while (!fits(context) && shown > 0) context = build(width, --shown);
  for (width of [160, 90, 40, 0, -1]) {
    if (fits(context)) break;
    context = build(width, shown);
  }
  // Shorter roles may have freed room for some notes again.
  while (shown < (notes?.shown ?? 0) && fits(build(width, shown + 1))) context = build(width, ++shown);
  try {
    forget?.((notes?.ids ?? []).slice(shown));
  } catch {}
}

// Session backups: optional, fail-soft, time-boxed. The module loads only when enabled.
let backups; // { state: "on"|"off", count, bytes } for the status line
try {
  const cwd = input.cwd ?? process.cwd();
  const bk = await import("../lib/backup.mjs");
  const settings = bk.backupSettings(config ?? loadConfig(cwd));
  if (!settings.enabled) backups = { state: "off" };
  else {
    const tp = typeof input.transcript_path === "string" ? input.transcript_path : null;
    bk.runBackup({
      settings,
      current: tp ? { path: tp, id: input.session_id, cwd, skip: input.source !== "resume" } : null,
      dirs: tp ? [dirname(resolve(tp))] : [],
      useIndex: true,
      limit: 5,
      budgetMs: 150,
      quality: 4,
      maxBytes: 64 * 1024 * 1024,
    });
    backups = { state: "on", ...bk.backupStats() };
  }
} catch {}

const out = {};
if (context) out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: context };
// The status block is shown only on a fresh start or resume (or unknown source): clear and
// compact re-inject context but do not need to nag the user again.
const showStatus =
  String(process.env.AGENTS_CREW_STATUS ?? "on").toLowerCase() !== "off" &&
  (input.source == null || input.source === "startup" || input.source === "resume");
if (showStatus) {
  let roles = activeCount;
  try {
    if (mode === "off") roles = agentCatalog().active.size;
  } catch {}
  let summary = statusSummary({ version, roles, mode, t, ui, config, notes, backups });
  if (syncConflicts.length) {
    const item = `fix ~/.claude/agents/${syncConflicts[0]}.md conflicts (crew agents list)`;
    summary = /\nEnable: {2}/.test(summary)
      ? summary.replace(/(\nEnable: {2}[^\n]*)/, (m) => `${m} · ${item}`)
      : summary.replace(/\nToggle:/, () => `\nEnable:  ${item}\nToggle:`);
  }
  if (context) out.hookSpecificOutput.additionalContext += STATUS_NOTE;
  notify(summary, out);
} else if (context) {
  process.stdout.write(JSON.stringify(out));
}
