#!/usr/bin/env node
// Summarises the Agents Crew log (~/.agents-crew/log.jsonl) as Markdown.
//
//   node scripts/crew-log.mjs              last session
//   node scripts/crew-log.mjs --sessions 5 last 5 sessions
//   node scripts/crew-log.mjs --all        every session in the log
//   node scripts/crew-log.mjs --session <id>
//   node scripts/crew-log.mjs --path       print the log file path
//
// Set AGENTS_CREW_LOG_DIR to read a log from another folder.

import { existsSync, readFileSync } from "node:fs";
import { fmtDuration as fmtDur, fmtTokens as fmtTok } from "./lib/format.mjs";
import { logPath } from "./hooks/lib.mjs";

const args = process.argv.slice(2);
const USAGE = `Usage: node scripts/crew-log.mjs [options]

Summarises the crew log as Markdown (default: last session).

Options:
  --sessions <n>   last n sessions (positive integer)
  --all            every session in the log
  --session <id>   one session by id
  --path           print the log file path
  -h, --help       show this help

Environment:
  AGENTS_CREW_LOG_DIR  folder with log.jsonl (default ~/.agents-crew)`;
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--sessions" || args[i] === "--session") i++;
  else if (args[i] !== "--all" && args[i] !== "--path") fail(`unknown option: ${args[i]}\nuse --help for usage`);
}
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : (args[i + 1] ?? true);
};

let sessionCount = 1;
if (args.includes("--sessions")) {
  const raw = opt("--sessions");
  sessionCount = /^\d+$/.test(String(raw)) ? Number(raw) : 0;
  if (sessionCount < 1) fail("invalid --sessions (positive integer)");
}

const file = logPath();
if (args.includes("--path")) {
  console.log(file);
  process.exit(0);
}
if (!existsSync(file)) {
  console.log(`No crew activity logged yet (${file}).`);
  console.log("The log fills when Claude Code dispatches crew roles with the plugin hooks on.");
  process.exit(0);
}

const events = readFileSync(file, "utf8").split("\n").flatMap((line) => {
  try {
    return line.trim() ? [JSON.parse(line)] : [];
  } catch {
    return [];
  }
});

// Sessions in order of first appearance.
const order = [];
const bySession = new Map();
for (const e of events) {
  const id = e.session_id ?? "unknown";
  if (!bySession.has(id)) {
    bySession.set(id, []);
    order.push(id);
  }
  bySession.get(id).push(e);
}

let chosen;
if (opt("--session")) chosen = [String(opt("--session"))].filter((id) => bySession.has(id));
else if (args.includes("--all")) chosen = order;
else chosen = order.slice(-sessionCount);

if (!chosen.length) {
  console.log("No matching session in the log.");
  process.exit(0);
}

const time = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "");
const cell = (s) => String(s ?? "–").replace(/\|/g, "\\|");

const totals = new Map(); // model -> { runs, tokens, ms }
let blockedTotal = 0;

for (const id of chosen) {
  const list = bySession.get(id);
  const first = list[0];
  console.log(`## Session ${id.slice(0, 8)} · ${new Date(first.ts).toLocaleString()}`);
  if (first.cwd) console.log(`\`${first.cwd}\``);
  console.log("");
  console.log("| # | Time | Role | Model | Effort | Status | Duration | Tokens | Task |");
  console.log("|---|------|------|-------|--------|--------|----------|--------|------|");

  const rows = [];
  for (const e of list) {
    if (e.event === "dispatch" || e.event === "blocked") rows.push({ ...e, status: e.event === "blocked" ? `blocked: ${e.reason}` : "running" });
  }
  // Attach launch and completion data to each dispatch.
  for (const row of rows) {
    if (row.event !== "dispatch") continue;
    const launch = list.find((e) => e.event === "launched" && e.tool_use_id === row.tool_use_id);
    const done = list.find(
      (e) => e.event === "done" && (e.tool_use_id === row.tool_use_id || (launch && e.agent_id === launch.agent_id)),
    );
    row.resolved = done?.resolved_model ?? launch?.resolved_model ?? null;
    if (done) {
      row.status = "done";
      row.duration_ms = done.duration_ms;
      row.tokens = done.tokens;
    }
  }

  rows.forEach((r, i) => {
    const model = r.resolved ? `${r.model ?? "inherit"} (${r.resolved.replace(/^claude-/, "")})` : (r.model ?? "inherit");
    console.log(
      `| ${i + 1} | ${time(r.ts)} | ${r.role} | ${cell(model)} | ${r.effort ?? "–"} | ${cell(r.status)} | ${fmtDur(r.duration_ms)} | ${fmtTok(r.tokens)} | ${cell(r.task)} |`,
    );
    if (r.event === "blocked") {
      blockedTotal++;
      return;
    }
    const key = r.model ?? "inherit";
    const t = totals.get(key) ?? { runs: 0, tokens: 0, ms: 0 };
    t.runs++;
    t.tokens += r.tokens ?? 0;
    t.ms += r.duration_ms ?? 0;
    totals.set(key, t);
  });
  if (!rows.length) console.log("| – | | no crew dispatches | | | | | | |");
  console.log("");
}

console.log("### Totals");
console.log("");
console.log("| Model | Dispatches | Tokens | Time |");
console.log("|-------|-----------|--------|------|");
for (const [model, t] of totals) console.log(`| ${model} | ${t.runs} | ${fmtTok(t.tokens)} | ${fmtDur(t.ms)} |`);
console.log("");
console.log(`Blocked dispatches: ${blockedTotal}. Log: \`${file}\``);
