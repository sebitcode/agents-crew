// What Agents Crew would inject into a new chat of one repo, for the dashboard. The text comes from the
// same builders as the hooks (lib/inject.mjs). No side effects: nothing is pruned, touched, started,
// leased or written, and crew.db is opened read-only. No dependencies.

import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentCatalog, crewMode, findOnPath, LOG_DIR_NOTE, loadConfig, logDir, logDirFor, routeInfo, subagentType, toolkit } from "../hooks/lib.mjs";
import { configuredPort, dashboardEnabled, serverRunning } from "../dashboard/lifecycle.mjs";
import { DEFAULT_KEEP_DAYS, DEFAULT_MAX_MB } from "./backup.mjs";
import { childRunning, codegraphPlan, spawnPlan } from "./codegraph-auto.mjs";
import { RULES_FAILED, rulesFrom } from "./rules.mjs";
import { formatMemories, listMemories, matchMemories, triggerLabel, triggerTest } from "./memories.mjs";
import { CAP, COMPACT_STEP, COMPACT_THRESHOLD, SHORT_PROMPT, emptySessionNotes, overCapNotes, readPrompt, readSessionNotes, repoRoot } from "./notes.mjs";
import { SESSION_TODOS } from "./todos.mjs";
import { joinBlocks, promptFlags, promptNoteBlocks, sessionBlocks, sessionDataBlocks, sessionRoster, statusNoteBlock, statusShown, subagentBlocks, triageBlock } from "./inject.mjs";

export const MOMENTS = ["session", "prompt", "subagent"];
export const PREVIEW_PROMPT_MAX = 4000;
const EXCLUDED_MAX = 500;
// Same length as a real session id, so the size limit cuts at the same place.
export const SESSION_PLACEHOLDER = "<session-id-of-the-live-chat-xxxxxx>";
const ENV_NAMES = ["AGENTS_CREW_MODE", "AGENTS_CREW_NOTES", "AGENTS_CREW_STATUS", "AGENTS_CREW_UI", "AGENTS_CREW_UI_PORT", "AGENTS_CREW_CODEGRAPH_AUTO", "AGENTS_CREW_BLOCKS_AUTO", "AGENTS_CREW_LOG_DIR"];

const overCapReason = `over the cap of ${CAP} notes: the next session start deletes it`;
const notesOn = () => String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off";

// UNC and device paths: a file access to \\\\host\\share can send Windows credentials to that host.
export const isNetworkPath = (p) => /^[\\/]{2}|^[\\/]\?\?[\\/]/.test(String(p));
export const NETWORK_PATH_ERROR = "network and device paths (starting with \\\\ or //) are not previewed";

// The folder as a chat would name it: a repo key can be stored lower-case (notes.canonRepo).
function workDir(repo) {
  const dir = resolve(repo);
  try {
    const real = realpathSync.native(dir);
    return real.toLowerCase() === dir.toLowerCase() ? real : dir;
  } catch {
    return dir;
  }
}

// { db, close } or null (no file). Read-only. Without a -wal file nobody has the DB open: "immutable"
// then keeps SQLite from creating -wal and -shm files next to it. With a -wal file (the DB is open, or was
// not closed cleanly) the read-only open can still create or change the -shm index file; no rows change.
async function openReadOnly(file) {
  try {
    if (!statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  const { DatabaseSync } = await import("node:sqlite");
  let db;
  if (!existsSync(`${file}-wal`)) {
    try {
      db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
    } catch {
      // No URI support: the plain read-only open below.
    }
  }
  db ??= new DatabaseSync(file, { readOnly: true });
  db.exec("PRAGMA busy_timeout=300");
  return db;
}

// Config files in use and the values that differ from the defaults.
function configReport(cwd) {
  const cfg = loadConfig(cwd);
  const eff = routeInfo(cwd, cfg);
  const def = routeInfo(cwd, { routes: new Map(), models: new Map(), modelSources: new Map(), sources: [] });
  const changed = [];
  const add = (key, value, fallback, from) => {
    if (value !== fallback) changed.push({ key, value, default: fallback, ...(from ? { from } : {}) });
  };
  for (const [role, r] of cfg.routes) {
    for (const field of ["tier", "effort"]) {
      if (r[field] !== undefined) add(`routes.${role}.${field}`, eff.routes.get(role)?.[field], def.routes.get(role)?.[field] ?? null, r.source[field]);
    }
  }
  for (const [tier] of cfg.models) add(`models.${tier}`, eff.tierModel.get(tier), def.tierModel.get(tier) ?? null, cfg.modelSources.get(tier));
  const defaults = {
    backup: { enabled: true, keep_days: DEFAULT_KEEP_DAYS, max_mb: DEFAULT_MAX_MB },
    notes: { compact_threshold_tokens: COMPACT_THRESHOLD, compact_step_tokens: COMPACT_STEP },
  };
  for (const [section, values] of Object.entries(defaults)) {
    for (const [k, v] of Object.entries(cfg[section])) add(`${section}.${k}`, v, values[k]);
  }
  for (const [k, v] of Object.entries(cfg.budget)) add(`budget.${k}`, v, k === "warn_at" ? 0.8 : null);
  for (const [model, prices] of Object.entries(cfg.pricing)) add(`pricing.${model}`, prices, null);
  return { files: cfg.sources, changed, warnings: cfg.warnings };
}

// The root that the session start hook would report as "indexing", or null. Same rules, nothing started.
function wouldIndex(t, cwd) {
  const plan = codegraphPlan({ t, cwd, source: "startup" });
  if (plan.action !== "init") return null;
  const bin = findOnPath("codegraph");
  if (!childRunning(plan.root) && !(bin && spawnPlan(bin, ["init"], plan.root))) return null;
  return plan.root;
}

const memoryItems = (memories, hit) =>
  memories.map((m) => ({ kind: "memory", id: m.id, trigger: m.triggers.filter(hit).map(triggerLabel).join(", "), text: m.rule }));

// Memories of this repo that the moment does not load, each with the reason.
function excludedMemories(db, repo, { shown = [], cutIds = [], seen = [], cutReason, missReason }) {
  const skip = new Set(shown);
  return listMemories(db, { repo })
    .filter((m) => !skip.has(m.id))
    .map((m) => ({
      kind: "memory",
      id: m.id,
      reason: m.pending ? "waiting for approval" : seen.includes(m.id) ? "already in the chat since session start" : cutIds.includes(m.id) ? cutReason : missReason(m),
    }));
}

// What loadRules() gives a hook, from the read-only DB.
function rulesPart(db, cwd, role, dbError) {
  const r = dbError ? { lines: [RULES_FAILED], shown: [] } : db ? rulesFrom(db, cwd, role) : { lines: [], shown: [] };
  return { rules: r.lines, items: r.shown.map((x) => ({ kind: "rule", id: x.id, trigger: x.audience, text: x.text })) };
}

// The session start moment: the start hook's blocks, then the data hook's. { blocks, excluded,
// injected: { memories, notes } (ids a later prompt skips) }.
async function sessionPart(db, cwd, differs, dbError) {
  const repo = repoRoot(cwd);
  const excluded = [];
  const crew = sessionRoster(cwd);
  const t = toolkit(cwd);
  const indexing = wouldIndex(t, cwd);
  if (indexing) {
    t.codegraphIndexing = indexing;
    differs.push("CodeGraph: this repo has no index yet. A chat would start indexing now and say so; the preview starts nothing.");
  }
  let ui;
  if (dashboardEnabled().ok) {
    const info = serverRunning();
    ui = { state: "running", url: `http://127.0.0.1:${info?.port ?? configuredPort()}/` };
    if (!info) differs.push("Dashboard URL: no server is registered right now; the configured port is shown.");
  }
  const { rules, items: ruleItems } = rulesPart(db, cwd, null, dbError);
  let notes = null;
  let items;
  let over = new Set(); // notes over the cap
  if (notesOn()) {
    try {
      if (dbError) throw dbError;
      if (!db) notes = emptySessionNotes();
      else {
        over = new Set(overCapNotes(db, [{ scope: "global", repo: null }, { scope: "repo", repo }]));
        notes = await readSessionNotes(db, repo, undefined, { skip: over });
        const text = db.prepare("SELECT text FROM note WHERE id=?");
        items = {
          memories: memoryItems(notes.memories.shown, triggerTest("session", { repo })),
          todos: notes.todos.shown.map((r) => ({ kind: "todo", id: r.id, trigger: "pending", text: r.text })),
          notes: notes.ids.map((id) => ({ kind: "note", id: Number(id), trigger: "session start", text: text.get(id)?.text ?? "" })),
        };
        for (const id of over) excluded.push({ kind: "note", id, reason: overCapReason });
      }
    } catch {
      notes = null;
      differs.push("crew.db could not be read as it is, so memories, todos and notes are left out. A chat may still load them.");
    }
  } else differs.push("AGENTS_CREW_NOTES=off here: no memories, todos or notes.");

  const start = sessionBlocks({ crew, t, ui, notes, reportSession: SESSION_PLACEHOLDER, source: "startup", rules, logNote: logDirFor(cwd).refused ? LOG_DIR_NOTE : "", items: { rules: ruleItems } });
  // Notes off is not a failed read (null).
  const built = sessionDataBlocks({ notes: notesOn() ? notes : undefined, items });
  const blocks = [...start.blocks, ...(statusShown("startup") ? [statusNoteBlock()] : []), ...built.blocks];
  const injected = { memories: [], notes: [] };
  if (items) {
    injected.memories = notes.memories.shown.map((m) => m.id).slice(0, built.memories);
    injected.notes = notes.ids.slice(0, built.shown).map(Number);
    excluded.push(
      ...excludedMemories(db, repo, {
        shown: injected.memories,
        cutIds: [...notes.memories.shown.map((m) => m.id).slice(built.memories), ...notes.memories.cutIds],
        cutReason: "over the limit of always and session memories, or left out to stay within the context limit",
        missReason: (m) => `loads only on a trigger: ${m.triggers.map(triggerLabel).join(", ")}`,
      }),
    );
    if (built.todosLeftOut) for (const r of notes.todos.shown) excluded.push({ kind: "todo", id: r.id, reason: "left out to stay within the context limit" });
    for (const r of notes.todos.cut) excluded.push({ kind: "todo", id: r.id, reason: `over the limit of ${SESSION_TODOS} todos` });
    for (const id of notes.ids.slice(built.shown)) excluded.push({ kind: "note", id: Number(id), reason: "left out to stay within the context limit" });
    const counted = new Set([...notes.ids.map(Number), ...excluded.filter((e) => e.kind === "note").map((e) => e.id)]);
    const rest = db.prepare("SELECT id FROM note WHERE (scope='global' OR (scope='repo' AND repo IS ?)) AND (expires IS NULL OR expires >= ?) ORDER BY id");
    for (const r of rest.all(repo, new Date().toISOString())) {
      if (!counted.has(Number(r.id))) excluded.push({ kind: "note", id: Number(r.id), reason: "over the note limit of the session start" });
    }
  }
  return { blocks, excluded, injected, over };
}

async function promptPart(db, cwd, value, differs, dbError) {
  const { prompt, optedOut, tooShort, slash } = promptFlags(value);
  if (!prompt) return { blocks: [], excluded: [], off: "empty prompt" };
  if (optedOut) return { blocks: [], excluded: [], off: "the prompt opts out of the crew" };
  if (slash) return { blocks: [], excluded: [], off: "slash command: nothing is added" };
  differs.push("Shown as the first prompt of a new chat, after its session start. Later prompts skip what was already injected, and may add the memory check or the context size reminder.");
  if (tooShort) differs.push(`No triage reminder: the prompt is short or a short question.${prompt.length < SHORT_PROMPT ? " Only memories are matched." : ""}`);
  const blocks = tooShort ? [] : [triageBlock()];
  let excluded = [];
  if (notesOn() && (db || dbError)) {
    try {
      if (dbError) throw dbError;
      const repo = repoRoot(cwd);
      // What the session start of that chat would have injected already.
      const start = await sessionPart(db, cwd, [], null);
      const st = { memories: start.injected.memories, injected: start.injected.notes };
      // A live session start has deleted the notes over the cap before this prompt.
      const { matched, found, rest, short } = readPrompt(db, repo, prompt, st, { matchMemories }, { skip: start.over });
      const items = {
        memories: memoryItems(matched.shown, triggerTest("prompt", { prompt, repo })),
        notes: found.map((n) => ({ kind: "note", id: Number(n.id), trigger: `${n.matched} matching word(s)`, text: n.text })),
      };
      blocks.push(...promptNoteBlocks({ memoryLines: formatMemories(matched), notes: found, items }));
      excluded = [
        ...excludedMemories(db, repo, {
          shown: matched.shown.map((m) => m.id),
          cutIds: matched.cutIds,
          seen: st.memories,
          cutReason: "over the memory limit of a prompt",
          missReason: (m) => `no trigger matched: ${m.triggers.map(triggerLabel).join(", ")}`,
        }),
        ...[...start.over].map((id) => ({ kind: "note", id, reason: overCapReason })),
        ...rest.map((n) => ({ kind: "note", id: Number(n.id), reason: "over the limit of 3 entries per prompt" })),
        ...(short ? [] : st.injected.map((id) => ({ kind: "note", id, reason: "already in the chat since session start" }))),
      ];
    } catch {
      differs.push("crew.db could not be read as it is, so memories and notes are left out. A chat may still load them.");
    }
  }
  return { blocks, excluded };
}

function subagentPart(db, cwd, role, differs, dbError) {
  if (agentCatalog().disabled.has(role)) differs.push(`${role} is disabled: the lead is told not to dispatch it.`);
  let memories = null;
  let repo;
  let items;
  const { rules, items: ruleItems } = rulesPart(db, cwd, role, dbError);
  if (notesOn() && (db || dbError)) {
    try {
      if (dbError) throw dbError;
      repo = repoRoot(cwd);
      memories = matchMemories(db, { repo, event: "subagent", role });
      items = { memories: memoryItems(memories.shown, triggerTest("subagent", { role })) };
    } catch {
      differs.push("crew.db could not be read as it is, so memories are left out. A chat may still load them.");
    }
  }
  const blocks = subagentBlocks({ t: toolkit(cwd), agentType: subagentType(role), memories, rules, items: { ...items, rules: ruleItems } });
  if (!memories) return { blocks, excluded: [] };
  const ids = memories.shown.map((m) => m.id);
  const kept = blocks.find((b) => b.id === "memories")?.items?.length ?? 0;
  const excluded = excludedMemories(db, repo, {
    shown: ids.slice(0, kept),
    cutIds: [...ids.slice(kept), ...memories.cutIds],
    cutReason: "over the memory limit of a subagent, or left out to stay within the context limit",
    missReason: (m) => `no trigger for ${role}: ${m.triggers.map(triggerLabel).join(", ")}`,
  });
  return { blocks, excluded };
}

// repo: one the dashboard lists (the caller checks). role: a known role id, for "subagent".
export async function previewContext({ repo, moment, prompt = "", role = null }) {
  const out = (part, config, differs) => {
    const text = joinBlocks(part.blocks);
    return {
      repo,
      moment,
      blocks: part.blocks,
      text,
      chars: text.length,
      tokens_estimate: Math.ceil(text.length / 4),
      excluded: part.excluded.slice(0, EXCLUDED_MAX),
      config,
      differs,
      ...(part.off ? { off: part.off } : {}),
    };
  };
  const none = (off) => ({ blocks: [], excluded: [], off });
  if (isNetworkPath(repo)) return out(none(NETWORK_PATH_ERROR), { files: [], changed: [], warnings: [] }, []); // before any file access
  const cwd = workDir(repo);
  try {
    if (!statSync(cwd).isDirectory()) throw new Error("not a folder");
  } catch {
    return out(none("the folder of this repo no longer exists"), { files: [], changed: [], warnings: [] }, []);
  }
  const set = ENV_NAMES.filter((n) => process.env[n] !== undefined).map((n) => `${n}=${process.env[n]}`);
  const differs = [
    `This uses the environment of the dashboard process (PATH, home folder, ${set.length ? set.join(", ") : "no AGENTS_CREW_* variables set"}). A chat with another environment can get another text.`,
    "Only what Agents Crew adds: not other plugins, instruction files or the host's own context.",
  ];
  const config = configReport(cwd);
  if (crewMode() === "off") return out(none("AGENTS_CREW_MODE=off"), config, differs);

  let db = null;
  let dbError = null;
  try {
    db = await openReadOnly(join(logDirFor(cwd).dir, "crew.db"));
  } catch (e) {
    dbError = e;
  }
  try {
    if (moment === "session") {
      differs.push("Shown as a fresh start: the session id is a placeholder. Resume, /clear and compaction differ.");
      return out(await sessionPart(db, cwd, differs, dbError), config, differs);
    }
    if (moment === "prompt") return out(await promptPart(db, cwd, prompt, differs, dbError), config, differs);
    return out(subagentPart(db, cwd, role, differs, dbError), config, differs);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore.
    }
  }
}
