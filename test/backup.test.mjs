// Session transcript backups: library, hooks and CLI. Temp dirs and AGENTS_CREW_LOG_DIR only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync, readdirSync, rmSync } from "node:fs";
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

  test("title is the first user text, cut to 200 chars; session id is sanitised", () => {
    const src = transcript(join(projDir, "x.jsonl"), { title: "t".repeat(400) });
    bk.runBackup({ settings: SETTINGS, current: { path: src, id: "../../evil id" } });
    const [[id, e]] = [...bk.readIndex()];
    assert.equal(id, "______evil_id");
    assert.equal(e.title.length, 200);
    assert.ok(e.title.endsWith("…"));
    assert.equal(e.title_v, 5);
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

  test("title: the first real user message, on one line", () => {
    const e = titled("t2", ["fix  the\nlogin\n\nthen add tests", "third one"]);
    assert.equal(e.title, "fix the login then add tests");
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
    assert.equal(e.title, "real one");
  });

  test("title: one message gives that message alone; commands only gives the command name", () => {
    assert.equal(titled("t4", ["only this"]).title, "only this");
    assert.equal(titled("t5", ["<command-name>/caveman:ultracave</command-name><command-message>c</command-message><command-args></command-args>"]).title, "/caveman:ultracave");
  });

  test("title: a long request is cut at a word, one long word is cut hard", () => {
    const long = titled("t6", ["word ".repeat(100)]).title;
    assert.ok(long.length <= 200 && long.length > 190 && long.endsWith("word …"), long);
    assert.equal(titled("t7", ["see " + "a".repeat(400)]).title, "see " + "a".repeat(195) + "…");
  });

  test("title: a leading URL moves behind the text; a URL-only request stays", () => {
    const u = "https://example.com/a/b?c=1";
    assert.equal(titled("u1", [u + " - fix this page"]).title, "fix this page " + u);
    assert.equal(titled("u2", [u]).title, u);
    assert.equal(titled("u3", ["look at " + u]).title, "look at " + u);
    assert.equal(titled("u4", ["/review " + u + "\nplease"]).title, "please " + u);
  });

  test("title: slash commands, path-like text and no user text", () => {
    assert.equal(titled("s1", ["/caveman:ultracave", "hola"]).title, "hola");
    assert.equal(titled("s2", ["/caveman:ultracave alpha beta"]).title, "alpha beta");
    assert.equal(titled("s3", ["/usr/bin/x is broken"]).title, "/usr/bin/x is broken");
    assert.equal(titled("s4", [{ type: "assistant", message: { role: "assistant", content: "hi" } }]).title, "");
  });

  test("title: injected blocks are left out, in Claude Code and Codex", () => {
    const e = titled("i1", [[{ type: "text", text: "<ide_opened_file>x.js</ide_opened_file>" }, { type: "text", text: "rename it" }]]);
    assert.equal(e.title, "rename it");
    const codex = (text) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    assert.equal(titled("i2", [codex("# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>x</INSTRUCTIONS>"), codex("<environment_context>x</environment_context>"), codex("add a flag")]).title, "add a flag");
  });

  test("an index entry with an older title_v is retitled from its backup, source not needed", () => {
    const p = join(projDir, "old.jsonl");
    writeFileSync(p, [JSON.stringify({ type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { content: "alpha" } }), JSON.stringify({ type: "user", timestamp: "2026-12-01T10:00:01.000Z", message: { content: "beta" } })].join("\n") + "\n");
    bk.runBackup({ settings: SETTINGS, current: { path: p, id: "old" } });
    const ipath = join(logDir, "backups", "index.json");
    const idx = JSON.parse(readFileSync(ipath, "utf8"));
    idx.old.title = "alpha · beta";
    idx.old.title_v = 4;
    writeFileSync(ipath, JSON.stringify(idx));
    unlinkSync(p);
    const r = bk.runBackup({ settings: SETTINGS, limit: 5, budgetMs: 10_000 });
    assert.equal(r.retitled, 1);
    const e = bk.readIndex().get("old");
    assert.equal(e.title, "alpha");
    assert.equal(e.title_v, 5);
    assert.equal(bk.runBackup({ settings: SETTINGS }).retitled, 0);
    const newer = JSON.parse(readFileSync(ipath, "utf8"));
    Object.assign(newer.old, { title: "from a newer plugin", title_v: 6 });
    writeFileSync(ipath, JSON.stringify(newer));
    assert.equal(bk.runBackup({ settings: SETTINGS }).retitled, 0);
    assert.equal(bk.readIndex().get("old").title, "from a newer plugin");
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
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "config.json"), JSON.stringify({ backup: { keep_days: 7, max_mb: 12.5 } }));
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: { enabled: false, bogus: 1 } }));
    const cfg = lib.loadConfig(projDir);
    assert.deepEqual(cfg.backup, { enabled: false, keep_days: 7, max_mb: 12.5 });
    assert.ok(cfg.warnings.some((w) => /backup\.bogus unknown key/.test(w)));
    const s = bk.backupSettings(cfg);
    assert.deepEqual(s, { enabled: false, keepDays: 7, maxMb: 12.5 });
    writeFileSync(join(logDir, "config.json"), "{}");
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: { enabled: "yes", keep_days: 0, max_mb: -1 } }));
    const bad = lib.loadConfig(projDir);
    assert.deepEqual(bad.backup, {});
    assert.equal(bad.warnings.filter((w) => /backup\./.test(w)).length, 3);
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: 5 }));
    assert.ok(lib.loadConfig(projDir).warnings.some((w) => /backup must be an object/.test(w)));
  });

  test("normalizeEntries: parallel calls pair by id, failures are marked (Claude Code)", () => {
    const b64 = Buffer.from("png").toString("base64");
    const rows = [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/a" } }, { type: "tool_use", id: "b", name: "Bash", input: { command: "false" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: true, content: "Exit code 1" }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "error: just text" }, { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }] }, { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }] } },
    ];
    const e = bk.normalizeEntries(rows.map((r) => JSON.stringify(r)).join("\n"));
    assert.deepEqual(e.map((x) => [x.kind, x.name, x.call, x.failed]), [
      ["tool_use", "Read", "a", undefined],
      ["tool_use", "Bash", "b", undefined],
      ["tool_result", "Bash", "b", true],
      ["tool_result", "Read", "a", undefined],
      ["image", undefined, "a", undefined],
      ["image", undefined, undefined, undefined],
    ]);
  });

  test("normalizeEntries: Codex call ids; failed only when the harness header says so", () => {
    const item = (payload) => JSON.stringify({ type: "response_item", payload });
    const out = (output, call_id = "c") => item({ type: "function_call_output", call_id, output });
    const failed = (output) => bk.normalizeEntries(out(output))[0].failed === true;
    for (const bad of [
      "Exit code: 2\nWall time: 1 seconds\nOutput:\nx",
      "Chunk ID: ab\nWall time: 1 seconds\nProcess exited with code 1\nOutput:\n",
      '{"output":"x","metadata":{"exit_code":1}}',
      { success: false, content: "x" },
      [{ type: "input_text", text: "Script failed\nWall time 1 seconds\nOutput:\n" }],
    ]) assert.equal(failed(bad), true, JSON.stringify(bad));
    for (const ok of [
      "Exit code: 0\nOutput:\nProcess exited with code 1",
      "Wall time: 1 seconds\nOutput:\nExit code: 1",
      "error: command failed",
      '{"output":"x","metadata":{"exit_code":0}}',
      '{"success":false,"items":[]}',
      "Wall time: 1 seconds\nlog:\nExit code: 1\n",
      "{not json",
      [{ type: "input_text", text: "Script completed\nWall time 1 seconds" }],
    ]) assert.equal(failed(ok), false, JSON.stringify(ok));
    const e = bk.normalizeEntries([item({ type: "function_call", call_id: "x", name: "shell", arguments: "{}" }), item({ type: "function_call", call_id: "y", name: "shell", arguments: '{"command":["bash","-lc","ls"]}' }), out("b", "y"), out("a", "x")].join("\n"));
    assert.deepEqual(e.map((x) => [x.kind, x.call]), [["tool_use", "x"], ["tool_use", "y"], ["tool_result", "y"], ["tool_result", "x"]]);
    assert.equal(bk.outlineEntries(e)[1].text, "bash -lc ls");
  });

  test("outlineEntries: one short line per entry", () => {
    const use = (input) => ({ role: "tool", kind: "tool_use", name: "T", ts: null, text: typeof input === "string" ? input : JSON.stringify(input, null, 2) });
    const o = bk.outlineEntries([
      use({ description: "d", command: "pnpm test\necho done" }),
      use({ path: "/src", pattern: "foo.*bar" }),
      use(JSON.stringify({ file_path: "/big.js", content: "x".repeat(100) }, null, 2).slice(0, 60)),
      { role: "user", kind: "text", ts: "t", text: "\n\n" + "word ".repeat(60) + "\nsecond" },
      { role: "tool", kind: "tool_result", ts: null, call: "c", failed: true, text: "Wall time: 1 seconds\nOutput:\n\nboom" },
    ]);
    assert.deepEqual([o[0].text, o[1].text, o[2].text], ["pnpm test", "foo.*bar", "/big.js"]);
    assert.ok(o[3].text.length <= 120 && o[3].text.endsWith("…") && !o[3].text.includes("second"));
    assert.deepEqual(o[4], { n: 4, cat: "tool_result", ts: null, call: "c", failed: true, text: "boom" });
  });

  test("find: case and accent insensitive, plain text, snippet, cut results, beyond the cut, no image data", () => {
    const long = "x".repeat(30_000) + " Zanahoria final";
    const data = "QUJD".repeat(50);
    const rows = [
      { type: "user", message: { content: "Revisión del MÓDULO (v2) [a*] c:\\tmp 👍 fin" } },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "modulo interno" }, { type: "tool_use", id: "a", name: "Bash", input: { command: 'dir C:\\src\\lib "x"' } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: long }, { type: "image", source: { type: "base64", media_type: "image/png", data } }] } },
      { type: "response_item", payload: { type: "function_call_output", output: [{ type: "input_image", image_url: "data:image/png;base64," + data }] } },
    ];
    const jsonl = rows.map((r) => JSON.stringify(r)).join("\n");
    const index = bk.findIndex(bk.normalizeEntries(jsonl, { max: Infinity }));
    const find = (q, o) => bk.findEntries(index, q, o);
    assert.deepEqual(find("modulo").hits.map((h) => [h.n, h.cat]), [[0, "user"], [1, "thinking"]]);
    assert.ok(find("MÓDULO").hits[0].snippet.includes("MÓDULO"));
    assert.equal(find("mo\u0301dulo").total, 2, "decomposed query");
    for (const q of ["(v2)", "[a*]", "c:\\tmp", "👍", "*", "["]) assert.equal(find(q).hits[0]?.n, 0, q);
    assert.equal(find(".*").total, 0, "not a regular expression");
    assert.equal(find("C:\\src\\lib").hits[0].n, 2, "unescaped tool input");
    assert.equal(find('"command"').hits[0].n, 2, "input as shown");
    assert.deepEqual(find("nothing here"), { total: 0, hits: [] });
    assert.deepEqual(find("   "), { total: 0, hits: [] });
    const cut = find("modulo", { limit: 1 });
    assert.deepEqual([cut.total, cut.hits.length, find("modulo", { offset: 1 }).hits[0].n], [2, 1, 1]);
    assert.equal(find("modulo", { kinds: ["thinking"] }).total, 1);
    const far = find("zanahoria").hits[0];
    assert.deepEqual([far.n, far.beyond, far.snippet.includes("Zanahoria final")], [3, true, true]);
    assert.ok(far.snippet.length <= 122);
    assert.equal(find("xxxx").hits[0].beyond, undefined);
    assert.equal(find("QUJDQUJD").total, 0, "image data is never searched");
    assert.equal(bk.normalizeEntries(jsonl)[3].truncated, true);
  });

  test("find: many snippets in large accented entries stay fast, with the same positions", () => {
    const filler = "canción lorem ipsum ".repeat(5000);
    const rows = Array.from({ length: 100 }, () => JSON.stringify({ type: "user", message: { content: filler + "İ ñandú 👍 ZZZ fin" } }));
    const index = bk.findIndex(bk.normalizeEntries(rows.join("\n"), { max: Infinity }));
    const t0 = Date.now();
    const r = bk.findEntries(index, "nandu 👍 zzz");
    const ms = Date.now() - t0;
    assert.equal(r.total, 100);
    assert.equal(r.hits[0].snippet, "…" + (filler + "İ ").slice(-40).replace(/\s+/g, " ") + "ñandú 👍 ZZZ fin");
    assert.ok(ms < 2500, `${ms} ms`); // folding one char at a time took over 6 s
  });

  test("find: beyond follows the displayed text of a tool input, not the unescaped values", () => {
    const use = (content) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "Write", input: { content } }] } });
    const hit = (content, q) => bk.findEntries(bk.findIndex(bk.normalizeEntries(use(content), { max: Infinity })), q).hits[0];
    assert.equal(hit('say "a"\n'.repeat(2300) + 'x"NEEDLE', 'x"needle').beyond, true, "past the cut as displayed, before it unescaped");
    assert.equal(hit('x"NEEDLE' + "y".repeat(30_000), 'x"needle').beyond, undefined);
    assert.equal(hit("c:\\tmp " + "y".repeat(30_000) + " c:\\\\tmp", "c:\\\\tmp").beyond, undefined, "visible escaped, a literal one further on");
  });

  test("Codex block output reads as text: found by find, outlined past 20 KB, images not inlined", () => {
    const out = (output) => JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c", output } });
    const small = out([{ type: "input_text", text: 'open C:\\tmp\\a.txt "now"' }, { type: "input_image", image_url: "data:image/png;base64,QUJD" }]);
    assert.equal(bk.normalizeEntries(small)[0].text, 'open C:\\tmp\\a.txt "now"\n[image]');
    const index = bk.findIndex(bk.normalizeEntries(small, { max: Infinity }));
    assert.deepEqual([bk.findEntries(index, "C:\\tmp\\a.txt").total, bk.findEntries(index, '"now"').total], [1, 1]);
    const big = out([{ type: "input_text", text: "Script completed\nWall time 1 seconds\nOutput:\n" }, { type: "input_text", text: "real first line\n" + "y".repeat(30_000) }]);
    assert.equal(bk.outlineEntries(bk.normalizeEntries(big))[0].text, "real first line");
  });

  test("retitle: a run without catch-up (SessionEnd) skips what does not fit its short budget", () => {
    const p = transcript(join(projDir, "se.jsonl"));
    bk.runBackup({ settings: SETTINGS, current: { path: p, id: "se" } });
    const ipath = join(logDir, "backups", "index.json");
    const idx = JSON.parse(readFileSync(ipath, "utf8"));
    idx.se.title_v = 4;
    idx.huge = { ...idx.se, bytes_raw: 40e6, last_ts: "2026-12-30T00:00:00.000Z" }; // newest, needs about 480 ms
    idx.se.title_v = 4;
    writeFileSync(ipath, JSON.stringify(idx));
    assert.equal(bk.runBackup({ settings: SETTINGS }).retitled, 1, "the big one does not block the rest");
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

  test("too large files are listed apart from those out of time, and take no place under the limit", () => {
    const dir = join(projDir, "sizes");
    mkdirSync(dir, { recursive: true });
    const big = transcript(join(dir, "big.jsonl"));
    writeFileSync(big, "x".repeat(5000));
    const small = transcript(join(dir, "small.jsonl"));
    touch(small, 60_000);
    const r = bk.runBackup({ settings: SETTINGS, dirs: [dir], limit: 1, budgetMs: 10_000, maxBytes: 4000 });
    assert.deepEqual([r.backed, r.tooLarge, r.skipped], [["small"], [big], 1]);
    const late = bk.runBackup({ settings: SETTINGS, dirs: [dir], budgetMs: -1, maxBytes: 4000 });
    assert.deepEqual([late.tooLarge, late.skipped], [[big], 1]);
    const own = bk.runBackup({ settings: SETTINGS, current: { path: big, id: "big" }, maxBytes: 4000 });
    assert.deepEqual(own.tooLarge, [big]);
  });
  test("a repo file cannot change what the shared store keeps, only turn its own backup off", () => {
    const p = transcript(join(projDir, "other.jsonl"), { start: "2026-01-01T10:00:00.000Z" });
    bk.runBackup({ settings: { ...SETTINGS, keepDays: 100000 }, current: { path: p, id: "other" } });
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "config.json"), JSON.stringify({ backup: { keep_days: 100000 } }));
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: { keep_days: 1, max_mb: 0.000001 } }));
    const cfg = lib.loadConfig(projDir);
    assert.deepEqual(bk.backupSettings(cfg), { enabled: true, keepDays: 100000, maxMb: 500 });
    for (const key of ["keep_days", "max_mb"]) assert.equal(cfg.warnings.filter((w) => w.includes(`backup.${key}`)).length, 1);
    bk.pruneBackups(bk.backupSettings(cfg));
    assert.deepEqual([...bk.readIndex().keys()], ["other"]);
    writeFileSync(join(logDir, "config.json"), JSON.stringify({ backup: { enabled: false } }));
    writeFileSync(join(projDir, ".agents-crew.json"), JSON.stringify({ backup: { enabled: true } }));
    assert.equal(bk.backupSettings(lib.loadConfig(projDir)).enabled, false);
  });

  test("a damaged index is kept aside and rebuilt from the stored files", () => {
    const run = (id) => bk.runBackup({ settings: SETTINGS, current: { path: transcript(join(projDir, `${id}.jsonl`), { title: `task ${id}` }), id } });
    run("one");
    run("two");
    const ipath = join(logDir, "backups", "index.json");
    writeFileSync(ipath, '{"one": {');
    run("three");
    assert.deepEqual([...bk.readIndex().keys()].sort(), ["one", "three", "two"]);
    const aside = readdirSync(join(logDir, "backups")).filter((f) => f.startsWith("index.damaged-"));
    assert.equal(aside.length, 1);
    assert.equal(readFileSync(join(logDir, "backups", aside[0]), "utf8"), '{"one": {');
    const one = bk.readIndex().get("one");
    assert.deepEqual([one.title, one.cwd, one.messages > 0, "rebuilt" in one], ["task one", "/work/demo", true, false]);
    assert.equal(lib.takeBackupIssue().rebuilt, `index.json was damaged; kept as ${aside[0]}`);
  });

  test("a stored file that cannot be read stays listed and is reported once", () => {
    bk.runBackup({ settings: SETTINGS, current: { path: transcript(join(projDir, "a.jsonl")), id: "a" } });
    writeFileSync(join(logDir, "backups", "2026-12", "a.jsonl.br"), "junk");
    writeFileSync(join(logDir, "backups", "index.json"), "[]");
    bk.pruneBackups(SETTINGS);
    assert.deepEqual([bk.runBackup({ settings: SETTINGS }).errors, bk.runBackup({ settings: SETTINGS }).errors], [1, 0]);
    assert.deepEqual([...bk.readIndex().keys()], ["a"]);
  });

  test("an index that cannot be read at all is never written over", () => {
    mkdirSync(join(logDir, "backups", "index.json"), { recursive: true });
    const r = bk.runBackup({ settings: SETTINGS, current: { path: transcript(join(projDir, "a.jsonl")), id: "a" } });
    assert.deepEqual([r.errors, r.backed], [1, []]);
  });

  const oldChats = () => {
    for (const id of ["a", "b"]) {
      const p = transcript(join(projDir, `${id}.jsonl`), { start: "2020-01-01T10:00:00.000Z" });
      bk.runBackup({ settings: { ...SETTINGS, keepDays: 100000 }, current: { path: p, id } });
    }
  };
  const ids = () => [...bk.readIndex().keys()].sort();

  test("a user config that cannot be used, or a bad limit, never prunes", () => {
    oldChats();
    const file = join(logDir, "config.json");
    const bad = ['{"backup":{"keep_days":3650},}', JSON.stringify({ x: "x".repeat(70_000) }), "[]", '{"backup":7}', '{"backup":{"keep_days":"3650"}}', '{"backup":{"max_mb":0}}', null];
    for (const text of bad) {
      rmSync(file, { recursive: true, force: true });
      if (text === null) mkdirSync(file); // unreadable
      else writeFileSync(file, text);
      const cfg = lib.loadConfig(projDir);
      assert.match(cfg.warnings[0] ?? "", /backups are not pruned/, String(text).slice(0, 40));
      const settings = bk.backupSettings(cfg);
      assert.deepEqual(bk.pruneBackups(settings).removed, []);
      assert.equal(bk.runBackup({ settings }).pruned, 0);
      assert.deepEqual(ids(), ["a", "b"]);
    }
    rmSync(file, { recursive: true, force: true });
    writeFileSync(file, "\uFEFF" + JSON.stringify({ backup: { keep_days: 100000 } }));
    assert.equal(bk.backupSettings(lib.loadConfig(projDir)).keepDays, 100000);
    writeFileSync(file, "{");
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "crew-backup.mjs"), "prune"], { cwd: projDir, env: crewEnv(logDir), encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /invalid JSON/);
    assert.deepEqual(ids(), ["a", "b"]);
  });

  test("an odd entry in the backup folder does not stop a rebuild", () => {
    oldChats();
    writeFileSync(join(logDir, "backups", "2020-02"), "a plain file");
    writeFileSync(join(logDir, "backups", "index.json"), "{");
    bk.pruneBackups(SETTINGS);
    assert.deepEqual(ids(), ["a", "b"]);
  });

  test("a missing index is rebuilt; nothing is pruned until the next chat start has said so", () => {
    oldChats();
    const ipath = join(logDir, "backups", "index.json");
    rmSync(ipath);
    assert.deepEqual(bk.pruneBackups(SETTINGS).removed, []);
    assert.deepEqual(ids(), ["a", "b"]);
    assert.equal(bk.runBackup({ settings: SETTINGS }).pruned, 0); // the warning is still waiting
    assert.equal(lib.takeBackupIssue().rebuilt, "index.json was missing");
    rmSync(ipath);
    assert.equal(bk.runBackup({ settings: SETTINGS }).pruned, 0);
    lib.takeBackupIssue();
    assert.equal(bk.runBackup({ settings: SETTINGS }).pruned, 2);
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
