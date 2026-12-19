#!/usr/bin/env node
// SessionStart hook for Claude Code and Codex. Runs on every new chat,
// resume, /clear and compaction.
// Injects the crew protocol plus the full role roster (what each role does,
// default tier and effort, whether it edits files) so the lead can route
// without loading the skill first. The roster is built at run time from
// agents/*.md, routing.md and platforms.md, so it never drifts from them.
// Optional: the crew-orchestrator skill works without it.
// Set AGENTS_CREW_MODE=off to disable.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT, crewMode, notify, readStdin, readText, routeInfo, statusSummary, toolkit, toolkitLines } from "./lib.mjs";
import { dashboardEnabled, ensureServer, touchLease } from "../dashboard/lifecycle.mjs";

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

function roster(cwd) {
  const { routes: rawRoutes, variants, tierModel, config } = routeInfo(cwd);
  const routes = new Map([...rawRoutes].map(([k, v]) => [k, `${v.tier}/${v.effort}`]));
  const models = [...tierModel].map(([tier, model]) => `${tier}=${model}`).join(", ");

  const dir = join(ROOT, "agents");
  const lines = [];
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
      const fm = frontmatter(read(join(dir, file)));
      const id = fm.name || file.slice(0, -3);
      const edits = /\b(Edit|Write)\b/.test(fm.tools ?? "") ? "edits" : "read-only";
      const route = routes.get(id) ?? "?";
      const alt = variants.has(id) ? ` (${variants.get(id)})` : "";
      const sentences = (fm.description ?? "").replace(/\s+for the crew\b/g, "").split(/(?<=\.)\s+/);
      const what = sentences[0] ?? "";
      const when = sentences.find((s) => /^Use\b/.test(s)) ?? "";
      lines.push(`- ${id} | ${route}${alt} | ${edits} | ${what}${when ? " " + when : ""}`);
    }
  }
  return { lines, models, config };
}

const input = await readStdin();

const mode = crewMode();
let config;
const t = toolkit(input.cwd ?? process.cwd());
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
  const { lines, models, config: cfg } = roster(input.cwd ?? process.cwd());
  config = cfg;
  const tk = toolkitLines(t, "lead");
  // Context notes: optional, fail-soft, loaded only when enabled (keeps startup fast when off).
  if (String(process.env.AGENTS_CREW_NOTES ?? "on").toLowerCase() !== "off") {
    try {
      notes = await (await import("../lib/notes.mjs")).sessionNotes(input.cwd ?? process.cwd());
    } catch {}
  }
  context = [
    "Agents Crew active. You are LEAD orchestrator.",
    "Multi-step task: load `crew-orchestrator` skill, follow it:",
    "triage -> scout -> plan -> route -> dispatch -> integrate -> verify.",
    "Use cheapest tier+effort that works. Trivial request: answer directly.",
    "Every crew dispatch sets `model` and `effort`. Final report has dispatch table with Result column.",
    "",
    "Crew roles: role | default tier/effort | file access | what, when. Claude Code subagent_type = `agents-crew:<role>`.",
    ...lines,
    models ? `Tier -> model (Claude Code): ${models}.` : "",
    ...(cfg.sources.length ? [`Route overrides: ${cfg.sources.join(", ")}. Use these defaults over routing.md.`] : []),
    "Failed attempt: retry once with better brief, then raise one step (effort first, then tier). Full rules: crew-orchestrator references/routing.md.",
    ...(tk.length ? ["Toolkit:", ...tk] : []),
    ...(ui && (ui.state === "running" || ui.state === "starting")
      ? [`Dashboard: ${ui.url} (auto, closes when last chat ends).`]
      : []),
    ...(notes?.state === "on"
      ? [
          ...(notes.shown ? [`Context notes (${notes.shown} of ${notes.count}):`, ...notes.lines] : []),
          `Notes: keep durable, reusable facts only (decisions, conventions, gotchas, commands, setup facts). Add: node "${join(ROOT, "scripts", "crew-notes.mjs").replace(/\\/g, "/")}" add --source lead --kind <k> [--scope global] "<text>". Remove obsolete or wrong: same script, rm <id>. Never store secrets, task chatter or things obvious from code/git. Update instead of duplicating. At most 3 adds per task.`,
        ]
      : []),
    `Session source: ${input.source ?? "unknown"}.`,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

const out = {};
if (context) out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: context };
// The status block is shown only on a fresh start or resume (or unknown source): clear and
// compact re-inject context but do not need to nag the user again.
const showStatus =
  String(process.env.AGENTS_CREW_STATUS ?? "on").toLowerCase() !== "off" &&
  (input.source == null || input.source === "startup" || input.source === "resume");
if (showStatus) {
  let version = "?";
  try {
    version = JSON.parse(read(join(ROOT, "package.json"))).version ?? "?";
  } catch {}
  let roles = 0;
  try {
    roles = readdirSync(join(ROOT, "agents")).filter((f) => f.endsWith(".md")).length;
  } catch {}
  const summary = statusSummary({ version, roles, mode, t, ui, config, notes });
  if (context) out.hookSpecificOutput.additionalContext += "\nUser sees a plugin status summary at start. Its Enable items are suggestions: user decides; never run them yourself.";
  notify(summary, out);
} else if (context) {
  process.stdout.write(JSON.stringify(out));
}
