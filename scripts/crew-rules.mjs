#!/usr/bin/env node
// Rules: mandatory instructions the user set, loaded first for their audience (lib/rules.mjs).
//
//   node scripts/crew-rules.mjs add "<rule>" [--why "<reason>"] [--audience lead|all|<role>] [--scope repo|global]
//   node scripts/crew-rules.mjs list [--all] [--json]
//   node scripts/crew-rules.mjs show <id>
//   node scripts/crew-rules.mjs edit <id> [rule] [--why R] [--audience A]
//   node scripts/crew-rules.mjs approve|off|rm <id...>
//
// DB: <log dir>/crew.db (AGENTS_CREW_LOG_DIR moves it). Needs Node 22.13+.

import { runRules } from "./lib/rules.mjs";

process.exitCode = await runRules(process.argv.slice(2));
