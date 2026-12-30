// User crew agents library: add/edit/remove/disable and sync to Claude Code. Temp dirs only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { rmTemp, repoUrl, tempDir } from "./helpers.mjs";

const root = tempDir("crew-agents-");
after(() => rmTemp(root));

let logDir;
let claudeDir;
let seq = 0;
const saved = { log: process.env.AGENTS_CREW_LOG_DIR, claude: process.env.CLAUDE_CONFIG_DIR };
// Set before the import so nothing the library does at load time can touch the real home folder.
process.env.AGENTS_CREW_LOG_DIR = join(root, "log-init");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude-init");
const ag = await import(repoUrl("scripts/lib/agents.mjs"));
const lib = await import(repoUrl("scripts/hooks/lib.mjs"));

beforeEach(() => {
  seq++;
  logDir = join(root, `log${seq}`);
  claudeDir = join(root, `claude${seq}`);
  process.env.AGENTS_CREW_LOG_DIR = logDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
});
afterEach(() => {
  for (const [k, v] of [["AGENTS_CREW_LOG_DIR", saved.log], ["CLAUDE_CONFIG_DIR", saved.claude]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const sha = (data) => createHash("sha256").update(data).digest("hex");
const userFile = (id) => join(logDir, "agents", `${id}.md`);
const claudeFile = (id) => join(claudeDir, "agents", `${id}.md`);
const state = () => JSON.parse(readFileSync(join(logDir, "agents.json"), "utf8"));
const good = { id: "crew-mine", description: "My helper. Use for tests.", tools: "Read, Grep", body: "You are mine." };

function throwsCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.name, "AgentError", String(err.stack));
    assert.equal(err.code, code, err.message);
    return true;
  });
}

describe("add, list, get", () => {
  test("round trip", () => {
    const res = ag.addAgent(good);
    assert.deepEqual(res.sync.written, ["crew-mine"]);
    const entry = ag.listAgents().find((a) => a.id === "crew-mine");
    assert.deepEqual(entry, {
      id: "crew-mine",
      source: "user",
      disabled: false,
      description: "My helper. Use for tests.",
      tools: ["Read", "Grep"],
      baseChanged: false,
    });
    const got = ag.getAgent("crew-mine");
    assert.equal(got.body, "You are mine.");
    assert.equal(got.pluginBody, undefined);
    assert.equal(
      readFileSync(userFile("crew-mine"), "utf8"),
      "---\nname: crew-mine\ndescription: My helper. Use for tests.\ntools: Read, Grep\n---\n\nYou are mine.\n",
    );
  });

  test("list is sorted and includes plugin agents", () => {
    ag.addAgent({ ...good, id: "crew-zzz" });
    ag.addAgent({ ...good, id: "crew-aaa" });
    const ids = ag.listAgents().map((a) => a.id);
    assert.deepEqual(ids, [...ids].sort());
    assert.ok(ids.includes("crew-scout") && ids.includes("crew-aaa") && ids.includes("crew-zzz"));
    assert.equal(ag.listAgents().find((a) => a.id === "crew-scout").source, "plugin");
  });

  test("tools are optional and accept an array", () => {
    ag.addAgent({ id: "crew-notools", description: "d", body: "b" });
    assert.deepEqual(ag.getAgent("crew-notools").tools, []);
    assert.ok(!readFileSync(userFile("crew-notools"), "utf8").includes("tools:"));
    ag.addAgent({ id: "crew-arr", description: "d", body: "b", tools: ["Read", "Bash", "Read"] });
    assert.deepEqual(ag.getAgent("crew-arr").tools, ["Read", "Bash"]);
  });

  test("EXISTS for a user id and for a plugin id", () => {
    ag.addAgent(good);
    throwsCode(() => ag.addAgent(good), "EXISTS");
    throwsCode(() => ag.addAgent({ ...good, id: "crew-scout" }), "EXISTS");
  });

  test("getAgent of an unknown id is NOT_FOUND", () => {
    throwsCode(() => ag.getAgent("crew-nope"), "NOT_FOUND");
  });
});

describe("input validation", () => {
  test("bad ids", () => {
    for (const id of ["../x", "Crew-X", "crew-", "x", "crew--a", "crew-a/b", "crew-a\\b", `crew-${"a".repeat(60)}`, "", undefined, 5]) {
      throwsCode(() => ag.addAgent({ ...good, id }), "BAD_ID");
    }
    assert.equal(`crew-${"a".repeat(59)}`.length, 64);
    ag.addAgent({ ...good, id: `crew-${"a".repeat(59)}` });
    throwsCode(() => ag.getAgent("../x"), "BAD_ID");
    throwsCode(() => ag.removeAgent("..\\x"), "BAD_ID");
    throwsCode(() => ag.setDisabled("crew-", true), "BAD_ID");
    throwsCode(() => ag.editAgent("../../x", { body: "b" }), "BAD_ID");
    throwsCode(() => ag.resetAgent("Crew-X"), "BAD_ID");
  });

  test("65-char id is rejected", () => {
    const id = `crew-${"a".repeat(60)}`;
    assert.equal(id.length, 65);
    throwsCode(() => ag.addAgent({ ...good, id }), "BAD_ID");
  });

  test("unknown key such as model is rejected", () => {
    throwsCode(() => ag.addAgent({ ...good, model: "opus" }), "BAD_INPUT");
    ag.addAgent(good);
    throwsCode(() => ag.editAgent("crew-mine", { model: "opus" }), "BAD_INPUT");
  });

  test("unknown frontmatter key in a user file is reported, not synced", () => {
    mkdirSync(join(logDir, "agents"), { recursive: true });
    writeFileSync(userFile("crew-hand"), "---\nname: crew-hand\ndescription: d\nmodel: opus\n---\n\nbody\n");
    const entry = ag.listAgents().find((a) => a.id === "crew-hand");
    assert.match(entry.invalid, /Unknown frontmatter key "model"/);
    const res = ag.syncClaude();
    assert.deepEqual(res.written, []);
    assert.ok(!existsSync(claudeFile("crew-hand")));
  });

  test("description rules", () => {
    for (const description of ["line one\nline two", "line\r\nx", "", "   ", undefined, 5, "x".repeat(1025)]) {
      throwsCode(() => ag.addAgent({ ...good, description }), "BAD_INPUT");
    }
    ag.addAgent({ ...good, description: "x".repeat(1024) });
  });

  test("body rules", () => {
    for (const body of ["", "  \n ", undefined, "x".repeat(64 * 1024 + 1)]) {
      throwsCode(() => ag.addAgent({ ...good, body }), "BAD_INPUT");
    }
    ag.addAgent({ ...good, body: "x".repeat(64 * 1024) });
  });

  test("tools rules", () => {
    for (const tools of ["Read, bad name", "1Read", "Read;Bash", "mcp-x", 5, ["Read", 3]]) {
      throwsCode(() => ag.addAgent({ ...good, tools }), "BAD_INPUT");
    }
    ag.addAgent({ ...good, tools: "Read, mcp__x__y" });
  });

  test("nothing is written when validation fails", () => {
    throwsCode(() => ag.addAgent({ ...good, description: "a\nb" }), "BAD_INPUT");
    assert.ok(!existsSync(userFile("crew-mine")));
  });
});

describe("edit, reset, remove, disable", () => {
  test("editing a user agent updates it", () => {
    ag.addAgent(good);
    const res = ag.editAgent("crew-mine", { description: "New desc", body: "New body" });
    assert.equal(res.source, "user");
    const got = ag.getAgent("crew-mine");
    assert.equal(got.description, "New desc");
    assert.equal(got.body, "New body");
    assert.deepEqual(got.tools, ["Read", "Grep"]);
    assert.equal(readFileSync(claudeFile("crew-mine"), "utf8"), readFileSync(userFile("crew-mine"), "utf8"));
    throwsCode(() => ag.editAgent("crew-mine", {}), "BAD_INPUT");
    throwsCode(() => ag.editAgent("crew-nope", { body: "b" }), "NOT_FOUND");
  });

  test("editing a plugin agent makes an override with the base hash; reset removes it", () => {
    const pluginPath = lib.agentCatalog().plugin.get("crew-scout");
    const pluginHash = sha(readFileSync(pluginPath));
    const before = ag.getAgent("crew-scout");
    assert.equal(before.source, "plugin");

    const res = ag.editAgent("crew-scout", { description: "Custom scout." });
    assert.equal(res.source, "override");
    assert.ok(existsSync(userFile("crew-scout")));
    assert.equal(state().base["crew-scout"], pluginHash);

    const after = ag.getAgent("crew-scout");
    assert.equal(after.source, "override");
    assert.equal(after.description, "Custom scout.");
    assert.equal(after.body, before.body);
    assert.deepEqual(after.tools, before.tools);
    assert.equal(after.pluginBody, before.body);
    assert.equal(ag.listAgents().find((a) => a.id === "crew-scout").baseChanged, false);
    assert.ok(existsSync(claudeFile("crew-scout")));

    const reset = ag.resetAgent("crew-scout");
    assert.deepEqual(reset.sync.removed, ["crew-scout"]);
    assert.ok(!existsSync(userFile("crew-scout")));
    assert.equal(state().base["crew-scout"], undefined);
    assert.equal(ag.getAgent("crew-scout").source, "plugin");
    assert.ok(!existsSync(claudeFile("crew-scout")));
    throwsCode(() => ag.resetAgent("crew-scout"), "NOT_FOUND");
    throwsCode(() => ag.resetAgent("crew-nope"), "NOT_FOUND");
  });

  test("saving a plugin agent without changes creates no override", () => {
    const a = ag.getAgent("crew-scout");
    const res = ag.editAgent("crew-scout", { description: a.description, tools: a.tools, body: a.body });
    assert.equal(res.unchanged, true);
    assert.ok(res.sync && !res.sync.error, res.sync?.error);
    assert.ok(!existsSync(userFile("crew-scout")));
    assert.equal(ag.getAgent("crew-scout").source, "plugin");
  });

  test("editing an override back to the plugin content removes the override", () => {
    const a = ag.getAgent("crew-scout");
    ag.editAgent("crew-scout", { description: "Custom scout." });
    assert.ok(existsSync(userFile("crew-scout")));
    const res = ag.editAgent("crew-scout", { description: a.description });
    assert.equal(res.unchanged, true);
    assert.ok(!existsSync(userFile("crew-scout")));
    assert.equal(state().base["crew-scout"], undefined);
    assert.equal(ag.getAgent("crew-scout").source, "plugin");
  });

  test("editing a user agent with identical content writes nothing", () => {
    ag.addAgent(good);
    const before = readFileSync(userFile("crew-mine"), "utf8");
    const res = ag.editAgent("crew-mine", { description: good.description, body: good.body });
    assert.equal(res.unchanged, true);
    assert.ok(res.sync && !res.sync.error, res.sync?.error);
    assert.equal(readFileSync(userFile("crew-mine"), "utf8"), before);
  });

  test("baseChanged is true when the recorded base differs from the plugin file", () => {
    ag.editAgent("crew-scout", { description: "Custom scout." });
    const st = state();
    st.base["crew-scout"] = "0".repeat(64);
    writeFileSync(join(logDir, "agents.json"), JSON.stringify(st));
    assert.equal(ag.listAgents().find((a) => a.id === "crew-scout").baseChanged, true);
  });

  test("resetAgent on a user-only agent is NOT_FOUND", () => {
    ag.addAgent(good);
    throwsCode(() => ag.resetAgent("crew-mine"), "NOT_FOUND");
  });

  test("removeAgent on a user agent deletes it and drops it from disabled", () => {
    ag.addAgent(good);
    ag.setDisabled("crew-mine", true);
    assert.deepEqual(state().disabled, ["crew-mine"]);
    const res = ag.removeAgent("crew-mine");
    assert.equal(res.action, "deleted");
    assert.ok(!existsSync(userFile("crew-mine")));
    assert.deepEqual(state().disabled, []);
    assert.equal(ag.listAgents().some((a) => a.id === "crew-mine"), false);
    throwsCode(() => ag.removeAgent("crew-mine"), "NOT_FOUND");
  });

  test("removeAgent on a plugin agent disables it", () => {
    const res = ag.removeAgent("crew-scout");
    assert.equal(res.action, "disabled");
    assert.ok(state().disabled.includes("crew-scout"));
    const entry = ag.listAgents().find((a) => a.id === "crew-scout");
    assert.equal(entry.disabled, true);
    assert.equal(entry.source, "plugin");
  });

  test("removeAgent on an override deletes the override and disables the agent", () => {
    ag.editAgent("crew-scout", { description: "Custom scout." });
    const res = ag.removeAgent("crew-scout");
    assert.equal(res.action, "disabled");
    assert.ok(!existsSync(userFile("crew-scout")));
    assert.ok(!existsSync(claudeFile("crew-scout")));
    assert.ok(state().disabled.includes("crew-scout"));
    assert.equal(state().base["crew-scout"], undefined);
    assert.equal(ag.getAgent("crew-scout").source, "plugin");
  });

  test("disabling crew-builder needs force", () => {
    throwsCode(() => ag.setDisabled("crew-builder", true), "PROTECTED");
    throwsCode(() => ag.removeAgent("crew-builder"), "PROTECTED");
    assert.ok(!existsSync(join(logDir, "agents.json")));
    try {
      ag.setDisabled("crew-builder", true);
    } catch (err) {
      assert.match(err.message, /only general edit role/);
    }
    ag.setDisabled("crew-builder", true, { force: true });
    assert.equal(ag.listAgents().find((a) => a.id === "crew-builder").disabled, true);
    ag.setDisabled("crew-builder", false);
    assert.equal(ag.listAgents().find((a) => a.id === "crew-builder").disabled, false);
  });

  test("setDisabled on an unknown role is NOT_FOUND", () => {
    throwsCode(() => ag.setDisabled("crew-nope", true), "NOT_FOUND");
  });

  test("a new agent is not hidden by a stale disabled entry", () => {
    ag.addAgent(good);
    ag.setDisabled("crew-mine", true);
    ag.removeAgent("crew-mine");
    writeFileSync(join(logDir, "agents.json"), JSON.stringify({ disabled: ["crew-mine"], base: {} }));
    ag.addAgent(good);
    assert.equal(ag.getAgent("crew-mine").disabled, false);
  });
});

describe("syncClaude", () => {
  test("writes active user agents and records them", () => {
    ag.addAgent(good);
    const content = readFileSync(userFile("crew-mine"));
    assert.deepEqual(readFileSync(claudeFile("crew-mine")), content);
    const rec = JSON.parse(readFileSync(join(logDir, "agents-sync.json"), "utf8"));
    assert.deepEqual(rec, { claude: { "crew-mine": sha(content) } });
    assert.deepEqual(ag.syncClaude(), { written: [], removed: [], conflicts: [], invalid: [] });
  });

  test("explicit claudeDir argument", () => {
    ag.addAgent(good);
    const other = join(root, `other${seq}`);
    const res = ag.syncClaude({ claudeDir: other });
    assert.deepEqual(res.written, ["crew-mine"]);
    assert.ok(existsSync(join(other, "agents", "crew-mine.md")));
  });

  test("removes after disable and after remove; re-enable writes again", () => {
    ag.addAgent(good);
    const off = ag.setDisabled("crew-mine", true);
    assert.deepEqual(off.sync.removed, ["crew-mine"]);
    assert.ok(!existsSync(claudeFile("crew-mine")));
    assert.ok(existsSync(userFile("crew-mine")));
    const on = ag.setDisabled("crew-mine", false);
    assert.deepEqual(on.sync.written, ["crew-mine"]);
    assert.ok(existsSync(claudeFile("crew-mine")));
    const gone = ag.removeAgent("crew-mine");
    assert.deepEqual(gone.sync.removed, ["crew-mine"]);
    assert.ok(!existsSync(claudeFile("crew-mine")));
    assert.deepEqual(JSON.parse(readFileSync(join(logDir, "agents-sync.json"), "utf8")), { claude: {} });
  });

  test("never overwrites a foreign file", () => {
    mkdirSync(join(claudeDir, "agents"), { recursive: true });
    writeFileSync(claudeFile("crew-mine"), "my own agent\n");
    const res = ag.addAgent(good);
    assert.deepEqual(res.sync, { written: [], removed: [], conflicts: ["crew-mine"], invalid: [] });
    assert.equal(readFileSync(claudeFile("crew-mine"), "utf8"), "my own agent\n");
    // A later edit still must not clobber it.
    const again = ag.editAgent("crew-mine", { body: "Changed" });
    assert.deepEqual(again.sync.conflicts, ["crew-mine"]);
    assert.equal(readFileSync(claudeFile("crew-mine"), "utf8"), "my own agent\n");
    // Removing our agent must not delete the foreign file either.
    ag.removeAgent("crew-mine");
    assert.equal(readFileSync(claudeFile("crew-mine"), "utf8"), "my own agent\n");
  });

  test("a file we wrote and the user then changed is left alone", () => {
    ag.addAgent(good);
    writeFileSync(claudeFile("crew-mine"), "edited by the user\n");
    const upd = ag.editAgent("crew-mine", { body: "Changed" });
    assert.deepEqual(upd.sync, { written: [], removed: [], conflicts: ["crew-mine"], invalid: [] });
    assert.equal(readFileSync(claudeFile("crew-mine"), "utf8"), "edited by the user\n");
    const off = ag.setDisabled("crew-mine", true);
    assert.deepEqual(off.sync.removed, []);
    assert.deepEqual(off.sync.conflicts, ["crew-mine"]);
    assert.equal(readFileSync(claudeFile("crew-mine"), "utf8"), "edited by the user\n");
    // The conflict is reported once; the file is no longer tracked.
    assert.deepEqual(ag.syncClaude(), { written: [], removed: [], conflicts: [], invalid: [] });
  });

  test("an edit rewrites the file we wrote", () => {
    ag.addAgent(good);
    const res = ag.editAgent("crew-mine", { body: "Changed" });
    assert.deepEqual(res.sync.written, ["crew-mine"]);
    assert.match(readFileSync(claudeFile("crew-mine"), "utf8"), /Changed/);
  });

  test("never throws: returns error", () => {
    ag.addAgent(good);
    // claudeDir whose "agents" entry is a regular file: mkdir fails.
    const bad = join(root, `bad${seq}`);
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "agents"), "not a dir");
    const res = ag.syncClaude({ claudeDir: bad });
    assert.equal(typeof res.error, "string");
  });

  test("symlinks are refused", (t) => {
    const outside = join(root, `outside${seq}.md`);
    writeFileSync(outside, "---\nname: crew-link\ndescription: d\n---\n\nbody\n");
    mkdirSync(join(logDir, "agents"), { recursive: true });
    try {
      symlinkSync(outside, userFile("crew-link"), "file");
    } catch (err) {
      t.skip(`cannot create symlink here: ${err.code}`);
      return;
    }
    throwsCode(() => ag.editAgent("crew-link", { body: "x" }), "PROTECTED");
    throwsCode(() => ag.removeAgent("crew-link"), "PROTECTED");
    assert.ok(existsSync(outside));
    assert.equal(readFileSync(outside, "utf8").includes("body"), true);
    // Listing still works and flags it; sync does not copy it.
    assert.match(ag.listAgents().find((a) => a.id === "crew-link").invalid, /symbolic link/);
    assert.deepEqual(ag.syncClaude().written, []);
    assert.ok(!existsSync(claudeFile("crew-link")));
  });

  test("a symlink at the Claude target is a conflict", (t) => {
    const outside = join(root, `target${seq}.md`);
    writeFileSync(outside, "secret\n");
    mkdirSync(join(claudeDir, "agents"), { recursive: true });
    try {
      symlinkSync(outside, claudeFile("crew-mine"), "file");
    } catch (err) {
      t.skip(`cannot create symlink here: ${err.code}`);
      return;
    }
    const res = ag.addAgent(good);
    assert.deepEqual(res.sync.conflicts, ["crew-mine"]);
    assert.equal(readFileSync(outside, "utf8"), "secret\n");
  });
});

describe("state files", () => {
  test("a damaged agents.json: a disabled agent is not written back, nothing is changed", () => {
    ag.addAgent(good);
    ag.setDisabled("crew-mine", true);
    assert.ok(!existsSync(claudeFile("crew-mine")));
    const file = join(logDir, "agents.json");
    writeFileSync(file, "{not json");
    assert.match(ag.syncClaude().error, /agents\.json.*agents you disabled can run/);
    assert.ok(!existsSync(claudeFile("crew-mine")));
    for (const write of [
      () => ag.setDisabled("crew-mine", false),
      () => ag.addAgent({ ...good, id: "crew-other" }),
      () => ag.editAgent("crew-mine", { description: "Changed." }),
      () => ag.editAgent("crew-scout", { description: "Changed." }),
      () => ag.removeAgent("crew-mine"),
    ]) throwsCode(write, "CONFLICT");
    assert.equal(readFileSync(file, "utf8"), "{not json");
    assert.ok(existsSync(userFile("crew-mine")));
    assert.ok(!existsSync(userFile("crew-other")) && !existsSync(userFile("crew-scout")));
    assert.ok(ag.listAgents().some((a) => a.id === "crew-mine"));
    assert.match(ag.stateProblem(), /agents\.json/);
  });

  test("a damaged agents-sync.json is not written over", () => {
    ag.addAgent(good);
    const file = join(logDir, "agents-sync.json");
    writeFileSync(file, "");
    assert.match(ag.syncClaude().error, /agents-sync\.json/);
    assert.equal(readFileSync(file, "utf8"), "");
  });

  test("sync names the user agent files with a mistake", () => {
    ag.addAgent(good);
    writeFileSync(userFile("crew-mine"), "no frontmatter");
    const r = ag.syncClaude();
    assert.deepEqual([r.invalid, r.removed], [["crew-mine"], ["crew-mine"]]);
    ag.setDisabled("crew-mine", true);
    assert.deepEqual(ag.syncClaude().invalid, []);
  });

  test("no temp files are left behind", () => {
    ag.addAgent(good);
    ag.editAgent("crew-mine", { body: "x" });
    for (const dir of [join(logDir, "agents"), logDir, join(claudeDir, "agents")]) {
      assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
    }
  });
});
