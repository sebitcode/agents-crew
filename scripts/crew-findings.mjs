#!/usr/bin/env node
// Findings: defects the crew proved or suspects in this project (lib/findings.mjs).
//   node scripts/crew-findings.mjs [list] [--status S] [--kind K] [--all] [--json]
//   node scripts/crew-findings.mjs show <id...> [--json]
//   node scripts/crew-findings.mjs save --file F
//   node scripts/crew-findings.mjs status <id> open|fixed|verified|accepted|false_positive [--reason "..."]
//   node scripts/crew-findings.mjs rm <id...>        (needs a terminal)
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.
// Exit: 0 ok or node:sqlite missing, 1 failure.
import { runFindings } from "./lib/findings.mjs";

process.exitCode = await runFindings(process.argv.slice(2));
