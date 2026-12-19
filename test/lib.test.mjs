import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { REPO, repoUrl } from "./helpers.mjs";

const lib = await import(repoUrl("scripts/hooks/lib.mjs"));
const { roleOf, routeInfo, statusSummary, toolkitLines, tableRows, shorten } = lib;

const agentIds = readdirSync(join(REPO, "agents"))
  .filter((f) => f.endsWith(".md"))
  .map((f) => f.slice(0, -3));

let saved;
before(() => {
  saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith("AGENTS_CREW_")) delete process.env[k];
});
after(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("AGENTS_CREW_")) delete process.env[k];
  Object.assign(process.env, saved);
});

describe("roleOf", () => {
  test("foreign plugin agent gives null", () => {
    assert.equal(roleOf("caveman:cavecrew-reviewer"), null);
    assert.equal(roleOf("other:crew-scout"), null);
  });
  test("namespaced and bare roles work", () => {
    assert.equal(roleOf("agents-crew:crew-scout"), "crew-scout");
    assert.equal(roleOf("agents-crew/crew-ui"), "crew-ui");
    assert.equal(roleOf("crew-builder"), "crew-builder");
  });
  test("unknown role and junk give null", () => {
    assert.equal(roleOf("crew-nonexistent"), null);
    assert.equal(roleOf("agents-crew:crew-nonexistent"), null);
    assert.equal(roleOf(null), null);
    assert.equal(roleOf(undefined), null);
    assert.equal(roleOf(""), null);
    assert.equal(roleOf("agents-crew:crew-scout; rm"), null);
  });
  test("every shipped agent resolves to itself", () => {
    assert.ok(agentIds.length >= 10);
    for (const id of agentIds) assert.equal(roleOf(`agents-crew:${id}`), id);
  });
});

describe("routeInfo", () => {
  const { routes, variants, tierModel } = routeInfo();
  test("covers every agent in agents/", () => {
    for (const id of agentIds) {
      const r = routes.get(id);
      assert.ok(r, `no route for ${id}`);
      assert.ok(r.tier && r.effort, `incomplete route for ${id}`);
    }
  });
  test("tiers map to valid models and efforts are valid", () => {
    for (const [id, r] of routes) {
      assert.ok(tierModel.has(r.tier), `${id}: tier ${r.tier} has no model`);
      assert.ok(lib.VALID_MODELS.includes(tierModel.get(r.tier)), `${id}: model ${tierModel.get(r.tier)}`);
      assert.ok(lib.VALID_EFFORTS.includes(r.effort), `${id}: effort ${r.effort}`);
    }
  });
  test("first row wins; builder has a fast/low variant", () => {
    assert.deepEqual(routes.get("crew-builder"), { tier: "balanced", effort: "medium" });
    assert.match(variants.get("crew-builder"), /^fast\/low for /);
  });
});

describe("tableRows / shorten", () => {
  test("parses rows, drops header and divider", () => {
    const md = "## T\n\n|A|B|\n|---|---|\n|`x`|y|\n|z|w|\n\n## Other\n|q|r|\n";
    assert.deepEqual(tableRows(md, "## T"), [["x", "y"], ["z", "w"]]);
  });
  test("missing heading gives []", () => assert.deepEqual(tableRows("nothing", "## T"), []));
  test("shorten collapses whitespace and truncates", () => {
    assert.equal(shorten("a   b\n c"), "a b c");
    assert.equal(shorten("x".repeat(100), 10).length, 10);
    assert.equal(shorten(null), "");
  });
});

describe("statusSummary", () => {
  const t = { codegraph: true, codegraphIndex: "/r/.codegraph", caveman: true, blocks: true, blocksRepo: "/r/.blocks" };
  const base = { version: "9.9.9", roles: 12, mode: "strict", t };

  test("on: running dashboard, header, no Enable line", () => {
    const s = statusSummary({ ...base, ui: { state: "running", url: "http://127.0.0.1:4319/" } });
    assert.match(s, /^Agents Crew v9\.9\.9 · 12 roles · mode strict/);
    assert.match(s, /\[on\] dashboard http:\/\/127\.0\.0\.1:4319\//);
    assert.doesNotMatch(s, /^Enable:/m);
    assert.match(s, /^Repo:/m);
    assert.match(s, /^Toggle:/m);
  });
  test("starting counts as on", () => {
    assert.match(statusSummary({ ...base, ui: { state: "starting", url: "http://x/" } }), /\[on\] dashboard http:\/\/x\//);
  });
  test("off: names the variable and offers re-enable", () => {
    const s = statusSummary({ ...base, ui: { state: "off" } });
    assert.match(s, /\[off\] dashboard \(AGENTS_CREW_UI=off\)/);
    assert.match(s, /^Enable:.*unset AGENTS_CREW_UI/m);
  });
  test("busy: names the port", () => {
    const s = statusSummary({ ...base, ui: { state: "busy", port: 4319 } });
    assert.match(s, /\[--\] dashboard \(port 4319 busy; set AGENTS_CREW_UI_PORT\)/);
  });
  test("unsupported: Node version hint", () => {
    assert.match(statusSummary({ ...base, ui: { state: "unsupported" } }), /\[--\] dashboard \(Node 22\.13\+ needed\)/);
  });
  test("no ui shape: no dashboard text", () => {
    assert.doesNotMatch(statusSummary({ ...base }), /dashboard/);
  });
  test("missing tools produce Enable suggestions", () => {
    const none = { codegraph: false, codegraphIndex: false, caveman: false, blocks: false, blocksRepo: false };
    const s = statusSummary({ ...base, t: none });
    assert.match(s, /\[--\] codegraph \(not installed\)/);
    assert.match(s, /^Enable:.*install codegraph.*install caveman-blocks.*install caveman/m);
  });
  test("mode off and log off are reported", () => {
    process.env.AGENTS_CREW_LOG = "off";
    try {
      const s = statusSummary({ ...base, mode: "off" });
      assert.match(s, /\[off\] crew log/);
      assert.match(s, /AGENTS_CREW_LOG=on/);
      assert.match(s, /unset AGENTS_CREW_MODE/);
    } finally {
      delete process.env.AGENTS_CREW_LOG;
    }
  });
});

describe("toolkitLines", () => {
  const none = { codegraph: false, codegraphIndex: false, caveman: false, blocks: false, blocksRepo: false };
  test("nothing installed gives no lines", () => assert.deepEqual(toolkitLines(none, "lead"), []));
  test("indexed codegraph is announced to lead and crew", () => {
    const t = { ...none, codegraph: true, codegraphIndex: "/r/.codegraph" };
    for (const a of ["lead", "crew"]) {
      const l = toolkitLines(t, a);
      assert.equal(l.length, 1);
      assert.match(l[0], /CodeGraph index at \/r\/\.codegraph/);
    }
  });
  test("unindexed codegraph: only lead gets the init suggestion", () => {
    const t = { ...none, codegraph: true };
    assert.match(toolkitLines(t, "lead")[0], /codegraph init/);
    assert.deepEqual(toolkitLines(t, "crew"), []);
  });
  test("caveman and blocks lines", () => {
    const t = { ...none, caveman: true, blocks: true, blocksRepo: "/r/.blocks" };
    const l = toolkitLines(t, "crew");
    assert.equal(l.length, 2);
    assert.match(l[0], /caveman shrink/);
    assert.match(l[1], /\.blocks\/INDEX\.md/);
  });
  test("blocks installed but repo not initialised: lead only", () => {
    const t = { ...none, blocks: true };
    assert.match(toolkitLines(t, "lead")[0], /caveman-blocks init/);
    assert.deepEqual(toolkitLines(t, "crew"), []);
  });
});
