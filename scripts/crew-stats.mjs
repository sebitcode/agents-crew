#!/usr/bin/env node
// Indexes the Agents Crew log into SQLite and prints Markdown stats.
//
//   node scripts/crew-stats.mjs [--since ISO] [--repo PATH] [--json]
//
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.

import { byModel, byRole, ingest, normalizeSince, openDb, summary } from "./lib/crew-db.mjs";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  const v = i === -1 ? undefined : args[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v; // a flag as value counts as missing
};
const fail = (msg) => {
  console.error(msg);
  process.exit(1);
};
const opts = { since: opt("--since"), repo: opt("--repo") };
if (args.includes("--since")) {
  if (opts.since === undefined) fail("invalid --since");
  try {
    opts.since = normalizeSince(opts.since);
  } catch {
    fail("invalid --since");
  }
}
if (args.includes("--repo") && opts.repo === undefined) fail("invalid --repo");

let data;
try {
  const db = await openDb();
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

const fmtDur = (ms) =>
  ms == null ? "–" : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
const fmtTok = (n) => (n ? (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)) : "–");
const cell = (s) => String(s ?? "–").replace(/\|/g, "\\|");
const s = data.summary;

console.log("## Crew stats");
console.log("");
console.log(`Ingested: ${data.ingest.added} added, ${data.ingest.updated} updated.`);
console.log("");
console.log("| Sessions | Dispatches | Done | Blocked | Running | Stale | Tokens | Time |");
console.log("|----------|-----------|------|---------|---------|-------|--------|------|");
console.log(`| ${s.sessions} | ${s.dispatches} | ${s.done} | ${s.blocked} | ${s.running} | ${s.stale} | ${fmtTok(s.tokens)} | ${fmtDur(s.duration_ms)} |`);
console.log("");
console.log("### By role");
console.log("");
console.log("| Role | Runs | Done | Blocked | Tokens | Avg time |");
console.log("|------|------|------|---------|--------|----------|");
for (const r of data.byRole) console.log(`| ${cell(r.role)} | ${r.runs} | ${r.done} | ${r.blocked} | ${fmtTok(r.tokens)} | ${fmtDur(r.avg_ms)} |`);
console.log("");
console.log("### By model");
console.log("");
console.log("| Model | Runs | Tokens | Avg time |");
console.log("|-------|------|--------|----------|");
for (const r of data.byModel) console.log(`| ${cell(r.model)} | ${r.runs} | ${fmtTok(r.tokens)} | ${fmtDur(r.avg_ms)} |`);
