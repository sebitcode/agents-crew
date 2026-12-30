#!/usr/bin/env node
// SessionStart hook for Claude Code and Codex. Runs on every new chat,
// resume, /clear and compaction.
// Injects the crew protocol plus the full role roster (what each role does,
// default tier and effort, whether it edits files) so the lead can route
// without loading the skill first. The roster is built at run time from
// agents/*.md, routing.md and platforms.md, so it never drifts from them.
// Optional: the crew-orchestrator skill works without it.
// Set AGENTS_CREW_MODE=off to disable (the CodeGraph index below still runs).
// Also indexes the repo with CodeGraph in the background when `codegraph` is on PATH
// (scripts/lib/codegraph-auto.mjs). AGENTS_CREW_CODEGRAPH_AUTO=off disables it.
// Also runs `caveman-blocks init` once per checkout in a git repo without .blocks
// (scripts/lib/blocks-auto.mjs). AGENTS_CREW_BLOCKS_AUTO=off or AGENTS_CREW_MODE=off disables it.
// Also keeps session backups fresh (scripts/lib/backup.mjs): backs up this chat's transcript on resume
// and catches up on up to 5 changed ones within about 150 ms. AGENTS_CREW_BACKUP=off disables it.

import { dirname, join, resolve } from "node:path";
import { HOOK_BACKUP_MAX_BYTES, LOG_DIR_NOTE, ROOT, agentCatalog, backupIssue, blocksAutoLine, crewBinDir, crewMode, loadConfig, logDir, logDirRefused, notify, readStdin, readText, statusSummary, takeBackupIssue, takeNewLarge, toolkit } from "./lib.mjs";
import { joinBlocks, sessionBlocks, sessionRoster, statusNoteBlock, statusShown } from "../lib/inject.mjs";
import { dashboardEnabled, ensureServer, touchLease } from "../dashboard/lifecycle.mjs";
import { loadRules } from "../lib/rules.mjs";

const read = readText;
// Session ids go into a shell line the lead runs: only plain id characters.
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const input = await readStdin();

// Package version, as the status block shows it.
let version = "?";
try {
  version = JSON.parse(read(join(ROOT, "package.json"))).version ?? "?";
} catch {}
// `crew` launcher and user agents -> Claude Code. Skipped on compaction. Never blocks or fails the hook.
let syncConflicts = [];
const warnings = []; // one status line each, for the user only
if (input.source !== "compact") {
  try {
    const { ensureLauncher } = await import("../lib/launcher.mjs");
    const { skipped } = ensureLauncher({ root: ROOT, version, dir: crewBinDir() });
    if (skipped && skipped !== "newer install present") warnings.push(`crew launcher not written: ${skipped}`);
  } catch (e) {
    warnings.push(`crew launcher not written: ${e?.message ?? e}`);
  }
  try {
    const { syncClaude } = await import("../lib/agents.mjs");
    const r = syncClaude();
    if (Array.isArray(r?.conflicts)) syncConflicts = r.conflicts;
    if (r?.error) warnings.push(`user agents not synced to Claude Code: ${r.error}`);
    if (r?.invalid?.length) warnings.push(`user agents with a mistake, not copied to Claude Code: ${r.invalid.join(", ")}. Ask in the chat to check them, or run: crew agents list`);
  } catch (e) {
    warnings.push(`user agents not synced to Claude Code: ${e?.message ?? e}`);
  }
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
  if (cg.refused) t.codegraphSkipped = cg.refused;
  else if (cg.action === "init" && (cg.started || cg.indexing)) t.codegraphIndexing = cg.root;
  if (cg.failed !== undefined) warnings.push(`the last background \`codegraph ${cg.action}\` failed (exit ${cg.failed}). Ask in the chat why, or run it in a terminal.`);
} catch {
  // Optional.
}
// Caveman Blocks: set up the repo, before the toolkit state is rendered. Never fails the hook.
try {
  const { blocksAuto } = await import("../lib/blocks-auto.mjs");
  const bl = blocksAuto({ cwd: input.cwd ?? process.cwd(), source: input.source });
  if (bl.action === "done") t.blocksRepo = join(bl.root, ".blocks");
  if (["done", "failed", "refused"].includes(bl.action)) t.blocksAuto = bl;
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
let rulesPending = 0;
if (mode !== "off") {
  // The text itself is built in lib/inject.mjs, shared with the dashboard preview.
  const crew = sessionRoster(input.cwd ?? process.cwd());
  config = crew.config;
  activeCount = crew.activeCount;
  let forget; // drops left-out notes and memories from the session's injected list
  // The user's rules load on their own, also with AGENTS_CREW_NOTES=off.
  const rules = await loadRules(input.cwd ?? process.cwd());
  rulesPending = rules.pending;
  // Context notes: optional, fail-soft, loaded only when enabled (keeps startup fast when off).
  if (String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off") {
    try {
      const nl = await import("../lib/notes.mjs");
      // The injected text may be gone from context: let memories and notes be injected again.
      if (input.source === "compact" || input.source === "clear") nl.resetInjected(input.session_id);
      if (!rules.unopened) notes = await nl.sessionNotes(input.cwd ?? process.cwd(), undefined, input.session_id);
      forget = (ids, memoryIds) => {
        nl.forgetInjected(input.session_id, ids);
        if (!input.session_id || !memoryIds.length) return;
        const st = nl.readNoteState(input.session_id);
        st.memories = st.memories.filter((id) => !memoryIds.includes(id));
        nl.writeNoteState(input.session_id, st);
      };
      if (input.source === "compact") {
        nl.resetPressure(input.session_id);
        compactLine = nl.COMPACT_LINE;
      }
    } catch {}
  }
  logDir();
  const built = sessionBlocks({
    logNote: logDirRefused() ? LOG_DIR_NOTE : "",
    crew,
    t,
    ui,
    notes,
    reportSession: input.session_id && SAFE_ID.test(input.session_id) ? input.session_id : null,
    compactLine,
    source: input.source,
    rules: rules.lines,
  });
  context = joinBlocks(built.blocks);
  try {
    forget?.((notes?.ids ?? []).slice(built.shown), (notes?.memories?.shown ?? []).slice(built.memories).map((m) => m.id));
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
    const res = bk.runBackup({
      settings,
      current: tp ? { path: tp, id: input.session_id, cwd, skip: input.source !== "resume" } : null,
      dirs: tp ? [dirname(resolve(tp))] : [],
      useIndex: true,
      limit: 5,
      budgetMs: 150,
      quality: 4,
      maxBytes: HOOK_BACKUP_MAX_BYTES,
    });
    backups = { state: "on", ...bk.backupStats() };
    // Taken only when it is shown.
    if (statusShown(input.source)) {
      const now = backupIssue(res);
      const last = takeBackupIssue();
      const errors = (now?.errors ?? 0) + (last?.errors ?? 0);
      const large = takeNewLarge([...(now?.large ?? []), ...(last?.large ?? [])]);
      if (last?.rebuilt) warnings.push(`session backups: ${last.rebuilt}, list rebuilt from the stored files, nothing pruned`);
      if (errors) warnings.push(`session backups: ${errors} failed. Ask in the chat to check, or run: crew backup run`);
      if (large) warnings.push(`session backups: ${large} transcript(s) over ${HOOK_BACKUP_MAX_BYTES / 1048576} MB not saved by the hooks. Ask in the chat to save them, or run: crew backup run`);
    }
  }
} catch (e) {
  warnings.push(`session backups failed: ${e?.message ?? e}`);
}

const out = {};
if (context) out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: context };
// The status block is shown only on a fresh start or resume (or unknown source): clear and
// compact re-inject context but do not need to nag the user again.
const showStatus = statusShown(input.source);
if (showStatus) {
  let roles = activeCount;
  try {
    if (mode === "off") roles = agentCatalog().active.size;
  } catch {}
  let summary = statusSummary({ version, roles, mode, t, ui, config, notes, rulesPending, backups, warnings });
  if (syncConflicts.length) {
    const item = `fix ~/.claude/agents/${syncConflicts[0]}.md conflicts (ask in the chat, or: crew agents list)`;
    summary = /\nEnable: {2}/.test(summary)
      ? summary.replace(/(\nEnable: {2}[^\n]*)/, (m) => `${m} · ${item}`)
      : summary.replace(/\nToggle:/, () => `\nEnable:  ${item}\nToggle:`);
  }
  if (context) out.hookSpecificOutput.additionalContext += "\n" + statusNoteBlock().text;
  notify(summary, out);
} else if (t.blocksAuto) {
  // Files in the repo changed: the user hears of it also without the status block.
  notify(blocksAutoLine(t.blocksAuto), out);
} else if (context) {
  process.stdout.write(JSON.stringify(out));
}
