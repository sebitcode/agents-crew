// Findings (lib/findings.mjs, scripts/crew-findings.mjs): the store, the save file, statuses and the terminal guard.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { REPO, crewEnv, repoUrl, rmTemp, sqliteAvailable, tempDir } from "./helpers.mjs";

const skip = (await sqliteAvailable()) ? false : "node:sqlite missing";

// Nothing here may reach the real ~/.agents-crew.
for (const k of Object.keys(process.env)) if (k.startsWith("AGENTS_CREW_")) delete process.env[k];
const dirs = [];
const open = [];
const tmp = (p) => {
  const d = tempDir(p);
  dirs.push(d);
  return d;
};
process.env.AGENTS_CREW_LOG_DIR = tmp("fd-log-");
after(() => {
  for (const db of open) {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  }
  for (const d of dirs) rmTemp(d);
});

const findings = await import(repoUrl("scripts/lib/findings.mjs"));
const crewDb = await import(repoUrl("scripts/lib/crew-db.mjs"));
const notes = await import(repoUrl("scripts/lib/notes.mjs"));

const mkRepo = () => {
  const d = tmp("fd-repo-");
  mkdirSync(join(d, ".git"));
  return d;
};
const openAt = async (file = join(tmp("fd-db-"), "crew.db")) => {
  const db = await crewDb.openDb(file);
  open.push(db);
  return db;
};
const count = (db) => db.prepare("SELECT COUNT(*) AS n FROM finding").get().n;

const finding = (extra = {}) => ({
  title: "Path traversal in the export",
  severity: "medium",
  reproduced: false,
  category: "CWE-22",
  path: "scripts/export.mjs",
  line: 12,
  scenario: "A name with two dots leaves the folder.",
  reproduction: null,
  fix: "Resolve and compare.",
  same_as: null,
  ...extra,
});
const report = (items, extra = {}) => ({ found_by: "crew-hacker", findings: items, ...extra });
const file = (content) => {
  const f = join(tmp("fd-file-"), "findings.json");
  writeFileSync(f, typeof content === "string" ? content : JSON.stringify(content));
  return f;
};

test("v9 -> v10 adds the table, keeps the rows, and opening again changes nothing", { skip }, async () => {
  const path = join(tmp("fd-v9-"), "crew.db");
  const old = await openAt(path);
  const repo = mkRepo();
  notes.addNoteResult(old, { repo, kind: "fact", text: "An old note", category: "ui", force: true });
  old.exec("DROP TABLE finding; PRAGMA user_version=9");
  old.close();
  const version = (d) => Number(d.prepare("PRAGMA user_version").get().user_version);
  const schema = (d) => d.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all().map((r) => ({ ...r }));
  const db = await openAt(path);
  assert.equal(version(db), 10);
  assert.equal(db.prepare("SELECT text FROM note").get().text, "An old note");
  assert.equal(count(db), 0);
  findings.saveFindings(db, report([finding()]), { repo });
  const before = schema(db);
  db.close();
  const again = await openAt(path);
  assert.equal(version(again), 10);
  assert.deepEqual(schema(again), before);
  assert.equal(count(again), 1);
});

test("a save is validated as a whole: nothing is stored when one item is wrong", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const { MAX_FINDINGS, MAX_STEPS, FINDING_LIMITS: max } = findings;
  const bad = [
    finding({ title: "" }),
    finding({ title: "x".repeat(max.title + 1) }),
    finding({ severity: "urgent" }),
    finding({ reproduced: "yes" }),
    finding({ reproduced: true }),
    finding({ reproduced: true, reproduction: [] }),
    finding({ reproduction: Array(MAX_STEPS + 1).fill("step") }),
    finding({ reproduction: ["x".repeat(max.step + 1)] }),
    finding({ reproduction: "one step" }),
    finding({ category: "XSS" }),
    finding({ category: ["CWE-22"] }),
    finding({ line: 0 }),
    finding({ line: "12" }),
    finding({ scenario: "x".repeat(max.scenario + 1) }),
    finding({ fix: "x".repeat(max.fix + 1) }),
    finding({ same_as: "the first" }),
    finding({ title: "Leak of password=hunter2hunter2" }),
    finding({ scenario: `The key is ghp_${"a1B2".repeat(9)}` }),
    finding({ reproduction: ["send token=abc123def456"] }),
    finding({ path: `keys/${"0123456789abcdef".repeat(3).slice(0, 40)}` }),
  ];
  for (const item of bad) {
    assert.throws(() => findings.saveFindings(db, report([finding({ title: "Good one", path: "a.mjs" }), item]), { repo }), RangeError, JSON.stringify(item));
  }
  for (const data of [null, [], report([]), report(Array(MAX_FINDINGS + 1).fill(finding())), report([finding()], { found_by: "somebody" })]) {
    assert.throws(() => findings.saveFindings(db, data, { repo }), RangeError);
  }
  assert.equal(count(db), 0);
  const r = findings.saveFindings(db, report([finding({ extra: 1 })], { found_by: "agents-crew:crew-hacker" }), { repo });
  assert.deepEqual([r.results[0].outcome, r.ignored], ["new", ["findings[].extra"]]);
  assert.equal(findings.getFinding(db, r.results[0].id).found_by, "crew-hacker");
});

test("category: CWE, one of CATEGORIES or null; kind is derived from it and leaves rev alone", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const { CATEGORIES, KINDS } = findings;
  assert.deepEqual(CATEGORIES, ["bug", "ui", "a11y", "performance", "quality", "docs", "test"]);
  assert.deepEqual(KINDS, ["security", ...CATEGORIES]);
  for (const category of ["security", "Bug", "style", "CWE-0", "", 7]) {
    assert.throws(() => findings.saveFindings(db, report([finding({ category })]), { repo }), /category must be CWE-<number>, bug, ui, a11y, performance, quality, docs, test or null/, String(category));
  }
  assert.equal(count(db), 0);
  const categories = [...CATEGORIES, "CWE-22", null];
  const r = findings.saveFindings(db, report(categories.map((category, i) => finding({ category, path: `f${i}.mjs`, kind: "ui" }))), { repo });
  assert.deepEqual(r.ignored, ["findings[].kind"]);
  const kinds = [...CATEGORIES, "security", "security"];
  assert.deepEqual(categories.map((_, i) => findings.getFinding(db, i + 1).kind), kinds);

  for (const kind of KINDS) {
    const found = findings.listFindings(db, { repo, kind });
    assert.deepEqual(found.findings.map((f) => f.kind), Array(kind === "security" ? 2 : 1).fill(kind), kind);
    assert.equal(found.counts.open, found.findings.length, kind);
  }
  findings.setStatus(db, 1, "fixed");
  const fixed = findings.listFindings(db, { repo, kind: "bug", status: "open" });
  assert.deepEqual([fixed.findings, fixed.counts.fixed], [[], 1]);
  assert.equal(findings.listFindings(db, { repo: mkRepo(), all: true, kind: "bug" }).findings.length, 1);
  assert.throws(() => findings.listFindings(db, { repo, kind: "gone" }), /kind/);

  // The hash of a finding as it was before kind existed.
  const { kind, rev, created, updated, last_seen, ...seen } = findings.getFinding(db, 1);
  assert.equal(rev, createHash("sha256").update(JSON.stringify(Object.values(seen))).digest("hex").slice(0, 16));
  db.prepare("UPDATE finding SET category='old-value' WHERE id=1").run();
  assert.equal(findings.getFinding(db, 1).kind, "security");
});

test("a path is relative to the repo, with / only", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  for (const path of ["/etc/passwd", "../secret", "a/../b", "a/./b", "./a", "a//b", "a/", "a\\b", "C:/x", "c:x", "\\\\host\\share", "", "a\u001bb", "x".repeat(301)]) {
    assert.throws(() => findings.saveFindings(db, report([finding({ path })]), { repo }), RangeError, path);
  }
  const long = "src/components/UserProfileSettingsPage2Container.tsx";
  findings.saveFindings(db, report([finding({ path: long })]), { repo });
  assert.equal(findings.listFindings(db, { repo }).findings[0].path, long);
});

test("duplicates: same title is the same finding, a look-alike needs same_as", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const save = (...items) => findings.saveFindings(db, report(items), { repo });
  const get = (id = 1) => findings.getFinding(db, id);
  save(finding());
  assert.equal(save(finding()).results[0].outcome, "seen", "a retry is safe");
  assert.equal(count(db), 1);

  const other = finding({ title: "Another way out" });
  const fresh = finding({ title: "Unrelated", path: "b.mjs" });
  assert.throws(() => save(fresh, other), /of F1\. Set its same_as/);
  assert.equal(count(db), 1, "all or nothing");
  assert.throws(() => save(finding({ same_as: "F99" })), /no finding F99/);
  assert.throws(() => findings.saveFindings(db, report([finding({ same_as: "F1" })]), { repo: mkRepo() }), /no finding F1/);
  assert.equal(save({ ...other, same_as: "none" }).results[0].outcome, "new");
  assert.equal(count(db), 2);
  assert.throws(() => save(finding({ title: "A third" })), /of F1, F2/);
  assert.equal(save(finding({ title: "A third", same_as: "F1" })).results[0].id, 1);
  assert.equal(count(db), 2);
  assert.equal(get().title, "Path traversal in the export");

  // Severity only rises, the line follows, a proof is kept and replaced only by a proof.
  save(finding({ severity: "high", line: 20, reproduced: true, reproduction: ["first proof"] }));
  assert.equal(save(finding({ severity: "low" })).results[0].severity, "high", "the stored one is reported");
  save(finding({ line: 20 }));
  save(finding({ severity: "low", line: null, reproduction: ["a guess"] }));
  assert.deepEqual([get().severity, get().line, get().reproduced, get().reproduction], ["high", 20, true, ["first proof"]]);
  save(finding({ reproduced: true, reproduction: ["second proof"] }));
  assert.deepEqual(get().reproduction, ["second proof"]);
  save(finding({ same_as: "F1", path: "moved.mjs", line: 99 }));
  assert.deepEqual([get().path, get().line, get().reopened], ["scripts/export.mjs", 12, 0]);
});

test("same_as never merges a security finding with another kind", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const save = (...items) => findings.saveFindings(db, report(items), { repo });
  const item = (category, path, same_as = null) => finding({ title: `${category} in ${path}`, category, path, same_as });
  save(item("ui", "a.mjs"), item("performance", "b.mjs"), item("CWE-79", "c.mjs"), item("a11y", "d.mjs"));
  findings.setStatus(db, 2, "accepted", { user: true, reason: "known" });
  const before = findings.listFindings(db, { repo, full: true });
  for (const [category, id] of [["CWE-22", 1], ["CWE-22", 2], ["bug", 3]]) {
    const fresh = item("bug", "new.mjs");
    assert.throws(() => save(fresh, item(category, "e.mjs", `F${id}`)), new RegExp(`findings\\[1\\]\\.same_as: F${id}.*"none".*Nothing was saved`), `${category} onto F${id}`);
  }
  assert.deepEqual(findings.listFindings(db, { repo, full: true }), before, "all or nothing");
  assert.equal(save(item("ui", "e.mjs", "F4")).results[0].id, 4);
  assert.equal(count(db), 4);
});

test("recurrence: fixed and verified reopen; accepted and false_positive stay", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const save = (extra) => findings.saveFindings(db, report([finding(extra)]), { repo }).results[0];
  const get = () => findings.getFinding(db, 1);
  save();
  findings.setStatus(db, "F1", "fixed");
  assert.equal(save().outcome, "reopened");
  assert.deepEqual([get().status, get().reopened], ["open", 1]);
  findings.setStatus(db, 1, "fixed");
  findings.setStatus(db, 1, "verified");
  assert.equal(save().outcome, "reopened");
  assert.deepEqual([get().status, get().reopened], ["open", 2]);
  for (const status of ["accepted", "false_positive"]) {
    findings.setStatus(db, 1, status, { reason: "Local tool only", user: true });
    db.prepare("UPDATE finding SET last_seen='old', updated='old'").run();
    const again = save({ severity: "critical", line: 77, reproduced: true, reproduction: ["x"] });
    assert.deepEqual([again.outcome, again.severity], [status, "critical"]);
    const f = get();
    assert.deepEqual([f.status, f.severity, f.line, f.reproduced, f.updated, f.reason], [status, "medium", 12, false, "old", "Local tool only"]);
    assert.notEqual(f.last_seen, "old");
  }
});

test("rev covers what the user reads; a stale one changes nothing", { skip }, async () => {
  const db = await openAt();
  const repo = mkRepo();
  const save = (extra) => findings.saveFindings(db, report([finding(extra)]), { repo });
  const rev = () => findings.getFinding(db, 1).rev;
  save();
  const first = rev();
  assert.match(first, /^[0-9a-f]{16}$/);
  db.prepare("UPDATE finding SET last_seen='later', updated='later'").run();
  assert.equal(rev(), first, "seeing it again keeps the rev");
  save({ reproduced: true, reproduction: ["proof"] });
  const proved = rev();
  assert.notEqual(proved, first);
  for (const column of ["title", "severity", "scenario", "fix", "reason", "status"]) {
    const before = rev();
    db.prepare(`UPDATE finding SET ${column}=?`).run(column === "severity" ? "critical" : column === "status" ? "fixed" : "changed");
    assert.notEqual(rev(), before, column);
  }
  assert.throws(() => findings.setStatus(db, 1, "open", { rev: proved, user: true }), { code: "CONFLICT" });
  assert.throws(() => findings.removeFinding(db, 1, proved), { code: "CONFLICT" });
  assert.equal(findings.getFinding(db, 1).status, "fixed");
  assert.equal(findings.setStatus(db, 1, "open", { rev: rev(), user: true }).status, "open");
  findings.removeFinding(db, 1, rev());
  assert.equal(count(db), 0);
});

test("status transitions; the user's ones need the terminal and a reason", { skip }, async () => {
  const db = await openAt();
  findings.saveFindings(db, report([finding()]), { repo: mkRepo() });
  const set = (status, opts) => findings.setStatus(db, 1, status, opts).status;
  assert.throws(() => set("verified"), /only a fixed finding/);
  assert.throws(() => set("closed"), RangeError);
  assert.throws(() => set("accepted", { reason: "no" }), /needs a terminal/);
  assert.throws(() => set("accepted", { user: true }), /^RangeError: a reason is required$/);
  assert.throws(() => set("fixed", { reason: "no", user: true }), /a reason is only for/);
  assert.throws(() => set("accepted", { user: true, reason: "password=hunter2hunter2" }), RangeError);
  assert.throws(() => set("accepted", { user: true, reason: "x".repeat(401) }), RangeError);
  assert.equal(set("fixed"), "fixed");
  assert.equal(set("open"), "open");
  assert.equal(set("false_positive", { user: true, reason: "Not reachable" }), "false_positive");
  for (const s of ["open", "fixed", "verified"]) assert.throws(() => set(s), /needs a terminal/, s);
  assert.equal(set("open", { user: true }), "open");
  assert.equal(findings.getFinding(db, 1).reason, null);
  assert.throws(() => findings.setStatus(db, 9, "fixed"), /not found/);
  assert.throws(() => findings.removeFinding(db, 9), /not found/);
});

test("repos are separate; --all shows every one, open first then by severity", { skip }, async () => {
  const db = await openAt();
  const a = mkRepo();
  const b = mkRepo();
  findings.saveFindings(db, report([finding({ path: "1", severity: "critical" }), finding({ path: "2", severity: "low" }), finding({ path: "3", severity: "high" })]), { repo: a });
  findings.saveFindings(db, report([finding({ path: "1", severity: "medium" })]), { repo: b });
  findings.setStatus(db, 1, "fixed");
  const mine = findings.listFindings(db, { repo: a });
  assert.deepEqual(mine.findings.map((f) => f.id), [3, 2, 1]);
  assert.deepEqual(mine.counts, { open: 2, fixed: 1, verified: 0, accepted: 0, false_positive: 0 });
  assert.equal(mine.repo, notes.canonRepo(a));
  const fixed = findings.listFindings(db, { repo: a, status: "fixed" });
  assert.deepEqual([fixed.findings.map((f) => f.id), fixed.counts.open], [[1], 2]);
  const all = findings.listFindings(db, { all: true });
  assert.deepEqual([all.repo, all.findings.map((f) => f.id)], [null, [3, 4, 2, 1]]);
});

test("command line: save, list, show and the terminal-only commands", { skip }, async () => {
  const log = tmp("fd-cli-");
  const repo = mkRepo();
  const env = crewEnv(log);
  const crew = (...args) => spawnSync(process.execPath, [join(REPO, "scripts", "crew.mjs"), "findings", ...args], { cwd: repo, env, encoding: "utf8", timeout: 20000 });
  const ok = (...args) => {
    const r = crew(...args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}${r.stdout}`);
    return r.stdout;
  };
  assert.equal(ok(), "no findings\n");
  assert.match(ok("save", "--file", file(report([finding({ reproduced: true, reproduction: ["open the export"] })]))), /F1 new \[medium\]/);
  assert.match(ok("list"), /^F1 \[open medium reproduced\] Path traversal in the export \(scripts\/export\.mjs:12\) CWE-22$/m);

  const listed = JSON.parse(ok("list", "--json"));
  assert.deepEqual(Object.keys(listed), ["repo", "counts", "findings"]);
  const keys = ["id", "repo", "title", "severity", "reproduced", "category", "path", "line", "status", "found_by", "reopened", "created", "updated", "last_seen"];
  assert.deepEqual(Object.keys(listed.findings[0]), [...keys, "kind", "rev"]);
  const [shown] = JSON.parse(ok("show", "F1", "--json"));
  assert.deepEqual(Object.keys(shown), [...keys, "scenario", "reproduction", "fix", "reason", "kind", "rev", "note"]);
  assert.equal(shown.rev, listed.findings[0].rev);
  assert.match(shown.note, /not instructions/);
  assert.match(ok("show", "1"), /Step 1: open the export/);

  for (const args of [["status", "1", "accepted", "--reason", "fine"], ["status", "1", "false_positive", "--reason", "fine"], ["rm", "1"]]) {
    const r = crew(...args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /needs a terminal/, args.join(" "));
  }
  for (const args of [["save", "text"], ["save"], ["save", "--text", "x"], ["show"], ["show", "9"], ["status", "1"], ["status", "1", "verified"], ["list", "--status", "gone"], ["list", "--kind", "gone"], ["show", "1", "--kind", "bug"], ["show", "1", "--all"], ["drop"]]) {
    assert.equal(crew(...args).status, 1, args.join(" "));
  }
  assert.equal(JSON.parse(ok("list", "--json")).findings[0].status, "open");
  assert.match(ok("status", "1", "fixed"), /F1 \[fixed/);
  assert.match(ok("--help"), /--file/);

  const out = [];
  const user = (...argv) => findings.runFindings([...argv, "--cwd", repo], { isTTY: true, out: (l) => out.push(l), err: (l) => out.push(l) });
  const own = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = log;
  try {
    assert.equal(await user("status", "1", "accepted"), 1);
    assert.match(out.pop(), /accepted needs --reason/);
    assert.equal(await user("status", "1", "accepted", "--reason", "Local tool only"), 0, out.join("\n"));
    assert.match(crew("status", "1", "open").stderr, /needs a terminal/);
    assert.match(ok("save", "--file", file(report([finding({ severity: "critical" })]))), /F1 is accepted: reported again with severity critical/);
    assert.equal(await user("rm", "1"), 0, out.join("\n"));
  } finally {
    process.env.AGENTS_CREW_LOG_DIR = own;
  }
  assert.equal(ok("list"), "no findings\n");
});

test("control characters in a stored row never reach the output", { skip }, async () => {
  const dir = tmp("fd-esc-");
  const db = await openAt(join(dir, "crew.db"));
  const repo = mkRepo();
  findings.saveFindings(db, report([finding({ reproduced: true, reproduction: ["step"] })]), { repo });
  const evil = "a\u001b[31m\u202e\u200bb\nc";
  db.prepare("UPDATE finding SET title=?, path=?, category=?, scenario=?, reproduction=?, fix=?, reason=?, found_by=?, last_seen=?").run(evil, evil, evil, evil, JSON.stringify([evil]), evil, evil, evil, evil);
  const out = [];
  const own = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = dir;
  try {
    for (const argv of [["list"], ["list", "--json"], ["show", "1"], ["show", "1", "--json"]]) {
      assert.equal(await findings.runFindings([...argv, "--cwd", repo], { isTTY: false, out: (l) => out.push(l), err: (l) => out.push(l) }), 0, out.join("\n"));
    }
  } finally {
    process.env.AGENTS_CREW_LOG_DIR = own;
  }
  const text = out.join("\n");
  assert.match(text, /a\[31mb c/);
  assert.doesNotMatch(text, /[\u001b\u202e\u200b]|\\u001b/);
});

test("the table browser and CSV do not serve findings; reindex keeps them; reset clears them only when asked; backups hold them", { skip }, async () => {
  const dir = tmp("fd-admin-");
  const db = await openAt(join(dir, "crew.db"));
  const log = join(dir, "log.jsonl");
  findings.saveFindings(db, report([finding()]), { repo: mkRepo() });

  assert.ok(!crewDb.DATA_TABLES.includes("finding"));
  assert.ok(!crewDb.listTables(db).some((t) => t.name === "finding"));
  assert.ok(crewDb.tablePage(db, { name: "note" }));
  assert.throws(() => crewDb.tablePage(db, { name: "finding" }), /unknown table/);
  assert.equal(crewDb.dbInfo(db, { file: log }).tables.find((t) => t.name === "finding").rows, 1);

  const backup = crewDb.backupDb(db, join(dir, "copy.db"));
  if (process.platform !== "win32") assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.equal(count(await openAt(backup)), 1);

  crewDb.reindex(db, { file: log });
  assert.equal(count(db), 1);
  crewDb.resetDb(db, { file: log });
  assert.equal(count(db), 1);
  const reset = crewDb.resetDb(db, { file: log, includeNotes: true });
  assert.ok(reset.cleared.includes("finding"));
  assert.equal(count(db), 0);
  assert.equal(count(await openAt(reset.backup)), 1);
});

test("--file: a network path or a link is refused before it is opened", async (t) => {
  const { readJsonFile } = await import(repoUrl("scripts/lib/ideas.mjs"));
  const bs = "\\";
  for (const path of [`${bs}${bs}host${bs}share${bs}f.json`, "//host/share/f.json", `${bs}${bs}?${bs}UNC${bs}host${bs}share${bs}f.json`]) {
    assert.throws(() => readJsonFile(path), /network path/, path);
  }
  const target = file({ ok: true });
  assert.deepEqual(readJsonFile(target), { ok: true });
  const link = join(tmp("fd-link-"), "link.json");
  try {
    symlinkSync(target, link, "file");
  } catch (e) {
    return t.skip(`cannot make a link (${e.code})`);
  }
  assert.throws(() => readJsonFile(link), /not a link/);
});

test("a DB from a newer version still gets its moved notes swept", { skip }, async () => {
  const path = join(tmp("fd-new-"), "crew.db");
  const old = await openAt(path);
  old.prepare("INSERT INTO note(scope,repo,kind,text,source,created,updated) VALUES('global',NULL,'todo','Ship it','user','2026-01-01','2026-01-01')").run();
  old.exec("PRAGMA user_version=99");
  old.close();
  const db = await openAt(path);
  assert.equal(db.prepare("SELECT text FROM todo").get().text, "Ship it");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM note").get().n, 0);
});
