#!/usr/bin/env node
// Indexes the Agents Crew log into SQLite and prints Markdown stats.
//
//   node scripts/crew-stats.mjs [--since ISO] [--repo PATH] [--json]
//
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.

import { fmtDuration as fmtDur, fmtTokens as fmtTok, fmtUsd } from "./lib/format.mjs";
import { byModel, byRole, ingest, normalizeSince, openDb, summary } from "./lib/crew-db.mjs";
import { loadConfig } from "./hooks/lib.mjs";

const args = process.argv.slice(2);
const USAGE = `Usage: node scripts/crew-stats.mjs [options]

Indexes the crew log into SQLite and prints Markdown stats.

Options:
  --since <date>  only runs since ISO date (2026-12-01 or 2026-12-01T10:00:00Z)
  --repo <path>   only runs for this repo
  --json          print JSON instead of Markdown
  -h, --help      show this help

Environment:
  AGENTS_CREW_LOG_DIR  folder with log.jsonl and crew.db (default ~/.agents-crew)

Cost uses a built-in price table; override it with "pricing" in config.json.
Needs Node 22.13+ (node:sqlite).`;
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--since" || args[i] === "--repo") i++;
  else if (args[i] !== "--json") {
    console.error(`unknown option: ${args[i]}\nuse --help for usage`);
    process.exit(1);
  }
}
const opt = (name) => {
  const i = args.indexOf(name);
  const v = i === -1 ? undefined : args[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v; // a flag as value counts as missing
};
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const config = loadConfig(process.cwd());
const opts = { since: opt("--since"), repo: opt("--repo"), pricing: config.pricing };
if (args.includes("--since")) {
  if (opts.since === undefined) fail("invalid --since (use ISO date, e.g. 2026-12-01 or 2026-12-01T10:00:00Z)");
  try {
    opts.since = normalizeSince(opts.since);
  } catch {
    fail("invalid --since (use ISO date, e.g. 2026-12-01 or 2026-12-01T10:00:00Z)");
  }
}
if (args.includes("--repo") && opts.repo === undefined) fail("invalid --repo");

let data;
try {
  const db = await openDb(undefined, { pricing: config.pricing });
  try {
    const { added, updated } = ingest(db);
    data = { ingest: { added, updated }, summary: summary(db, opts), byRole: byRole(db, opts), byModel: byModel(db, opts) };
  } finally {
    db.close();
  }
} catch (e) {
  if (e?.code === "NO_SQLITE") {
    console.log(e.message);
    process.exit(0);
  }
  const msg = String(e?.message ?? e).split("\n")[0];
  fail(/locked|busy/i.test(msg) ? "crew db busy, retry" : `crew stats failed: ${msg}`);
}

if (args.includes("--json")) {
  console.log(JSON.stringify(data, null, 2));
  process.exit(0);
}

const cell = (s) => String(s ?? "–").replace(/\|/g, "\\|");
const s = data.summary;

console.log("## Crew stats");
console.log("");
console.log(`Ingested: ${data.ingest.added} added, ${data.ingest.updated} updated.`);
console.log("");
console.log("| Sessions | Dispatches | Done | Blocked | Running | Stale | Not started | Tokens | Time |");
console.log("|----------|-----------|------|---------|---------|-------|-------------|--------|------|");
console.log(`| ${s.sessions} | ${s.dispatches} | ${s.done} | ${s.blocked} | ${s.running} | ${s.stale} | ${s.not_started} | ${fmtTok(s.tokens)} | ${fmtDur(s.duration_ms)} |`);
console.log("");
console.log("| Cost | All-opus equiv. | Savings | Retries | Escalations |");
console.log("|------|-----------------|---------|---------|-------------|");
const known = s.cost_known_runs > 0;
console.log(`| ${known ? fmtUsd(s.cost_usd) : "–"} | ${known ? fmtUsd(s.opus_equiv_usd) : "–"} | ${known ? fmtUsd(s.savings_usd) : "–"} | ${s.retries} | ${s.escalations} |`);
if (s.cost_unknown_runs > 0) {
  console.log("");
  console.log(`Cost known for ${s.cost_known_runs} of ${s.cost_known_runs + s.cost_unknown_runs} runs (older runs predate token breakdown).`);
}
console.log("");
console.log("### By role");
console.log("");
console.log("| Role | Runs | Done | Blocked | Tokens | Cost | Avg time |");
console.log("|------|------|------|---------|--------|------|----------|");
for (const r of data.byRole) console.log(`| ${cell(r.role)} | ${r.runs} | ${r.done} | ${r.blocked} | ${fmtTok(r.tokens)} | ${fmtUsd(r.cost_usd)} | ${fmtDur(r.avg_ms)} |`);
console.log("");
console.log("### By model");
console.log("");
console.log("| Model | Runs | Tokens | Cost | Avg time |");
console.log("|-------|------|--------|------|----------|");
for (const r of data.byModel) console.log(`| ${cell(r.model)} | ${r.runs} | ${fmtTok(r.tokens)} | ${fmtUsd(r.cost_usd)} | ${fmtDur(r.avg_ms)} |`);
