// The text Agents Crew injects into a chat, as ordered blocks { id, title, source, text, items? }.
// The hooks print joinBlocks() of these and the dashboard preview (lib/preview.mjs) returns them: one
// code path, so the preview cannot drift. Everything here only reads files. No dependencies.

import { join } from "node:path";
import { ROOT, agentCatalog, agentTools, readText, routeInfo, subagentType, toolkitLines } from "../hooks/lib.mjs";
import { formatMemories } from "./memories.mjs"; // used only at run time: memories -> notes -> inject is a cycle

// A block, or null when it has no lines.
export const block = (id, title, source, lines, items) =>
  lines.length ? { id, title, source, text: lines.join("\n"), ...(items?.length ? { items } : {}) } : null;

export const joinBlocks = (blocks) => blocks.map((b) => b.text).join("\n");

// The user's rules (lines of lib/rules.mjs): the first block of a session and of a subagent, never trimmed.
const rulesBlock = (lines, items) => block("rules", "User rules", "crew.db rules", lines, items);

// ---- Session start ----

const read = readText;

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
// The limit counts per hook output, so session start prints two: see sessionBlocks and sessionDataBlocks.
export const CONTEXT_LIMIT = 9500;
const STATUS_NOTE = "User sees a plugin status summary at start. Its Enable items are suggestions: user decides; never run them yourself.";
const clip = (text, width) => (text.length > width ? `${text.slice(0, width - 3).trimEnd()}...` : text);

// The user status block (and the line about it) shows on a fresh start or resume (or unknown source) only.
export const statusShown = (source, env = process.env) =>
  String(env.AGENTS_CREW_STATUS ?? "on").toLowerCase() !== "off" && (source == null || source === "startup" || source === "resume");

export const statusNoteBlock = () => block("status-note", "Status summary note", "agents-crew: session start hook", [STATUS_NOTE]);

// rows: one { id, name, head, text } per active role; extra: the lines that only name agents.
export function sessionRoster(cwd) {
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

const cli = (name) => `node "${join(ROOT, "scripts", name).replace(/\\/g, "/")}"`;

// How the lead uses the three stores (notes on): exact commands and what belongs where.
function storeRules() {
  return [
    "Stores (manage silently; mention only if asked or for approval; no secrets or chatter):",
    `- RULE, a standing must/never the user stated (mandatory): ${cli("crew-rules.mjs")} add "<text>" [--why "<reason>"] [--audience lead|all|<role>] [--scope global]; it waits for approval; team rules go in AGENTS.md.`,
    `- TODO, pending or half-finished work: ${cli("crew-todo.mjs")} add --source lead "<text>" [--priority 1-5] [--due 7d]; start|block|done <id>; list. Mark it done when finished.`,
    `- MEMORY, a lesson or habit (a mistake to avoid, how the user works): ${cli("crew-memory.mjs")} add --source lead "<when X, do/avoid Y>" --why "<reason>" --kind preference|complaint|convention|gotcha (--session | --always | --topic a,b | --path glob | --role crew-ui) [--importance 1-5] [--scope global]; edit <id> --source lead; supersede <old> <new>; retire <id> (approved); rm <id> (your pending ones only); search <q>.`,
    "  Trigger: default --session (you, at start); --always only if an agent that writes or reviews code would repeat the mistake without it.",
    "  Save only if ALL hold: changes a future action; useful for this project, or how the user works everywhere; needed again; not in AGENTS.md, code or a memory. From a user correction or instruction, or a verified costly mistake; never a guess. In doubt, do not save; no trivia, personal or off-topic data. Max 2 new per task, usually 0. --scope global only if asked or clearly their habit. --source lead saves await user approval: never run approve. --source user only if asked to remember that thing.",
    "  Topic triggers: synonyms; Spanish and English for Spanish users. Approved memory corrected again: raise importance; new text: add one, --why naming the old id; ask user to approve it and retire old. Repo beats global, then newest; supersede in one scope.",
    `- NOTE, decision, command or fact: ${cli("crew-notes.mjs")} add --source lead --kind decision|command|fact --keywords a,b --category <slug> --importance 1-5 "<text>"; rm <id>; edit <id>; search <q>; categories. Reuse a category below. Max 3 note changes per task.`,
    `- IDEA, dreamer rounds and opinions: ${cli("crew-ideas.mjs")} names|save|list|brief|opine|status; first read crew-orchestrator section 10.`,
    `- FINDING: ${cli("crew-findings.mjs")} list|show|save|status; first read crew-orchestrator section 11.`,
  ];
}

// `matched` (lib/memories.mjs matchMemories) with only its first n memories: the ids of the others join
// its "+N more" line.
function headOf({ shown, cutIds }, n) {
  const dropped = [...shown.slice(n).map((m) => m.id), ...cutIds];
  return { shown: shown.slice(0, n), total: n + dropped.length, cut: dropped.length, cutIds: dropped };
}

// crew: sessionRoster(). t: toolkit(). ui: ensureServer() result or undefined. notes: sessionSummary() (or
// sessionNotes()) or null. reportSession: the session id for the report-data line, or null. items: preview
// only, { rules }. rules: the lines of lib/rules.mjs. Returns { blocks }. Without the status note.
export function sessionBlocks({ crew, t, ui, notes, reportSession, compactLine = "", source, rules = [], logNote = "", items }) {
  const { models, config: cfg } = crew;
  const tk = toolkitLines(t, "lead");
  const stored = notes?.state === "on";
  const build = (width) => {
    const part = (id, title, from, lines) => block(id, title, from, lines.filter((l) => l !== ""));
    return [
      rulesBlock(rules, items?.rules),
      part("protocol", "Crew protocol", "agents-crew: session start hook", [
        "Agents Crew active. You are LEAD orchestrator.",
        ...(logNote ? [logNote] : []),
        "Multi-step task: load `crew-orchestrator` skill, follow it:",
        "triage -> scout -> plan -> route -> dispatch -> integrate -> verify.",
        "No subagent tool: run the same loop in your own thread (skill section 7).",
        "Use cheapest tier+effort that works. Trivial request: answer directly.",
        "Every crew dispatch sets `model` and `effort`. Final report has dispatch table with Model, Tokens, Time and Result columns.",
        ...(reportSession
          ? [`Report data (model, tokens, time per dispatch): node "${join(ROOT, "scripts", "crew-log.mjs").replace(/\\/g, "/")}" --session ${reportSession}`]
          : []),
      ]),
      part("roles", "Crew roles and routing", ["agents/*.md, routing.md, platforms.md", ...cfg.sources].join(", "), [
        "Crew roles: role | default tier/effort | file access | what, when. Claude Code subagent_type = the first field (`agents-crew:<role>` for plugin roles).",
        ...roleLines(crew, width),
        models ? `Tier -> model (Claude Code): ${models}.` : "",
        ...(cfg.sources.length ? [`Route overrides: ${cfg.sources.join(", ")}. Use these defaults over routing.md.`] : []),
        "Failed attempt: retry once with better brief, then raise one step (effort first, then tier). Full rules: crew-orchestrator references/routing.md.",
      ]),
      part("toolkit", "Toolkit", "tools found on PATH and in the repo", tk.length ? ["Toolkit:", ...tk] : []),
      part("dashboard", "Dashboard", "dashboard server", ui && (ui.state === "running" || ui.state === "starting")
        ? [`Dashboard: ${ui.url} (auto, closes when last chat ends).`]
        : []),
      part("stores", "Store rules", "agents-crew: session start hook", stored
        ? [...storeRules(), ...(notes.categories?.length ? [`Categories here: ${notes.categories.join(", ")}`] : [])]
        : []),
      part("compaction", "After compaction", "agents-crew: session start hook", compactLine ? [compactLine] : []),
      part("session-source", "Session source", "agents-crew: session start hook", [`Session source: ${source ?? "unknown"}.`]),
    ].filter(Boolean);
  };

  // Over CONTEXT_LIMIT, role descriptions get shorter. User rules, store rules and role names stay.
  const fits = (blocks) => joinBlocks(blocks).length + STATUS_NOTE.length + 1 <= CONTEXT_LIMIT;
  let blocks = build(Infinity);
  for (const width of [160, 90, 40, 0, -1]) {
    if (fits(blocks)) break;
    blocks = build(width);
  }
  return { blocks };
}

// ---- Session start, data: a hook output of its own, so it makes sense alone and in any order ----

export const DATA_HEADER = "Agents Crew data: stored memories, todos and context notes for this chat.";

// notes: sessionNotes() or null. items: preview only, { memories, todos, notes } in the order of their
// lines. Returns { blocks, shown, memories, todosLeftOut }; shown: how many context notes fitted, memories:
// how many of notes.memories.shown did. No blocks when there is nothing to show.
export function sessionDataBlocks({ notes, items }) {
  // null: there is a database, but it could not be read (busy or damaged).
  if (notes === null) {
    const text = "Agents Crew data: the stored memories, todos and notes could not be loaded. Tell the user once.";
    return { blocks: [block("data-error", "Stored data", "crew.db", [text])], shown: 0, memories: 0, todosLeftOut: false };
  }
  const stored = notes?.state === "on";
  let memoryLines = stored ? notes.memories.lines : [];
  let todoLines = stored ? notes.todos.lines : [];
  let kept = stored ? (notes.memories.shown?.length ?? 0) : 0;
  let todosLeftOut = false;
  let shown = stored ? notes.shown : 0;
  const build = () => {
    const noteLines = stored
      ? [
          ...(shown ? [`Context notes (${shown} of ${notes.count}):`, ...notes.lines.slice(0, shown)] : []),
          ...(shown < notes.shown ? [`${notes.shown - shown} context notes left out for size: ${cli("crew-notes.mjs")} list`] : []),
        ]
      : [];
    const blocks = [
      block("memories", "Memories", "crew.db memories", memoryLines, items?.memories?.slice(0, kept)),
      block("todos", "Todos", "crew.db todos", todoLines, todosLeftOut ? [] : items?.todos),
      block("notes", "Context notes", "crew.db notes", noteLines, items?.notes?.slice(0, shown)),
    ].filter(Boolean);
    return blocks.length ? [block("data", "Session data", "agents-crew: session data hook", [DATA_HEADER]), ...blocks] : [];
  };

  // Over CONTEXT_LIMIT, notes go first (last ones first), then todos become one count line, then memories
  // are dropped from the tail.
  const fits = (blocks) => joinBlocks(blocks).length <= CONTEXT_LIMIT;
  let blocks = build();
  while (!fits(blocks) && shown > 0) {
    shown--;
    blocks = build();
  }
  if (!fits(blocks) && todoLines.length > 1) {
    todosLeftOut = true;
    todoLines = [`TODO: ${notes.todos.count} pending, left out for size: ${cli("crew-todo.mjs")} list`];
    blocks = build();
  }
  while (!fits(blocks) && kept > 0) {
    memoryLines = formatMemories(headOf(notes.memories, --kept));
    blocks = build();
  }
  return { blocks, shown, memories: kept, todosLeftOut };
}

// ---- Every prompt ----

export function promptFlags(value) {
  const prompt = String(value ?? "").trim();
  return {
    prompt,
    optedOut: /^(\/solo\b|solo:|no crew:)/i.test(prompt),
    tooShort: prompt.length < 12 || (prompt.endsWith("?") && prompt.length < 80), // "ok", "continue", short questions
    slash: prompt.startsWith("/"),
  };
}

export const triageBlock = () =>
  block("triage", "Triage reminder", "agents-crew: prompt hook", [
    "Agents Crew: triage. If not trivial, follow `crew-orchestrator`: " +
      "set role, tier, effort per task. Delegate; do not do it yourself (no subagent tool: run it in your own thread, skill section 7). " +
      "First show one line: `Triage: <size> (<signal>), <roles to dispatch, or no dispatch because ...>`. Unknown cause = Large.",
  ]);

export const pressureBlock = (text) => block("pressure", "Context pressure", "agents-crew: prompt hook", text ? [text] : []);

// memoryLines: formatMemories() lines. notes: matched note rows. nudge: the maintenance nudge or "".
export function promptNoteBlocks({ memoryLines = [], notes = [], nudge = "", items } = {}) {
  return [
    block("memories", "Memories", "crew.db memories", memoryLines, items?.memories),
    block("notes", "Relevant notes", "crew.db notes", notes.length ? ["Relevant notes:", ...notes.map((n) => `- N${n.id} [${n.category} ★${n.effective_importance}] ${n.text}`)] : [], items?.notes),
    block("nudge", "Memory check", "agents-crew: prompt hook", nudge ? [nudge] : []),
  ].filter(Boolean);
}

// ---- Subagent start ----

// agentType: as dispatched ("agents-crew:crew-x", or bare for a user agent); it picks the tool list.
// memories: matchMemories() result or null. Over CONTEXT_LIMIT memories are dropped from the tail; the
// preview reads how many stayed from the items of their block.
export function subagentBlocks({ t, agentType, memories = null, rules = [], items }) {
  const lines = toolkitLines(t, "crew", agentTools(agentType));
  let kept = memories?.shown.length ?? 0;
  let memoryLines = memories ? formatMemories(memories) : [];
  const build = () => [
    rulesBlock(rules, items?.rules),
    block("toolkit", "Toolkit", "tools found on PATH and in the repo", lines.length ? ["Toolkit:", ...lines] : []),
    block("memories", "Memories", "crew.db memories", memoryLines, items?.memories?.slice(0, kept)),
    // Problems that fail silently show up only if the agent that hits them says so.
    block("report", "Report", "agents-crew: subagent hook", [
      "Report: end with `Blocked:` and, one line each, every instruction you could not follow, tool you lacked or workaround you used. Nothing: `Blocked: none`.",
    ]),
  ].filter(Boolean);
  let blocks = build();
  while (joinBlocks(blocks).length > CONTEXT_LIMIT && kept > 0) {
    memoryLines = formatMemories(headOf(memories, --kept));
    blocks = build();
  }
  return blocks;
}
