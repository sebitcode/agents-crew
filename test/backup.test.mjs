// Session transcript backups: library, hooks and CLI. Temp dirs and AGENTS_CREW_LOG_DIR only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { brotliDecompressSync } from "node:zlib";
import { REPO, crewEnv, repoUrl, rmTemp, runHook, tempDir } from "./helpers.mjs";

const bk = await import(repoUrl("scripts/lib/backup.mjs"));
const lib = await import(repoUrl("scripts/hooks/lib.mjs"));

const root = tempDir("crew-backup-");
after(() => rmTemp(root));

let logDir;
let projDir;
let saved;
let seq = 0;
beforeEach(() => {
  seq++;
  logDir = join(root, `log${seq}`);
  projDir = join(root, `proj${seq}`);
  mkdirSync(projDir, { recursive: true });
  saved = { dir: process.env.AGENTS_CREW_LOG_DIR, off: process.env.AGENTS_CREW_BACKUP };
  process.env.AGENTS_CREW_LOG_DIR = logDir;
  delete process.env.AGENTS_CREW_BACKUP;
});
afterEach(() => {
  for (const [k, v] of [["AGENTS_CREW_LOG_DIR", saved.dir], ["AGENTS_CREW_BACKUP", saved.off]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const SETTINGS = { enabled: true, keepDays: 90, maxMb: 500 };

// A small Claude Code style transcript. start: ISO of the first line.
function transcript(path, { start = "2026-12-01T10:00:00.000Z", title = "fix the login bug", extra = 0 } = {}) {
  let t = Date.parse(start);
  const rows = [];
  const row = (o) => rows.push(JSON.stringify({ timestamp: new Date((t += 1000)).toISOString(), cwd: "/work/demo", ...o }));
  row({ type: "user", message: { role: "user", content: title } });
  row({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan it" },
        { type: "text", text: "On it." },
        { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "/a.js" } },
      ],
    },
  });
  row({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "file body" }] } });
  row({ type: "attachment", attachment: { type: "hook_success" } });
  for (let i = 0; i < extra; i++) row({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `more ${i}` }] } });
  writeFileSync(path, rows.join("\n") + "\n");
  return path;
}

const touch = (path, msAgo) => {
  const d = new Date(Date.now() - msAgo);
  utimesSync(path, d, d);
};

describe("backup library", () => {
  test("round trip is byte identical and the index is right", () => {
    const src = transcript(join(projDir, "sess-1.jsonl"));
    const r = bk.runBackup({ settings: SETTINGS, current: { path: src, id: "sess-1", cwd: "/fallback" } });
    assert.deepEqual(r.backed, ["sess-1"]);
    const index = JSON.parse(readFileSync(join(logDir, "backups", "index.json"), "utf8"));
    const e = index["sess-1"];
    assert.equal(e.file, "2026-12/sess-1.jsonl.br");
    assert.equal(e.source, src);
    assert.equal(e.messages, 3);
    assert.equal(e.title, "fix the login bug");
    assert.equal(e.cwd, "/work/demo");
    assert.equal(e.first_ts, "2026-12-01T10:00:01.000Z");
    assert.equal(e.last_ts, "2026-12-01T10:00:04.000Z");
    const original = readFileSync(src);
    assert.equal(e.bytes_raw, original.length);
    const packed = readFileSync(join(logDir, "backups", e.file));
    assert.equal(e.bytes_br, packed.length);
    assert.ok(brotliDecompressSync(packed).equals(original));
  });

  test("title is the first user text, cut to 48 chars; session id is sanitised", () => {
    const src = transcript(join(projDir, "x.jsonl"), { title: "t".repeat(200) });
    bk.runBackup({ settings: SETTINGS, current: { path: src, id: "../../evil id" } });
    const [[id, e]] = [...bk.readIndex()];
    assert.equal(id, "______evil_id");
    assert.equal(e.title.length, 48);
    assert.ok(e.title.endsWith("…"));
    assert.equal(e.title_v, 4);
    assert.ok(existsSync(join(logDir, "backups", "2026-12", `${id}.jsonl.br`)));
    assert.equal(bk.safeId("a".repeat(150)).length, 100);
    assert.equal(bk.safeId(""), null);
  });

  // Writes a transcript from user contents (string or block array) and backs it up; returns the index entry.
  const titled = (name, contents) => {
    const p = join(projDir, `${name}.jsonl`);
    const rows = contents.map((c, i) => (typeof c === "object" && !Array.isArray(c) ? c : { type: "user", message: { role: "user", content: c } })).map((o) => JSON.stringify({ timestamp: "2026-12-01T10:00:00.000Z", ...o }));
    writeFileSync(p, rows.join("\n") + "\n");
    bk.runBackup({ settings: SETTINGS, current: { path: p, id: name } });
    return bk.readIndex().get(name);
  };

  test("title: first two real user messages joined with a dot", () => {
    const e = titled("t2", ["fix  the\nlogin", "then add tests", "third one"]);
    assert.equal(e.title, "fix the login · then add tests");
    assert.equal(e.messages, 3);
  });

  test("title: command, meta, caveat and tool_result entries are skipped", () => {
    const e = titled("t3", [
      "<command-name>/clear</command-name><command-message>clear</command-message>",
      "Caveat: The messages below were generated by the user while running local commands.",
      { type: "user", isMeta: true, message: { content: "meta text" } },
      { type: "user", isCompactSummary: true, message: { content: "summary text" } },
      "<local-command-stdout>out</local-command-stdout>",
      "<system-reminder>x</system-reminder>",
      [{ type: "tool_result", tool_use_id: "a", content: "tool output" }],
      "   ",
      "real one",
      [{ type: "text", text: "real two" }],
    ]);
    assert.equal(e.title, "real one · real two");
  });

  test("title: one message gives that message alone; commands only gives the command name", () => {
    assert.equal(titled("t4", ["only this"]).title, "only this");
    assert.equal(titled("t5", ["<command-name>/caveman:ultracave</command-name><command-message>c</command-message><command-args></command-args>"]).title, "/caveman:ultracave");
  });

  test("title: capped at 48 chars with an ellipsis; one long word is cut hard", () => {
    const e = titled("t6", ["a".repeat(100), "b".repeat(100)]);
    assert.equal(e.title, "a".repeat(47) + "…");
    assert.equal(e.title.length, 48);
  });

  test("title: each message keeps 5 words, a leading /command is dropped, the cap cuts at a word", () => {
    assert.equal(titled("t7", ["one two three four five six seven", "/caveman:ultracave alpha beta gamma delta epsilon"]).title, "one two three four five · alpha beta gamma …");
    assert.equal(titled("t8", ["quiero un plugin que fuerce la cosa", "otra cosa muy larga aqui y mas"]).title, "quiero un plugin que fuerce · otra cosa muy …");
    assert.equal(titled("t9", ["/caveman:ultracave", "hola"]).title, "/caveman:ultracave · hola");
  });

  test("an index entry without title_v 4 is retitled from its backup, source not needed", () => {
    const p = join(projDir, "old.jsonl");
    writeFileSync(p, [JSON.stringify({ type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { content: "alpha" } }), JSON.stringify({ type: "user", timestamp: "2026-12-01T10:00:01.000Z", message: { content: "beta" } })].join("\n") + "\n");
    bk.runBackup({ settings: SETTINGS, current: { path: p, id: "old" } });
    const ipath = join(logDir, "backups", "index.json");
    const idx = JSON.parse(readFileSync(ipath, "utf8"));
    idx.old.title = "alpha";
    delete idx.old.title_v;
    writeFileSync(ipath, JSON.stringify(idx));
    unlinkSync(p);
    const r = bk.runBackup({ settings: SETTINGS, limit: 5, budgetMs: 10_000 });
    assert.equal(r.retitled, 1);
    const e = bk.readIndex().get("old");
    assert.equal(e.title, "alpha · beta");
    assert.equal(e.title_v, 4);
    assert.equal(bk.runBackup({ settings: SETTINGS }).retitled, 0);
  });

  test("unchanged transcript is skipped; a change is backed up again", () => {
    const src = transcript(join(projDir, "s2.jsonl"));
    assert.deepEqual(bk.runBackup({ settings: SETTINGS, current: { path: src, id: "s2" } }).backed, ["s2"]);
    const again = bk.runBackup({ settings: SETTINGS, current: { path: src, id: "s2" } });
    assert.deepEqual(again.backed, []);
    assert.equal(again.unchanged, 1);
    transcript(src, { extra: 3 });
    touch(src, 0);
    const third = bk.runBackup({ settings: SETTINGS, current: { path: src, id: "s2" } });
    assert.deepEqual(third.backed, ["s2"]);
    assert.equal(bk.readIndex().get("s2").messages, 6);
  });

  test("path validation: not .jsonl, missing, directory, or outside its dir gives no copy", () => {
    const txt = join(projDir, "notes.txt");
    writeFileSync(txt, "{}\n");
    const other = tempDir("crew-backup-other-");
    try {
      const outside = transcript(join(other, "outside.jsonl"));
      assert.equal(bk.validTranscript(txt), null);
      assert.equal(bk.validTranscript(join(projDir, "nope.jsonl")), null);
      assert.equal(bk.validTranscript(projDir), null);
      assert.equal(bk.validTranscript(outside, projDir), null);
      assert.equal(bk.validTranscript(join(projDir, "..", "proj" + seq, "..", "x.jsonl")), null);
      assert.equal(bk.validTranscript(42), null);
      assert.equal(bk.validTranscript("a\0.jsonl"), null);
      for (const p of [txt, join(projDir, "nope.jsonl"), projDir, "a\0.jsonl"]) {
        const r = bk.runBackup({ settings: SETTINGS, current: { path: p, id: "bad" } });
        assert.deepEqual(r.backed, []);
      }
      assert.equal(bk.readIndex().size, 0);
      // A transcript path inside its own dir is fine.
      const good = transcript(join(projDir, "ok.jsonl"));
      assert.ok(bk.validTranscript(good, projDir));
    } finally {
      rmTemp(other);
    }
  });

  test("the lock file blocks a concurrent run; a stale lock is cleared", () => {
    const src = transcript(join(projDir, "s3.jsonl"));
    const dir = join(logDir, "backups");
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, ".lock");
    writeFileSync(lock, "someone-else");
    const busy = bk.runBackup({ settings: SETTINGS, current: { path: src, id: "s3" } });
    assert.equal(busy.busy, true);
    assert.deepEqual(busy.backed, []);
    assert.equal(readFileSync(lock, "utf8"), "someone-else"); // not removed
    touch(lock, bk.LOCK_STALE_MS + 5000);
    const ok = bk.runBackup({ settings: SETTINGS, current: { path: src, id: "s3" } });
    assert.deepEqual(ok.backed, ["s3"]);
    assert.equal(existsSync(lock), false); // released
  });

  test("retention by days", () => {
    const old = transcript(join(projDir, "old.jsonl"), { start: "2026-06-01T10:00:00.000Z" });
    const fresh = transcript(join(projDir, "fresh.jsonl"), { start: new Date(Date.now() - 3600_000).toISOString() });
    const loose = { enabled: true, keepDays: 100000, maxMb: 500 };
    bk.runBackup({ settings: loose, current: { path: old, id: "old" }, dirs: [] });
    bk.runBackup({ settings: loose, current: { path: fresh, id: "fresh" } });
    assert.deepEqual([...bk.readIndex().keys()].sort(), ["fresh", "old"]);
    const r = bk.pruneBackups({ keepDays: 30, maxMb: 500 });
    assert.deepEqual(r.removed, ["old"]);
    assert.deepEqual([...bk.readIndex().keys()], ["fresh"]);
    assert.equal(existsSync(join(logDir, "backups", "2026-06", "old.jsonl.br")), false);
  });

  test("retention by size removes the oldest first", () => {
    const base = Date.now() - 5 * 86400_000;
    for (let i = 0; i < 3; i++) {
      const p = join(projDir, `big${i}.jsonl`);
      // Incompressible filler so every backup has a similar, known size.
      const filler = Array.from({ length: 800 }, (_, k) => `${i}-${k}-${Math.random().toString(36)}`).join(" ");
      transcript(p, { start: new Date(base + i * 86400_000).toISOString(), title: filler });
      bk.runBackup({ settings: { ...SETTINGS, keepDays: 100000 }, current: { path: p, id: `big${i}` } });
    }
    const index = bk.readIndex();
    const sizes = [...index.values()].map((e) => e.bytes_br);
    const total = sizes.reduce((a, b) => a + b, 0);
    const maxMb = (total - 1) / 1048576; // one byte short: the oldest has to go
    const r = bk.pruneBackups({ keepDays: 100000, maxMb });
    assert.deepEqual(r.removed, ["big0"]);
    assert.deepEqual([...bk.readIndex().keys()].sort(), ["big1", "big2"]);
  });

  test("AGENTS_CREW_BACKUP=off disables backups", () => {
    process.env.AGENTS_CREW_BACKUP = "off";
    const settings = bk.backupSettings(lib.loadConfig(projDir));
    assert.equal(settings.enabled, false);
    const src = transcript(join(projDir, "s4.jsonl"));
    const r = bk.runBackup({ settings, current: { path: src, id: "s4" } });
    assert.equal(r.disabled, true);
    assert.equal(existsSync(join(logDir, "backups")), false);
  });

  test("config: backup section is validated", () => {
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: { enabled: false, keep_days: 7, max_mb: 12.5, bogus: 1 } }));
    const cfg = lib.loadConfig(projDir);
    assert.deepEqual(cfg.backup, { enabled: false, keep_days: 7, max_mb: 12.5 });
    assert.ok(cfg.warnings.some((w) => /backup\.bogus unknown key/.test(w)));
    const s = bk.backupSettings(cfg);
    assert.deepEqual(s, { enabled: false, keepDays: 7, maxMb: 12.5 });
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: { enabled: "yes", keep_days: 0, max_mb: -1 } }));
    const bad = lib.loadConfig(projDir);
    assert.deepEqual(bad.backup, {});
    assert.equal(bad.warnings.filter((w) => /backup\./.test(w)).length, 3);
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: 5 }));
    assert.ok(lib.loadConfig(projDir).warnings.some((w) => /backup must be an object/.test(w)));
  });

  test("normalizeEntries: roles, kinds, tool names, truncation", () => {
    const src = transcript(join(projDir, "n.jsonl"));
    const big = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x".repeat(30000) }] }, timestamp: "2026-12-01T11:00:00.000Z" });
    const text = readFileSync(src, "utf8") + big + "\nnot json\n";
    const entries = bk.normalizeEntries(text);
    const summary = entries.map((e) => `${e.role}:${e.kind}${e.name ? ":" + e.name : ""}`);
    assert.deepEqual(summary, [
      "user:text",
      "assistant:thinking",
      "assistant:text",
      "tool:tool_use:Read",
      "tool:tool_result:Read",
      "assistant:text",
    ]);
    const last = entries.at(-1);
    assert.equal(last.truncated, true);
    assert.equal(last.text.length, 20 * 1024);
    assert.equal(entries[0].truncated, undefined);
  });

  test("catch-up respects the 5 file limit and picks the newest", () => {
    const ids = [];
    for (let i = 0; i < 8; i++) {
      const p = join(projDir, `c${i}.jsonl`);
      transcript(p, { start: new Date(Date.now() - 3600_000).toISOString() });
      touch(p, (10 - i) * 60_000); // c7 is newest
      ids.push(`c${i}`);
    }
    const r = bk.runBackup({ settings: SETTINGS, dirs: [projDir], limit: 5, budgetMs: 10_000 });
    assert.equal(r.backed.length, 5);
    assert.deepEqual([...r.backed].sort(), ["c3", "c4", "c5", "c6", "c7"]);
    // The next run continues with the rest.
    const r2 = bk.runBackup({ settings: SETTINGS, dirs: [projDir], limit: 5, budgetMs: 10_000 });
    assert.deepEqual([...r2.backed].sort(), ["c0", "c1", "c2"]);
  });

  test("catch-up also covers sources recorded in the index", () => {
    const a = transcript(join(projDir, "ia.jsonl"));
    bk.runBackup({ settings: SETTINGS, current: { path: a, id: "ia" } });
    transcript(a, { extra: 2 });
    touch(a, 0);
    const r = bk.runBackup({ settings: SETTINGS, useIndex: true, limit: 5, budgetMs: 10_000 });
    assert.deepEqual(r.backed, ["ia"]);
  });
});

describe("hooks", () => {
  test("session-end writes a backup", () => {
    const src = transcript(join(projDir, "he.jsonl"));
    const r = runHook("session-end.mjs", { session_id: "he", transcript_path: src, cwd: projDir, hook_event_name: "SessionEnd" }, crewEnv(logDir));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.ok(existsSync(join(logDir, "backups", "2026-12", "he.jsonl.br")));
  });

  test("session-end without transcript_path, or with backups off, is silent and writes nothing", () => {
    const src = transcript(join(projDir, "hn.jsonl"));
    assert.equal(runHook("session-end.mjs", { session_id: "hn" }, crewEnv(logDir)).status, 0);
    const off = runHook("session-end.mjs", { session_id: "hn", transcript_path: src }, crewEnv(logDir, { AGENTS_CREW_BACKUP: "off" }));
    assert.equal(off.status, 0);
    assert.equal(existsSync(join(logDir, "backups")), false);
    const bad = runHook("session-end.mjs", { session_id: "hn", transcript_path: join(projDir, "x.txt") }, crewEnv(logDir));
    assert.equal(bad.status, 0);
    assert.equal(existsSync(join(logDir, "backups", "index.json")), false);
  });

  test("session-start catch-up backs up at most 5 files; resume backs up the current one", () => {
    for (let i = 0; i < 8; i++) {
      const p = join(projDir, `k${i}.jsonl`);
      transcript(p, { start: new Date(Date.now() - 3600_000).toISOString() });
      touch(p, (20 - i) * 60_000);
    }
    const cur = join(projDir, "cur.jsonl");
    transcript(cur, { start: new Date(Date.now() - 3600_000).toISOString() });
    const env = crewEnv(logDir, { AGENTS_CREW_STATUS: "on" });
    const start = (source) => runHook("session-start.mjs", { session_id: "cur", transcript_path: cur, cwd: projDir, source, hook_event_name: "SessionStart" }, env);
    const first = start("startup");
    assert.equal(first.status, 0);
    const n1 = JSON.parse(readFileSync(join(logDir, "backups", "index.json"), "utf8"));
    assert.equal(Object.keys(n1).length, 5, "startup: catch-up limited to 5, current one not backed up");
    assert.equal(n1.cur, undefined);
    const second = start("resume");
    assert.equal(second.status, 0);
    const n2 = JSON.parse(readFileSync(join(logDir, "backups", "index.json"), "utf8"));
    assert.ok(n2.cur, "resume backs up the current transcript");
    assert.equal(Object.keys(n2).length, 5 + 1 + 3, "resume file plus the 3 left over");
    assert.match(second.json?.systemMessage ?? "", /\[on\] backups \d+ \(/);
  });

  test("session-start with backups off shows [off] and writes nothing", () => {
    const cur = transcript(join(projDir, "o.jsonl"));
    const r = runHook("session-start.mjs", { session_id: "o", transcript_path: cur, cwd: projDir, source: "resume" }, crewEnv(logDir, { AGENTS_CREW_BACKUP: "off" }));
    assert.equal(r.status, 0);
    assert.match(r.json?.systemMessage ?? "", /\[off\] backups/);
    assert.equal(existsSync(join(logDir, "backups")), false);
  });

  test("session-start survives a missing or hostile transcript_path", () => {
    for (const tp of [undefined, 5, "", join(projDir, "gone.jsonl"), "C:\\Windows\\win.ini", "/etc/passwd"]) {
      const r = runHook("session-start.mjs", { session_id: "z", transcript_path: tp, cwd: projDir, source: "resume" }, crewEnv(logDir));
      assert.equal(r.status, 0, String(tp));
    }
    assert.equal(existsSync(join(logDir, "backups", "index.json")) ? Object.keys(JSON.parse(readFileSync(join(logDir, "backups", "index.json"), "utf8"))).length : 0, 0);
  });
});

describe("statusSummary", () => {
  const base = { version: "9", roles: ["crew-scout"], mode: "strict", t: { codegraph: false, caveman: false, blocks: false }, ui: undefined, config: { count: 0, sources: [], warnings: [] } };
  test("backups on and off on the Global line, 8 lines or fewer", () => {
    const on = lib.statusSummary({ ...base, backups: { state: "on", count: 4, bytes: 3 * 1048576 } });
    assert.match(on, /Global:.*\[on\] backups 4 \(3\.0 MB\)/);
    assert.ok(on.split("\n").length <= 8, on);
    const off = lib.statusSummary({ ...base, backups: { state: "off" } });
    assert.match(off, /Global:.*\[off\] backups/);
    assert.match(off, /Enable:.*AGENTS_CREW_BACKUP/);
    assert.ok(off.split("\n").length <= 8, off);
    assert.doesNotMatch(lib.statusSummary(base), /backups/);
  });
});

describe("hook timing", () => {
  test("session-start and session-end stay fast with a 5 MB transcript", () => {
    const big = join(projDir, "big.jsonl");
    const line = JSON.stringify({ type: "assistant", timestamp: "2026-12-01T10:00:00.000Z", cwd: "/w", message: { content: [{ type: "text", text: "lorem ipsum ".repeat(100) + Math.random() }] } });
    writeFileSync(big, (line + "\n").repeat(Math.ceil((5 * 1024 * 1024) / (line.length + 1))));
    const times = { start: [], end: [] };
    for (let i = 0; i < 5; i++) {
      touch(big, i * 1000 + 1000);
      const env = crewEnv(logDir);
      times.start.push(runHook("session-start.mjs", { session_id: "big", transcript_path: big, cwd: projDir, source: "resume" }, env).ms);
      touch(big, i * 1000);
      times.end.push(runHook("session-end.mjs", { session_id: "big", transcript_path: big, cwd: projDir }, env).ms);
    }
    const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    console.log(`timing (5 MB transcript, wall ms incl. node startup): start median ${median(times.start)} [${times.start}], end median ${median(times.end)} [${times.end}]`);
    assert.ok(median(times.end) < 2000);
  });
});

describe("crew-backup CLI", () => {
  const cli = (args, env) =>
    spawnSync(process.execPath, [join(REPO, "scripts", "crew-backup.mjs"), ...args], { env: env ?? crewEnv(logDir), encoding: "utf8", timeout: 20000 });

  test("--help", () => {
    const r = cli(["--help"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Usage: node scripts\/crew-backup\.mjs/);
    assert.match(r.stdout, /list \[--json\]/);
    assert.match(r.stdout, /show <session_id> \[--raw\]/);
  });

  test("list, show and show --raw", () => {
    const src = transcript(join(projDir, "cli1.jsonl"));
    assert.match(cli(["list"]).stdout, /no backups/);
    const run = cli(["run", "--dir", projDir]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /backed up 1/);
    const list = cli(["list"]);
    assert.match(list.stdout, /cli1 .*3 msgs .*fix the login bug/);
    const json = JSON.parse(cli(["list", "--json"]).stdout);
    assert.equal(json.length, 1);
    assert.equal(json[0].id, "cli1");
    assert.equal(json[0].file, undefined, "no paths in the list");
    const show = cli(["show", "cli1"]);
    assert.equal(show.status, 0);
    assert.match(show.stdout, /user\nfix the login bug/);
    assert.match(show.stdout, /tool tool_use Read/);
    const rawOut = spawnSync(process.execPath, [join(REPO, "scripts", "crew-backup.mjs"), "show", "cli1", "--raw"], { env: crewEnv(logDir) });
    assert.ok(rawOut.stdout.equals(readFileSync(src)));
  });

  test("errors: unknown id, bad id, unknown command, unknown flag", () => {
    assert.equal(cli(["show", "nope"]).status, 1);
    assert.equal(cli(["show", "../x"]).status, 1);
    assert.equal(cli(["bogus"]).status, 1);
    assert.equal(cli(["list", "--wat"]).status, 1);
  });

  test("prune applies retention", () => {
    const old = transcript(join(projDir, "cli2.jsonl"), { start: "2026-01-01T10:00:00.000Z" });
    bk.runBackup({ settings: { enabled: true, keepDays: 100000, maxMb: 500 }, current: { path: old, id: "cli2" } });
    const r = cli(["prune"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /pruned 1 backup/);
    assert.match(cli(["list"]).stdout, /no backups/);
  });
});
