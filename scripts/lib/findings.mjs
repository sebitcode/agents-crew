// Findings: defects an auditing crew role (or the user) proved or suspects, security or other (table finding,
// schema v10). Never injected into any context, never executed: the text is untrusted data. accepted,
// false_positive, leaving either and rm are the user's, from a terminal. Text enters only through a JSON
// file, never arguments or stdin (but the user's --reason). No dependencies (node:sqlite, through crew-db.mjs).
// Callers pass an open DB from openDb(); every write runs in BEGIN IMMEDIATE with bound parameters.
// The dashboard writes too, as the user: its token stands for the terminal.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { assertLogDir } from "../hooks/lib.mjs";
import { parseArgs } from "../cli/common.mjs";
import { check, cleanText, looksSecret, normalizeText, nowIso, parseId, repoRoot, tx } from "./notes.mjs";
import { projectKeys, sameProject } from "./rules.mjs";
import { BRIEF_HEADER, MAX_FILE_BYTES, field, list, noteUnknown, opinionAgent, optional, readJsonFile } from "./ideas.mjs";

export const SEVERITIES = ["critical", "high", "medium", "low"]; // highest first
export const STATUSES = ["open", "fixed", "verified", "accepted", "false_positive"];
export const CATEGORIES = ["bug", "ui", "a11y", "performance", "quality", "docs", "test"]; // besides CWE-<n>
export const KINDS = ["security", ...CATEGORIES];
const USER_STATUSES = ["accepted", "false_positive"];
export const FINDING_LIMITS = { title: 120, path: 300, scenario: 600, step: 300, fix: 400, reason: 400 };
export const MAX_STEPS = 10;
export const MAX_FINDINGS = 30; // per file

// code: NOT_FOUND or CONFLICT (stale rev). Without a code: bad input. No message repeats what a file holds.
const refuse = (code, message) => Object.assign(new RangeError(message), { code });
const missing = (id) => refuse("NOT_FOUND", `finding F${id} not found`);
const needsTerminal = (what) => new RangeError(`${what} needs a terminal (this shell has none, e.g. an agent shell). Run it in your own terminal.`);

// Derived, never stored: anything that is not one of CATEGORIES (CWE-<n>, null, legacy) is security.
const kindOf = (category) => (CATEGORIES.includes(category) ? category : "security");

const validId = (id) => {
  const n = parseId(id, "F");
  if (!n) throw new RangeError("invalid finding id");
  return n;
};

// ---- input ----

// Repo-relative with "/". Secrets are looked for per name: a long camel-case path is no secret.
function filePath(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new RangeError(`${label} must be a non-empty string`);
  const path = value.trim();
  if (path.length > FINDING_LIMITS.path) throw new RangeError(`${label} is ${path.length} chars; max ${FINDING_LIMITS.path}`);
  if (cleanText(path) !== path) throw new RangeError(`${label} has control, invisible or repeated space characters`);
  if (path.includes("\\") || /^(\/|[A-Za-z]:)/.test(path)) throw new RangeError(`${label} must be relative to the repo, with "/"`);
  const names = path.split("/");
  if (names.some((n) => n === "" || n === "." || n === "..")) throw new RangeError(`${label} must not have empty, "." or ".." parts`);
  if (names.some(looksSecret)) throw new RangeError(`${label} looks like a secret; not stored`);
  return path;
}

function parseItem(item, i, ignored) {
  const at = `findings[${i}]`;
  noteUnknown(item, ["title", "severity", "reproduced", "category", "path", "line", "scenario", "reproduction", "fix", "same_as"], "findings[].", ignored);
  const { reproduced = false, category = null, line = null, reproduction = null, same_as = null } = item;
  if (typeof reproduced !== "boolean") throw new RangeError(`${at}.reproduced must be true or false`);
  if (category !== null && !CATEGORIES.includes(category) && !(typeof category === "string" && /^CWE-[1-9]\d{0,4}$/.test(category))) {
    throw new RangeError(`${at}.category must be CWE-<number>, ${CATEGORIES.join(", ")} or null`);
  }
  if (line !== null && !(Number.isSafeInteger(line) && line > 0)) throw new RangeError(`${at}.line must be a positive integer or null`);
  if (reproduction !== null && !Array.isArray(reproduction)) throw new RangeError(`${at}.reproduction must be a list of steps`);
  const steps = reproduction ?? [];
  if (steps.length > MAX_STEPS) throw new RangeError(`${at}.reproduction has ${steps.length} steps; max ${MAX_STEPS}`);
  if (reproduced && !steps.length) throw new RangeError(`${at}.reproduction is required when reproduced is true`);
  const sameAs = same_as === null || same_as === "none" ? same_as : parseId(same_as, "F");
  if (same_as !== null && !sameAs) throw new RangeError(`${at}.same_as must be a finding id such as F1, "none" or null`);
  return {
    title: field(item.title, `${at}.title`, FINDING_LIMITS.title),
    severity: check(`${at}.severity`, item.severity, SEVERITIES),
    reproduced,
    category,
    path: filePath(item.path, `${at}.path`),
    line,
    scenario: field(item.scenario, `${at}.scenario`, FINDING_LIMITS.scenario),
    reproduction: steps.length ? JSON.stringify(steps.map((s, n) => field(s, `${at}.reproduction[${n}]`, FINDING_LIMITS.step))) : null,
    fix: optional(item.fix, `${at}.fix`, FINDING_LIMITS.fix),
    sameAs,
  };
}

// ---- reads ----

// Every string is cleaned on the way out: a row can be written straight into the DB.
const shown = (v) => (v === null ? null : cleanText(v));

const rowOut = (r) => ({
  id: Number(r.id),
  repo: cleanText(r.repo),
  title: cleanText(r.title),
  severity: cleanText(r.severity),
  reproduced: !!r.reproduced,
  category: shown(r.category),
  path: cleanText(r.path),
  line: r.line === null ? null : Number(r.line),
  status: cleanText(r.status),
  found_by: cleanText(r.found_by),
  reopened: Number(r.reopened),
  created: shown(r.created),
  updated: shown(r.updated),
  last_seen: shown(r.last_seen),
});

function steps(json) {
  try {
    const list = JSON.parse(json ?? "[]");
    return Array.isArray(list) ? list.map(cleanText) : [];
  } catch {
    return [];
  }
}

// Names what the user read: a change from the dashboard needs the rev of the finding as it is now.
// The timestamps are left out, so that seeing it again does not make the page stale.
function fullOut(r) {
  const f = { ...rowOut(r), scenario: cleanText(r.scenario), reproduction: steps(r.reproduction), fix: shown(r.fix), reason: shown(r.reason) };
  const { created, updated, last_seen, ...seen } = f;
  // kind is added after the hash: it is derived from category, and a rev read before it existed stays valid.
  return { ...f, kind: kindOf(f.category), rev: createHash("sha256").update(JSON.stringify(Object.values(seen))).digest("hex").slice(0, 16) };
}

export function getFinding(db, id) {
  const r = db.prepare("SELECT * FROM finding WHERE id=?").get(validId(id));
  return r ? fullOut(r) : null;
}

// { repo, counts, findings } of a project (all: every repo), open first, then by severity.
// counts ignores the status filter, but follows the kind filter. full: with the long texts, as getFinding gives them.
export function listFindings(db, { repo, all = false, status, kind, full = false } = {}) {
  if (status !== undefined) check("status", status, STATUSES);
  if (kind !== undefined) check("kind", kind, KINDS);
  const keys = all ? null : projectKeys(repo);
  const found = db
    .prepare("SELECT * FROM finding ORDER BY id")
    .all()
    .filter((r) => all || sameProject(r.repo, keys))
    .map(fullOut)
    .filter((f) => kind === undefined || f.kind === kind)
    .map((f) => {
      if (full) return f;
      const { scenario, reproduction, fix, reason, ...line } = f;
      return line;
    });
  const counts = Object.fromEntries(STATUSES.map((s) => [s, found.filter((f) => f.status === s).length]));
  const rank = (f) => (f.status === "open" ? 0 : SEVERITIES.length) + SEVERITIES.indexOf(f.severity);
  return {
    repo: keys && keys.name,
    counts,
    findings: found.filter((f) => status === undefined || f.status === status).sort((a, b) => rank(a) - rank(b) || a.id - b.id),
  };
}

// ---- writes ----

// A recurrence of a stored finding. Returns the outcome ("seen", "reopened", "accepted" or "false_positive")
// and the severity to report: the stored one, but the incoming one when the user closed the finding.
function recur(db, row, item, now) {
  if (USER_STATUSES.includes(row.status)) {
    db.prepare("UPDATE finding SET last_seen=? WHERE id=?").run(now, row.id);
    return { outcome: row.status, severity: item.severity };
  }
  const reopen = row.status !== "open";
  const severity = SEVERITIES.indexOf(item.severity) < SEVERITIES.indexOf(row.severity) ? item.severity : row.severity;
  // An unproven report never erases a proof.
  const proof = item.reproduced ? item.reproduction : row.reproduced ? row.reproduction : (item.reproduction ?? row.reproduction);
  // A line of another file (same_as) says nothing about the stored path.
  const line = item.path === row.path ? (item.line ?? row.line) : row.line;
  db.prepare(
    "UPDATE finding SET severity=?, reproduced=?, reproduction=?, line=?, status='open', reopened=reopened+?, updated=?, last_seen=? WHERE id=?",
  ).run(severity, item.reproduced || row.reproduced ? 1 : 0, proof, line, reopen ? 1 : 0, now, now, row.id);
  return { outcome: reopen ? "reopened" : "seen", severity: cleanText(severity) };
}

// data: { found_by, findings: [...] }. All or nothing.
export function saveFindings(db, data, { repo } = {}) {
  if (!repo) throw new RangeError("findings need a repo");
  const items = list(data, "findings", MAX_FINDINGS);
  const ignored = new Set();
  noteUnknown(data, ["found_by", "findings"], "", ignored);
  const foundBy = opinionAgent(data.found_by, "found_by");
  const parsed = items.map((item, i) => parseItem(item, i, ignored));
  const keys = projectKeys(repo);
  const ours = (r) => sameProject(r.repo, keys);
  const results = tx(db, () => {
    const now = nowIso();
    // Look-alikes are searched among the findings stored before this file; two items of one file are two findings.
    const last = Number(db.prepare("SELECT COALESCE(MAX(id),0) AS n FROM finding").get().n);
    return parsed.map((item, i) => {
      let row;
      if (typeof item.sameAs === "number") {
        row = db.prepare("SELECT * FROM finding WHERE id=?").get(item.sameAs);
        if (!row || !ours(row)) throw refuse("NOT_FOUND", `findings[${i}].same_as: no finding F${item.sameAs} in this repo`);
        // A merge keeps the stored text and category, so across this line the report would be lost.
        if ((kindOf(item.category) === "security") !== (kindOf(row.category) === "security")) {
          throw new RangeError(`findings[${i}].same_as: F${item.sameAs} is a ${kindOf(row.category)} finding, this one is ${kindOf(item.category)}. Set its same_as to "none". Nothing was saved.`);
        }
      } else {
        const near = db.prepare("SELECT * FROM finding WHERE path=? AND category IS ? ORDER BY id").all(item.path, item.category).filter(ours);
        row = near.find((r) => r.title === item.title);
        const others = near.filter((r) => Number(r.id) <= last);
        if (!row && item.sameAs === null && others.length) {
          const ids = others.map((r) => `F${r.id}`).join(", ");
          throw new RangeError(`findings[${i}] has the path and category of ${ids}. Set its same_as to one of them, or to "none". Nothing was saved.`);
        }
      }
      if (row) return { id: Number(row.id), ...recur(db, row, item, now), title: cleanText(row.title) };
      const res = db
        .prepare(
          "INSERT INTO finding(repo,title,severity,reproduced,category,path,line,scenario,reproduction,fix,found_by,created,updated,last_seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(keys.name, item.title, item.severity, item.reproduced ? 1 : 0, item.category, item.path, item.line, item.scenario, item.reproduction, item.fix, foundBy, now, now, now);
      return { id: Number(res.lastInsertRowid), outcome: "new", severity: item.severity, title: item.title };
    });
  });
  return { repo: keys.name, results, ignored: [...ignored] };
}

// Inside a transaction: the row, unchanged since `rev` was read (no rev: the command line).
function stored(db, id, rev) {
  const row = db.prepare("SELECT * FROM finding WHERE id=?").get(id);
  if (!row) throw missing(id);
  if (rev !== undefined && rev !== fullOut(row).rev) throw refuse("CONFLICT", "this finding changed; read it again");
  return row;
}

// user: the call comes from the user's terminal or from the dashboard with its token.
export function setStatus(db, id, status, { reason, user = false, rev } = {}) {
  const nid = validId(id);
  check("status", status, STATUSES);
  const accepting = USER_STATUSES.includes(status);
  // Worded for the dashboard too; the command line names its flag itself.
  if (accepting && reason === undefined) throw new RangeError("a reason is required");
  if (!accepting && reason !== undefined) throw new RangeError(`a reason is only for ${USER_STATUSES.join(" and ")}`);
  const why = accepting ? normalizeText(reason, { label: "reason", max: FINDING_LIMITS.reason }) : null;
  return tx(db, () => {
    const row = stored(db, nid, rev);
    if (!user && (accepting || USER_STATUSES.includes(row.status))) throw needsTerminal(`changing F${nid} from or to ${USER_STATUSES.join(" or ")}`);
    if (status === "verified" && row.status !== "fixed") throw new RangeError("only a fixed finding can be verified");
    db.prepare("UPDATE finding SET status=?, reason=?, updated=? WHERE id=?").run(status, why, nowIso(), nid);
    return getFinding(db, nid);
  });
}

export function removeFinding(db, id, rev) {
  const nid = validId(id);
  tx(db, () => {
    stored(db, nid, rev);
    db.prepare("DELETE FROM finding WHERE id=?").run(nid);
  });
}

// ---- command line (scripts/crew-findings.mjs) ----

const USAGE = `Usage: crew findings <command>

  [list] [--status S] [--kind K] [--all] [--json]
  show <id...> [--json]
  save --file F            F: {"found_by":"crew-hacker","findings":[{"title":"","severity":"high","reproduced":true,
                               "category":"CWE-22","path":"","line":12,"scenario":"","reproduction":[""],"fix":"","same_as":null}]}
  status <id> <status> [--reason "..."]
  rm <id...>               needs your own terminal

Status: ${STATUSES.join(", ")}. accepted and false_positive need --reason; they, leaving them, and rm need your own terminal.
Severity: ${SEVERITIES.join(", ")}.
Category: CWE-<number>, ${CATEGORIES.join(", ")} or null.
Kind (list --kind): ${KINDS.join(", ")}. It is the category, or security for CWE-<number> and null.
Text is read only from --file (UTF-8 JSON, at most ${MAX_FILE_BYTES / 1024} KB, ${MAX_FINDINGS} findings). Findings are never loaded into any context.
Needs Node 22.13+ (node:sqlite).`;

const COMMANDS = ["list", "show", "save", "status", "rm"];
const FLAGS_OF = { list: ["status", "kind", "all", "json"], show: ["json"], save: ["file"], status: ["reason"] };

const where = (f) => (f.line === null ? f.path : `${f.path}:${f.line}`);
const findingLine = (f) =>
  `F${f.id} [${f.status} ${f.severity}${f.reproduced ? " reproduced" : ""}] ${f.title} (${where(f)})${f.category ? ` ${f.category}` : ""}`;

const findingText = (f) =>
  [
    findingLine(f),
    `  Scenario: ${f.scenario}`,
    ...f.reproduction.map((s, i) => `  Step ${i + 1}: ${s}`),
    ...(f.fix ? [`  Fix: ${f.fix}`] : []),
    ...(f.reason ? [`  Reason: ${f.reason}`] : []),
    `  Found by: ${f.found_by}. Reopened: ${f.reopened}. Last seen: ${f.last_seen}`,
    `  Project: ${f.repo}`,
  ].join("\n");

const resultLine = (r) => {
  if (USER_STATUSES.includes(r.outcome)) return `F${r.id} is ${r.outcome}: reported again with severity ${r.severity}; status unchanged`;
  const what = { new: "new", seen: "seen again", reopened: "seen again, reopened" }[r.outcome];
  return `F${r.id} ${what} [${r.severity}] ${r.title}`;
};

// isTTY: whether the user is at a terminal. Only a caller in this process can set it. Returns the exit code.
export async function runFindings(argv, { isTTY = !!process.stdin.isTTY, out = console.log, err = console.error } = {}) {
  let db;
  let cmd;
  let code = 0;
  const fail = (msg) => {
    err(`crew-findings: ${msg}`);
    code = 1;
  };
  try {
    const { flags, pos } = parseArgs(argv, { bool: ["all", "json"], str: ["status", "kind", "file", "reason", "cwd"] });
    if (flags.help) {
      out(USAGE);
      return 0;
    }
    cmd = pos.shift() ?? "list";
    if (!COMMANDS.includes(cmd)) throw new RangeError(`unknown command ${cmd} (see --help)`);
    const extra = Object.keys(flags).find((k) => k !== "cwd" && !(FLAGS_OF[cmd] ?? []).includes(k));
    if (extra) throw new RangeError(`--${extra} is not valid for ${cmd}`);
    if (cmd === "rm" && !isTTY) throw needsTerminal(`"rm"`);
    if (cmd === "status" && USER_STATUSES.includes(pos[1])) {
      if (!isTTY) throw needsTerminal(pos[1]);
      if (flags.reason === undefined) throw new RangeError(`${pos[1]} needs --reason "..."`);
    }
    if ((cmd === "list" || cmd === "save") && pos.length) {
      throw new RangeError(`${cmd} takes no arguments${cmd === "save" ? "; text is read only from --file" : ""}`);
    }
    if (cmd === "save" && !flags.file) throw new RangeError("save needs --file <path>");
    if ((cmd === "show" || cmd === "rm") && !pos.length) throw new RangeError(`${cmd} needs a finding id`);
    if (cmd === "status" && pos.length !== 2) throw new RangeError("status needs an id and a status");
    const ids = cmd === "show" || cmd === "rm" ? pos.map(validId) : cmd === "status" ? [validId(pos[0])] : [];
    const data = cmd === "save" ? readJsonFile(flags.file) : undefined;

    if (cmd === "save" || cmd === "status" || cmd === "rm") assertLogDir();
    const { openDb } = await import("./crew-db.mjs");
    db = await openDb();
    const repo = repoRoot(flags.cwd ? resolve(flags.cwd) : process.cwd());
    if (cmd === "list") {
      const found = listFindings(db, { repo, all: !!flags.all, status: flags.status, kind: flags.kind });
      if (flags.json) out(JSON.stringify(found, null, 2));
      else if (!found.findings.length) out("no findings");
      else for (const f of found.findings) out(flags.all ? `${findingLine(f)} - ${f.repo}` : findingLine(f));
    } else if (cmd === "show") {
      const found = ids.map((id) => {
        const f = getFinding(db, id);
        if (!f) throw missing(id);
        return f;
      });
      if (flags.json) out(JSON.stringify(found.map((f) => ({ ...f, note: BRIEF_HEADER })), null, 2));
      else {
        out(BRIEF_HEADER);
        for (const f of found) out(findingText(f));
      }
    } else if (cmd === "save") {
      const r = saveFindings(db, data, { repo });
      out(`saved ${r.results.length} findings (${cleanText(r.repo)})`);
      for (const x of r.results) out(resultLine(x));
      if (r.ignored.length) out(`ignored unknown keys: ${r.ignored.join(", ")}`);
    } else if (cmd === "status") {
      out(findingLine(setStatus(db, ids[0], pos[1], { reason: flags.reason, user: isTTY })));
    } else {
      for (const id of ids) {
        try {
          removeFinding(db, id);
          out(`finding F${id} removed`);
        } catch (e) {
          if (e?.code !== "NOT_FOUND") throw e;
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
