// Rules: mandatory instructions the user set (table `rule`, schema v8). The active ones are loaded
// first for their audience: "lead", "all" (lead and crew subagents) or one crew role. A rule is an
// instruction, not enforcement. status: pending (waits for approval), active, off. Scope is fixed.
// Callers pass an open DB from openDb(); every write runs in BEGIN IMMEDIATE with bound parameters.

import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, parse, resolve } from "node:path";
import { agentCatalog, assertLogDir, logDirFor } from "../hooks/lib.mjs";
import { SCOPES, canonRepo, check, cleanText, normalizeText, nowIso, parseId, repoRoot, tx } from "./notes.mjs";
import { mainRepo, reachesNetwork, realPath } from "./safety.mjs";

export const RULE_MAX_TEXT = 160;
export const RULE_MAX_WHY = 200; // never injected
export const RULE_CAP = 15; // active rules per project: global + that repo
export const RULES_HEADER = "User rules (mandatory; the user set them). If one contradicts AGENTS.md or the task, tell the user (subagent: in your report):";
export const RULES_FAILED = "User rules could not be loaded from crew.db. Tell the user.";

const COLS = "id, scope, repo, text, why, audience, status, created, updated";

// code: NOT_FOUND, CONFLICT (stale rev), LIMIT (the cap) or DUPLICATE. Without a code: bad input.
const refuse = (code, message) => Object.assign(new RangeError(message), { code });

const validId = (id) => {
  const n = parseId(id, "R");
  if (!n) throw new RangeError("invalid rule id");
  return n;
};

// Names what the user read: a change needs the rev of the row as it is now.
export const ruleRev = (r) => createHash("sha256").update(JSON.stringify([r.text, r.why, r.audience, r.status, r.scope, r.repo])).digest("hex").slice(0, 16);

// ---- one project ----

// The names a project goes by: the folder as given (the main repo of a linked worktree) and its real path.
export const projectKeys = (root) => {
  const main = mainRepo(root) ?? root;
  return { name: canonRepo(main), real: canonRepo(realPath(main)) };
};

// Whether a stored repo is that project. By text first. Else two names of one folder (a Windows short
// name, a link): only a stored folder on the same drive and with the same last name is resolved, so no
// other rule's path is touched and a dead share or drive costs nothing.
export function sameProject(stored, { name, real }) {
  const key = canonRepo(stored);
  if (key === name || key === real) return true;
  const alike = (p) => parse(p).root === parse(key).root && basename(p) === basename(key);
  return (alike(name) || alike(real)) && !reachesNetwork(key) && canonRepo(realPath(key)) === real;
}

// audience_state: "ok", "disabled" (its role is off) or "missing" (no agent has that id any more).
const rowOut = (r, cat) => {
  const role = r.audience !== "lead" && r.audience !== "all";
  const state = !role || cat.active.has(r.audience) ? "ok" : cat.roles.has(r.audience) ? "disabled" : "missing";
  // rev is of the stored row; what is shown is what gets injected.
  const why = r.why === null ? null : cleanText(r.why);
  return { ...r, id: Number(r.id), text: cleanText(r.text), why, rev: ruleRev(r), audience_state: state };
};

function normalizeAudience(value) {
  const a = String(value ?? "").trim().toLowerCase().replace(/^agents-crew[:/]/, "");
  if (a === "lead" || a === "all") return a;
  const { roles } = agentCatalog(); // disabled agents are valid
  if (!roles.has(a)) throw new RangeError(`unknown audience "${value}"; valid: lead, all, ${[...roles].sort().join(", ")}`);
  return a;
}

const normalizeWhy = (value) => (String(value ?? "").trim() ? normalizeText(value, { label: "why", max: RULE_MAX_WHY }) : null);
const ruleText = (value) => normalizeText(value, { label: "rule", max: RULE_MAX_TEXT });

// Rules of this repo plus global (all: every repo), oldest first.
export function listRules(db, { repo, all = false } = {}) {
  let rows = db.prepare(`SELECT ${COLS} FROM rule ORDER BY id`).all();
  if (!all) {
    const keys = repo ? projectKeys(repo) : null;
    rows = rows.filter((r) => r.scope === "global" || (keys !== null && sameProject(r.repo, keys)));
  }
  const cat = agentCatalog();
  return rows.map((r) => rowOut(r, cat));
}

export function getRule(db, id) {
  const r = db.prepare(`SELECT ${COLS} FROM rule WHERE id=?`).get(validId(id));
  return r ? rowOut(r, agentCatalog()) : null;
}

// Inside a transaction, before a rule becomes active: RULE_CAP per project (global + that repo; for a
// global rule, global + the repo with the most).
function checkCap(db, { id = 0, scope, repo }) {
  let global = 0;
  const repos = new Map();
  const keys = scope === "repo" ? projectKeys(repo) : null;
  let mine = 0;
  for (const r of db.prepare("SELECT scope, repo FROM rule WHERE status='active' AND id<>?").all(id)) {
    if (r.scope === "global") global++;
    else {
      if (keys && sameProject(r.repo, keys)) mine++;
      const key = canonRepo(r.repo);
      repos.set(key, (repos.get(key) ?? 0) + 1);
    }
  }
  const [name, n] = scope === "repo" ? [repo, mine] : ([...repos].sort((a, b) => b[1] - a[1])[0] ?? [null, 0]);
  if (global + n < RULE_CAP) return;
  throw refuse("LIMIT", `${global + n} rules already active ${name ? `in ${name} (global + repo)` : "(global)"}; max ${RULE_CAP}. Turn one off or remove it first`);
}

function checkDuplicate(db, { id = 0, scope, repo, text }) {
  const same = db.prepare("SELECT id, repo, status FROM rule WHERE scope=? AND text=? AND id<>?").all(scope, text, id);
  const keys = scope === "repo" ? projectKeys(repo) : null;
  const dup = same.find((r) => !keys || sameProject(r.repo, keys));
  if (dup) throw refuse("DUPLICATE", `same rule already in R${dup.id} (${dup.status})`);
}

// status "pending" (default: waits for approval) or "active". Returns the rule.
export function addRule(db, { text, why, audience = "lead", scope = "repo", repo, status = "pending" } = {}) {
  check("scope", scope, SCOPES);
  check("status", status, ["pending", "active"]);
  if (scope === "repo" && !repo) throw new RangeError("repo scope needs a repo");
  const row = { scope, repo: scope === "repo" ? projectKeys(repo).name : null, text: ruleText(text), why: normalizeWhy(why), audience: normalizeAudience(audience), status };
  const id = tx(db, () => {
    checkDuplicate(db, row);
    if (status === "active") checkCap(db, row);
    const now = nowIso();
    const res = db
      .prepare("INSERT INTO rule(scope,repo,text,why,audience,status,created,updated) VALUES(?,?,?,?,?,?,?,?)")
      .run(row.scope, row.repo, row.text, row.why, row.audience, row.status, now, now);
    return Number(res.lastInsertRowid);
  });
  return getRule(db, id);
}

// Inside a transaction: the row, unchanged since `rev` was read.
function current(db, id, rev) {
  const r = db.prepare(`SELECT ${COLS} FROM rule WHERE id=?`).get(id);
  if (!r) throw refuse("NOT_FOUND", `rule R${id} not found`);
  if (rev !== ruleRev(r)) throw refuse("CONFLICT", "this rule changed; read it again");
  return r;
}

// Changes any of text, why ("" clears it), audience and status ("active" approves, "off"). The scope
// stays. Returns the rule.
export function updateRule(db, id, rev, { text, why, audience, status } = {}) {
  const nid = validId(id);
  if (status !== undefined) check("status", status, ["active", "off"]);
  const change = {
    ...(text !== undefined ? { text: ruleText(text) } : {}),
    ...(why !== undefined ? { why: normalizeWhy(why) } : {}),
    ...(audience !== undefined ? { audience: normalizeAudience(audience) } : {}),
    ...(status !== undefined ? { status } : {}),
  };
  tx(db, () => {
    const cur = current(db, nid, rev);
    const next = { ...cur, ...change, id: nid };
    if (next.text !== cur.text) checkDuplicate(db, next);
    if (next.status === "active" && cur.status !== "active") checkCap(db, next);
    db.prepare("UPDATE rule SET text=?, why=?, audience=?, status=?, updated=? WHERE id=?").run(next.text, next.why, next.audience, next.status, nowIso(), nid);
  });
  return getRule(db, nid);
}

export function removeRule(db, id, rev) {
  const nid = validId(id);
  tx(db, () => {
    current(db, nid, rev);
    db.prepare("DELETE FROM rule WHERE id=?").run(nid);
  });
}

// ---- injection ----

const noRules = () => ({ lines: [], shown: [], pending: 0 });
const failed = () => ({ lines: [RULES_FAILED], shown: [], pending: 0 });

// What a chat (role null: the lead) or a crew subagent gets from an open DB (read-only is enough):
// { lines, shown, pending }. No writes, never throws, never trimmed. A DB without the table: no rules.
export function rulesFrom(db, cwd, role = null) {
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rule'").get()) return noRules();
    const rows = listRules(db, { repo: repoRoot(cwd) });
    const shown = rows.filter((r) => r.status === "active" && (r.audience === "all" || r.audience === (role ?? "lead")));
    return {
      lines: shown.length ? [RULES_HEADER, ...shown.map((r) => cleanText(`- R${r.id} ${r.text}`))] : [],
      shown,
      pending: rows.filter((r) => r.status === "pending").length,
    };
  } catch {
    return failed();
  }
}

// For the hooks. Opens the DB itself and never creates it: with no DB file there are no rules.
// unopened: openDb failed, so the hook must not wait for it a second time.
export async function loadRules(cwd, role = null) {
  const file = join(logDirFor(cwd).dir, "crew.db");
  try {
    statSync(file);
  } catch (e) {
    return e?.code === "ENOENT" || e?.code === "ENOTDIR" ? noRules() : failed();
  }
  let unopened = false;
  try {
    const { openDb, HOOK_BUSY_MS } = await import("./crew-db.mjs");
    let db;
    try {
      db = await openDb(file, { busyTimeout: HOOK_BUSY_MS });
    } catch (e) {
      unopened = e?.code !== "NO_SQLITE";
      if (!/locked|busy/i.test(String(e?.message))) throw e;
      // Another process holds the write lock, as in a migration. Readers are not blocked, and a DB
      // without the rule table yet has no rules.
      const { DatabaseSync } = await import("node:sqlite");
      db = new DatabaseSync(file, { readOnly: true });
    }
    try {
      return { ...rulesFrom(db, cwd, role), unopened };
    } finally {
      db.close();
    }
  } catch {
    return { ...failed(), unopened };
  }
}

// ---- command line (scripts/crew-rules.mjs) ----

const USAGE = `Usage: node scripts/crew-rules.mjs <command> [options]

Rules: mandatory instructions you set, loaded first for their audience. A rule is an instruction,
not enforcement. Ids: R3, #3 or 3.

Commands:
  add <rule...>         propose a rule (1-${RULE_MAX_TEXT} chars); it waits for your approval
  list                  rules of this repo and global ones (default command)
  show <id>             full rule, reason and state
  edit <id> [rule...]   change the text, --why or --audience
  approve <id...>       make a pending or off rule active
  off <id...>           stop loading, keep the row
  rm <id...>            remove

edit, approve, off and rm need a terminal: without one (agent shells) use the dashboard Project tab.
This guard stops accidents, not a hostile program.

Options:
  --why <reason>        1-${RULE_MAX_WHY} chars; never injected
  --audience <who>      lead (default), all (lead and crew subagents) or a crew role such as crew-ui
  --scope repo|global   add: default repo; cannot be changed later
  --all                 list: every repo, not only this one
  --json                list: print JSON
  --cwd <dir>           act as if run in <dir> (default: current directory)
  -h, --help            this help
  --                    end of flags; the rest is the rule

At most ${RULE_CAP} active rules per project (global + that repo). AGENTS_CREW_MODE=off loads none.
Needs Node 22.13+ (node:sqlite).`;

const COMMANDS = ["add", "list", "show", "edit", "approve", "off", "rm"];
const NO_TERMINAL = ["add", "list", "show"]; // the only commands without a terminal
const VALUE_FLAGS = new Set(["--why", "--audience", "--scope", "--cwd"]);
const BOOL_FLAGS = new Set(["--all", "--json"]);

const ruleLine = (r) => {
  const state = r.audience_state === "ok" ? "" : ` (role ${r.audience_state})`;
  return `R${r.id} [${r.status} ${r.audience}${state} ${r.scope}] ${r.text}`;
};

function parseArgv(argv) {
  const opts = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (BOOL_FLAGS.has(flag) && eq < 0) opts[flag.slice(2)] = true;
    else if (VALUE_FLAGS.has(flag)) {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "") throw new RangeError(`${flag} needs a value`);
      opts[flag.slice(2)] = v;
    } else throw new RangeError(`unknown flag ${a} (see --help)`);
  }
  return { opts, pos };
}

// isTTY: whether the user is at a terminal. Only a caller in this process can set it. Returns the exit code.
export async function runRules(argv, { isTTY = !!process.stdin.isTTY, out = console.log, err = console.error } = {}) {
  let db;
  let cmd;
  let code = 0;
  const fail = (msg) => {
    err(`crew-rules: ${msg}`);
    code = 1;
  };
  try {
    const end = argv.indexOf("--");
    if ((end < 0 ? argv : argv.slice(0, end)).some((a) => a === "--help" || a === "-h")) {
      out(USAGE);
      return 0;
    }
    const { opts, pos } = parseArgv(argv);
    cmd = pos.shift() ?? "list";
    if (!COMMANDS.includes(cmd)) throw new RangeError(`unknown command ${cmd} (see --help)`);
    if (!NO_TERMINAL.includes(cmd) && !isTTY) {
      throw new RangeError(`"${cmd}" needs a terminal (this shell has none, e.g. an agent shell). Use the dashboard Project tab.`);
    }
    const text = (cmd === "edit" ? pos.slice(1) : pos).join(" ");
    const ids = (list) => {
      if (!list.length) throw new RangeError(`${cmd} needs a rule id`);
      return list.map(validId);
    };
    if (cmd === "add" && !text.trim()) throw new RangeError("add needs the rule text");
    if (cmd === "edit" && !text && !opts.why && !opts.audience) throw new RangeError("edit needs an id and a new rule, --why or --audience");
    if (cmd === "edit" && opts.scope) throw new RangeError("edit cannot change the scope");

    if (cmd !== "list" && cmd !== "show") assertLogDir();
    const { openDb } = await import("./crew-db.mjs");
    db = await openDb();
    const repo = repoRoot(opts.cwd ? resolve(opts.cwd) : process.cwd());
    const must = (id) => {
      const r = getRule(db, id);
      if (!r) throw refuse("NOT_FOUND", `rule R${id} not found`);
      return r;
    };
    if (cmd === "add") {
      const r = addRule(db, { text, why: opts.why, audience: opts.audience, scope: opts.scope, repo });
      out(`rule R${r.id} added (${r.scope}, ${r.audience}), waiting for your approval`);
    } else if (cmd === "list") {
      const rows = listRules(db, { repo, all: !!opts.all });
      if (opts.json) out(JSON.stringify(rows, null, 2));
      else if (!rows.length) out("no rules");
      else {
        out(`Rules (${rows.length})${opts.all ? "" : ` for ${repo} + global`}`);
        for (const r of rows) out(`${ruleLine(r)}${opts.all && r.scope === "repo" ? `  ${r.repo}` : ""}`);
      }
    } else if (cmd === "show") {
      const r = must(ids(pos.slice(0, 1))[0]);
      out(`${ruleLine(r)}${r.why ? `\n  why: ${r.why}` : ""}${r.scope === "repo" ? `\n  repo: ${r.repo}` : ""}`);
    } else if (cmd === "edit") {
      const [id] = ids(pos.slice(0, 1));
      const r = updateRule(db, id, must(id).rev, { text: text || undefined, why: opts.why, audience: opts.audience });
      out(`rule R${id} edited\n  ${ruleLine(r)}`);
    } else {
      for (const id of ids(pos)) {
        try {
          const { rev } = must(id);
          if (cmd === "rm") {
            removeRule(db, id, rev);
            out(`rule R${id} removed`);
          } else {
            const r = updateRule(db, id, rev, { status: cmd === "approve" ? "active" : "off" });
            out(cmd === "approve" ? `rule R${id} approved\n  ${ruleLine(r)}` : `rule R${id} off`);
          }
        } catch (e) {
          if (!["NOT_FOUND", "CONFLICT", "LIMIT"].includes(e?.code)) throw e;
          fail(e.message);
        }
      }
    }
  } catch (e) {
    // A read says why and stops; a write failed.
    if (e?.code === "NO_SQLITE" && ["list", "show"].includes(cmd)) out(e.message);
    else {
      const msg = String(e?.message ?? e);
      fail(/database is locked|busy/i.test(msg) ? "crew db busy, retry" : msg);
    }
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore.
    }
  }
  return code;
}
