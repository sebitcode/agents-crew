// config-edit library: get/set/unset round trips, validation refusal, target resolution, editFile.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { repoUrl, rmTemp, tempDir } from "./helpers.mjs";

const { ConfigEditError, editFile, getKey, parseValue, readFileData, setKey, targetFile, unsetKey } = await import(repoUrl("scripts/lib/config-edit.mjs"));

const root = tempDir("crew-cfgedit-");
after(() => rmTemp(root));
let n = 0;
function setup() {
  const logDir = join(root, `log${n}`);
  const repo = join(root, `repo${n++}`);
  mkdirSync(logDir, { recursive: true });
  mkdirSync(join(repo, "a", "b"), { recursive: true });
  process.env.AGENTS_CREW_LOG_DIR = logDir;
  return { logDir, repo, sub: join(repo, "a", "b"), user: join(logDir, "config.json") };
}

test("set then get round trip on the user file", () => {
  const { user } = setup();
  const t = targetFile({ repo: false });
  assert.equal(t.path, user);
  assert.equal(t.exists, false);
  const r = setKey({ path: user, key: "budget.session_usd", value: 5 });
  assert.deepEqual(r.after, { budget: { session_usd: 5 } });
  assert.equal(getKey(readFileData(user), "budget.session_usd"), 5);
  assert.equal(getKey(readFileData(user), "budget.nope"), undefined);
  assert.ok(readFileSync(user, "utf8").endsWith("}\n"));
});

test("unknown keys and other content are preserved", () => {
  const { user } = setup();
  writeFileSync(user, JSON.stringify({ zeta: 1, budget: { daily_usd: 3 }, alpha: { x: [1] } }));
  setKey({ path: user, key: "backup.enabled", value: false });
  const data = readFileData(user);
  assert.deepEqual(Object.keys(data), ["zeta", "budget", "alpha", "backup"]);
  assert.deepEqual(data.alpha, { x: [1] });
  assert.equal(data.budget.daily_usd, 3);
});

test("invalid value is refused and nothing is written", () => {
  const { user } = setup();
  assert.throws(() => setKey({ path: user, key: "budget.warn_at", value: 2 }), (e) => e instanceof ConfigEditError && e.code === "INVALID" && /warn_at/.test(e.message));
  assert.equal(targetFile({ repo: false }).exists, false);
  writeFileSync(user, '{"budget":{"daily_usd":3}}');
  assert.throws(() => setKey({ path: user, key: "budget.warn_at", value: 2 }), { code: "INVALID" });
  assert.equal(readFileSync(user, "utf8"), '{"budget":{"daily_usd":3}}');
});

test("invalid JSON file gives BAD_JSON", () => {
  const { user } = setup();
  writeFileSync(user, "{nope");
  assert.throws(() => readFileData(user), (e) => e.code === "BAD_JSON" && /crew config edit/.test(e.message));
  assert.throws(() => setKey({ path: user, key: "budget.daily_usd", value: 1 }), { code: "BAD_JSON" });
  writeFileSync(user, "[1]");
  assert.throws(() => readFileData(user), { code: "BAD_JSON" });
});

test("unset removes the key and empty parents", () => {
  const { user } = setup();
  writeFileSync(user, JSON.stringify({ keep: true, budget: { daily_usd: 3 }, backup: { enabled: true, keep_days: 3 } }));
  const r = unsetKey({ path: user, key: "budget.daily_usd" });
  assert.deepEqual(r.after, { keep: true, backup: { enabled: true, keep_days: 3 } });
  unsetKey({ path: user, key: "backup.enabled" });
  assert.deepEqual(readFileData(user), { keep: true, backup: { keep_days: 3 } });
});

test("repo target: nearest existing file from a subfolder", () => {
  const { repo, sub } = setup();
  writeFileSync(join(repo, ".agents-crew.json"), "{}");
  const t = targetFile({ repo: true, cwd: sub });
  assert.equal(t.path, join(repo, ".agents-crew.json"));
  assert.equal(t.exists, true);
});

test("repo target: none found, created at the git root", () => {
  const { repo, sub } = setup();
  mkdirSync(join(repo, ".git"));
  const t = targetFile({ repo: true, cwd: sub });
  assert.equal(t.path, join(repo, ".agents-crew.json"));
  assert.equal(t.exists, false);
  setKey({ path: t.path, key: "budget.daily_usd", value: 7 });
  assert.equal(getKey(readFileData(t.path), "budget.daily_usd"), 7);
  // The shared backup store is the user's: a repo file cannot set its limits.
  assert.throws(() => setKey({ path: t.path, key: "backup.keep_days", value: 7 }), /backup\.keep_days is ignored in a repo file/);
});

test("parseValue numbers, booleans, strings", () => {
  assert.equal(parseValue("5"), 5);
  assert.equal(parseValue("0.8"), 0.8);
  assert.equal(parseValue("true"), true);
  assert.equal(parseValue("opus"), "opus");
  assert.equal(parseValue("{bad"), "{bad");
});

test("editFile with a fake editor returns warnings for an invalid value", () => {
  const { user, logDir } = setup();
  const script = join(logDir, "fake-editor.mjs");
  writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify({ budget: { warn_at: 5 } }));\n`);
  const r = editFile({ path: user, editor: `"${process.execPath}" "${script}"` });
  assert.equal(r.path, user);
  assert.ok(r.warnings.some((w) => /warn_at/.test(w)));
});

test("prototype-polluting segments are refused", () => {
  const { user } = setup();
  for (const key of ["__proto__.x", "a.constructor.b", "prototype", 'a["__proto__"].x']) {
    assert.throws(() => setKey({ path: user, key, value: 1 }), (e) => e instanceof ConfigEditError && e.code === "INVALID", key);
  }
  assert.equal({}.x, undefined);
  assert.equal(targetFile({ repo: false }).exists, false);
});

test("bracket-quoted segments address keys that contain dots", () => {
  const { user } = setup();
  setKey({ path: user, key: 'pricing["claude-3.5-sonnet"].in', value: 3 });
  setKey({ path: user, key: "pricing['claude-3.5-sonnet'].out", value: 15 });
  const data = readFileData(user);
  assert.deepEqual(data.pricing, { "claude-3.5-sonnet": { in: 3, out: 15 } });
  assert.equal(getKey(data, 'pricing["claude-3.5-sonnet"].out'), 15);
  assert.equal(getKey(data, "pricing.claude-3.5-sonnet.out"), undefined);
  unsetKey({ path: user, key: 'pricing["claude-3.5-sonnet"].in' });
  unsetKey({ path: user, key: 'pricing["claude-3.5-sonnet"].out' });
  assert.deepEqual(readFileData(user), {});
  for (const key of ["pricing[x]", 'pricing["a"', 'pricing["a"]b', "pricing.", ".a", 'pricing[""]']) {
    assert.throws(() => setKey({ path: user, key, value: 1 }), { code: "INVALID" }, key);
  }
});
