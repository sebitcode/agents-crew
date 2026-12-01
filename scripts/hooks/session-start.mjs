#!/usr/bin/env node
// SessionStart hook for Claude Code and Codex. Runs on every new chat,
// resume, /clear and compaction.
// Injects the crew protocol plus the full role roster (what each role does,
// default tier and effort, whether it edits files) so the lead can route
// without loading the skill first. The roster is built at run time from
// agents/*.md, routing.md and platforms.md, so it never drifts from them.
// Optional: the crew-orchestrator skill works without it.
// Set AGENTS_CREW_MODE=off to disable.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crewMode, emit, readStdin } from "./lib.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILL = join(ROOT, "skills", "crew-orchestrator", "references");

function read(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  for (const line of (m?.[1] ?? "").split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

// Markdown table rows as arrays of trimmed cells (header and divider skipped).
function tableRows(text, heading) {
  const start = text.indexOf(heading);
  if (start === -1) return [];
  const rows = [];
  for (const line of text.slice(start).split(/\r?\n/).slice(1)) {
    if (line.startsWith("#")) break;
    if (!line.startsWith("|") || /^\|\s*-/.test(line)) continue;
    rows.push(line.split("|").slice(1, -1).map((c) => c.trim().replace(/`/g, "")));
  }
  return rows.slice(1); // drop header
}

function roster() {
  // Default route per role: first row per role wins (builder has a fast/low variant).
  const routes = new Map();
  const variants = new Map();
  for (const [role, tier, effort, , when] of tableRows(read(join(SKILL, "routing.md")), "## Default route per role")) {
    if (!routes.has(role)) routes.set(role, `${tier}/${effort}`);
    else variants.set(role, `${tier}/${effort} for ${when.toLowerCase()}`);
  }

  // Tier -> Claude Code model.
  const models = tableRows(read(join(SKILL, "platforms.md")), "## Claude Code")
    .filter((r) => r.length >= 2)
    .map(([tier, model]) => `${tier}=${model}`)
    .join(", ");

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
  return { lines, models };
}

const input = await readStdin();

if (crewMode() !== "off") {
  const { lines, models } = roster();
  emit(
    "SessionStart",
    [
      "Agents Crew active. You are LEAD orchestrator.",
      "Multi-step task: load `crew-orchestrator` skill, follow it:",
      "triage -> scout -> plan -> route -> dispatch -> integrate -> verify.",
      "Use cheapest tier+effort that works. Trivial request: answer directly.",
      "Every crew dispatch sets `model` and `effort`. Final report has dispatch table with Result column.",
      "",
      "Crew roles: role | default tier/effort | file access | what, when. Claude Code subagent_type = `agents-crew:<role>`.",
      ...lines,
      models ? `Tier -> model (Claude Code): ${models}.` : "",
      "Failed attempt: retry once with better brief, then raise one step (effort first, then tier). Full rules: crew-orchestrator references/routing.md.",
      `Session source: ${input.source ?? "unknown"}.`,
    ]
      .filter((l) => l !== "")
      .join("\n"),
  );
}
