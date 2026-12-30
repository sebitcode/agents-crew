// crew db ...: inspect and maintain the stats database.
import { backupDb, dbInfo, openDb, reindex, resetDb, vacuumDb } from "../lib/crew-db.mjs";
import { assertLogDir } from "../hooks/lib.mjs";
import { confirm, out, parseArgs, printJson, runCli, UsageError } from "./common.mjs";

const USAGE = `Usage: crew db <command>

  info [--json]                 size, schema version, rows per table
  backup [dest]                 consistent copy of the database
  vacuum                        compact the database file
  reindex                       rebuild stats from the event logs (notes, todos, memories, rules, ideas and findings stay)
  reset [--include-notes] [--yes]
                                clear stats; notes, todos, memories, rules, ideas and findings stay unless --include-notes,
                                which needs your own terminal, also with --yes`;

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const countsLine = (c) => Object.entries(c).map(([k, v]) => `${k}=${v}`).join(" ") || "none";

async function open() {
  try {
    return await openDb();
  } catch (err) {
    if (err && err.code === "NO_SQLITE") throw new Error("needs Node 22.13+");
    throw err;
  }
}

async function handle(argv) {
  const [cmd, ...rest] = argv;
  const known = ["info", "backup", "vacuum", "reindex", "reset"];
  if (!known.includes(cmd)) throw new UsageError(`unknown command ${cmd}`);
  const { flags, pos } = parseArgs(rest, { bool: ["json", "include-notes", "yes"] });
  const maxPos = cmd === "backup" ? 1 : 0;
  if (pos.length > maxPos) throw new UsageError(`unexpected argument ${pos[maxPos]}`);
  if (cmd !== "info" && flags.json) throw new UsageError(`--json is not valid for ${cmd}`);
  if (cmd !== "reset" && (flags["include-notes"] || flags.yes)) throw new UsageError(`option not valid for ${cmd}`);

  if (cmd !== "info" && cmd !== "backup") assertLogDir();

  // --include-notes deletes what only the user may delete (rules, findings): --yes is not enough.
  if (flags["include-notes"] && !process.stdin.isTTY) throw new Error("reset --include-notes deletes your own data: run it in your own terminal");

  if (cmd === "reset" && !flags.yes) {
    if (!process.stdin.isTTY) throw new Error("not a terminal: use --yes to confirm reset");
    const what = flags["include-notes"] ? "stats AND notes, todos, memories, rules, ideas and findings" : "stats (notes, todos, memories, rules, ideas and findings stay)";
    if (!(await confirm(`Clear ${what}?`))) {
      out("cancelled");
      return 1;
    }
  }

  const db = await open();
  try {
    if (cmd === "info") {
      const info = dbInfo(db);
      if (flags.json) return void printJson(info);
      out(`path: ${info.path}`);
      out(`size: ${kb(info.sizeBytes)} (wal ${kb(info.walBytes)})`);
      out(`schema: ${info.schemaVersion}`);
      out(`unread log: ${kb(info.unreadLogBytes)}`);
      for (const t of info.tables) out(`${t.name}: ${t.rows}`);
    } else if (cmd === "backup") {
      out(`backup: ${backupDb(db, pos[0])}`);
    } else if (cmd === "vacuum") {
      const r = vacuumDb(db);
      out(`size: ${kb(r.before)} -> ${kb(r.after)}`);
    } else if (cmd === "reindex") {
      const r = reindex(db);
      out(`backup: ${r.backup}`);
      out(`before: ${countsLine(r.before)}`);
      out(`after: ${countsLine(r.after)}`);
    } else {
      const before = dbInfo(db);
      const r = resetDb(db, { includeNotes: Boolean(flags["include-notes"]) });
      if (r.backup) out(`backup: ${r.backup}`);
      const after = dbInfo(db);
      const fmt = (i) => i.tables.map((t) => `${t.name}=${t.rows}`).join(" ");
      out(`before: ${fmt(before)}`);
      out(`after: ${fmt(after)}`);
    }
    return 0;
  } finally {
    db.close();
  }
}

export const run = (argv) => runCli("db", USAGE, argv, handle);
