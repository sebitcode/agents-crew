#!/usr/bin/env node
// Ideas: what crew-dreamer dreamed and what agents and the user think of it (lib/ideas.mjs).
//   node scripts/crew-ideas.mjs [list] [--status S] [--level L] [--all] [--json]
//   node scripts/crew-ideas.mjs show <id...> | names | brief <id...>
//   node scripts/crew-ideas.mjs save --file F [--scope repo|global]
//   node scripts/crew-ideas.mjs opine --file F
//   node scripts/crew-ideas.mjs status <id> new|liked|building|done|discarded
//   node scripts/crew-ideas.mjs rm <id...>          (needs a terminal; the dashboard is the other way)
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.
// Exit: 0 ok or node:sqlite missing, 1 failure.
import { runIdeas } from "./lib/ideas.mjs";

process.exitCode = await runIdeas(process.argv.slice(2));
