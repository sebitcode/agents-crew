#!/usr/bin/env node
// Session transcript backups (brotli) kept under <log dir>/backups.
//   node scripts/crew-backup.mjs list [--json]
//   node scripts/crew-backup.mjs run [--dir <folder>]...
//   node scripts/crew-backup.mjs show <session_id> [--raw]
//   node scripts/crew-backup.mjs prune
// No dependencies. The hooks run the same code on their own; this CLI is for manual use.

import { resolve } from "node:path";
import { loadConfig } from "./hooks/lib.mjs";
import { backupSettings, backupsDir, listBackups, normalizeEntries, pruneBackups, readBackup, renderText, runBackup } from "./lib/backup.mjs";

const USAGE = `Usage: node scripts/crew-backup.mjs <command> [options]

Commands:
  list [--json]            backups, newest first
  run [--dir <folder>]...  back up every known transcript now (no time limit);
                           --dir adds a folder of *.jsonl transcripts to scan
  show <session_id> [--raw]  print a backed up conversation as text; --raw prints the JSONL
  prune                    apply retention (keep_days, max_mb) now
Options:
  -h, --help               show this help

Files: <log dir>/backups/<YYYY-MM>/<session_id>.jsonl.br plus index.json.
Settings (your config.json): "backup": { "enabled": true, "keep_days": 90, "max_mb": 500 }
  A repo's .agents-crew.json can only set "enabled": false.
Environment:
  AGENTS_CREW_LOG_DIR   log folder (default ~/.agents-crew)
  AGENTS_CREW_BACKUP=off  no automatic backups (hooks) and no run
Hooks back up the chat transcript at SessionEnd and catch up at SessionStart.`;

const fail = (msg) => {
  console.error(`crew-backup: ${msg}`);
  process.exit(1);
};

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const flags = new Set();
const dirs = [];
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json" || a === "--raw") flags.add(a);
  else if (a === "--dir" || a.startsWith("--dir=")) {
    const v = a === "--dir" ? argv[++i] : a.slice(6);
    if (!v) fail("--dir needs a folder");
    dirs.push(resolve(v));
  } else if (a.startsWith("-")) fail(`unknown flag ${a} (see --help)`);
  else pos.push(a);
}
const cmd = pos.shift() ?? "list";
if (!["list", "run", "show", "prune"].includes(cmd)) fail(`unknown command ${cmd} (see --help)`);
if (flags.has("--json") && cmd !== "list") fail("--json is for list");
if (flags.has("--raw") && cmd !== "show") fail("--raw is for show");
if (dirs.length && cmd !== "run") fail("--dir is for run");

const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
const settings = backupSettings(loadConfig(process.cwd()));
// One row per backup: the table cuts long titles (--json keeps them whole).
const clipTitle = (t) => (String(t ?? "").length > 80 ? String(t).slice(0, 79) + "…" : String(t ?? ""));

if (cmd === "list") {
  const { items } = listBackups({ limit: 1_000_000 });
  if (flags.has("--json")) console.log(JSON.stringify(items, null, 2));
  else if (!items.length) console.log("no backups");
  else {
    console.log(`Session backups (${items.length}) in ${backupsDir()}`);
    for (const r of items) {
      const ratio = r.bytes_br ? ` ${(r.bytes_raw / r.bytes_br).toFixed(1)}x` : "";
      console.log(`${r.id}  ${String(r.last_ts ?? "").slice(0, 16).replace("T", " ")}  ${r.messages} msgs  ${size(r.bytes_raw)} -> ${size(r.bytes_br)}${ratio}  ${clipTitle(r.title)}`);
    }
  }
} else if (cmd === "run") {
  if (!settings.enabled) {
    console.log("backups are disabled (AGENTS_CREW_BACKUP=off or backup.enabled=false)");
  } else {
    const r = runBackup({ settings, useIndex: true, siblings: true, dirs, waitMs: 5000 });
    if (r.busy) fail("another backup is running; try again in a moment");
    console.log(`backed up ${r.backed.length}, unchanged ${r.unchanged}, skipped ${r.skipped}, errors ${r.errors}, pruned ${r.pruned} (${r.ms} ms)`);
    if (r.errors) process.exitCode = 1;
  }
} else if (cmd === "show") {
  const id = pos[0];
  if (!id || pos.length > 1) fail("show needs one session id");
  try {
    const { raw } = readBackup(id, flags.has("--raw") ? { maxBytes: 1024 ** 3 } : undefined);
    if (flags.has("--raw")) process.stdout.write(raw);
    else process.stdout.write(renderText(normalizeEntries(raw.toString("utf8"))) + "\n");
  } catch (e) {
    fail(e?.code === "E2BIG" ? "backup is too large to show as text; use --raw" : `${id}: ${e?.message ?? "failed"}`);
  }
} else {
  if (settings.noPrune) fail(`nothing pruned: fix your config first (${settings.noPrune})`);
  const r = pruneBackups(settings, { waitMs: 5000 });
  if (r.busy) fail("another backup is running; try again in a moment");
  if (r.rebuilt) console.log(`${r.rebuilt}, list rebuilt from the stored files; nothing pruned in this run. Check \`crew backup list\`, then prune again.`);
  else console.log(`pruned ${r.removed.length} backup(s) (keep_days ${settings.keepDays}, max_mb ${settings.maxMb})`);
}
