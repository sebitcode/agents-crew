#!/usr/bin/env node
// Prints the effective routes (defaults + user config + repo config) and config files.
//
//   node scripts/crew-config.mjs [--json] [--help]

import { logDir, routeInfo } from "./hooks/lib.mjs";
import { join } from "node:path";

const args = process.argv.slice(2);
const USAGE = `Usage: node scripts/crew-config.mjs [--json] [--help]

Shows the effective route per role: routing.md defaults, then the user file,
then the repo file (nearest .agents-crew.json at the cwd or an ancestor).

  --json   machine-readable output
  --help   this text

Files:
  User:  <log dir>/config.json (default ~/.agents-crew/config.json)
  Repo:  .agents-crew.json`;
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const { routes, routeSource, tierModel, modelSource, config } = routeInfo(process.cwd());
const rows = [...routes].map(([role, r]) => ({
  role,
  tier: r.tier,
  effort: r.effort,
  model: tierModel.get(r.tier) ?? "?",
  source: routeSource.get(role) ?? "default",
}));
const models = Object.fromEntries([...tierModel].map(([tier, model]) => [tier, { model, source: modelSource.get(tier) ?? "default" }]));

if (args.includes("--json")) {
  console.log(
    JSON.stringify({ routes: rows, models, userFile: join(logDir(), "config.json"), sources: config.sources, overrides: config.count, warnings: config.warnings }, null, 2),
  );
} else {
  const out = ["| role | tier | effort | model | source |", "|---|---|---|---|---|"];
  for (const r of rows) out.push(`| ${r.role} | ${r.tier} | ${r.effort} | ${r.model} | ${r.source} |`);
  out.push("");
  out.push(`Tier -> model: ${Object.entries(models).map(([t, m]) => `${t}=${m.model}${m.source === "default" ? "" : ` (${m.source})`}`).join(", ")}`);
  out.push(`Config files in use: ${config.sources.length ? config.sources.join(", ") : "none"} (${config.count} overrides)`);
  out.push(`User file: ${join(logDir(), "config.json")}. Repo file: .agents-crew.json`);
  for (const w of config.warnings) out.push(`Warning: ${w}`);
  console.log(out.join("\n"));
}
