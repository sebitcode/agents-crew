import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { REPO, crewEnv, rmTemp, runHook, tempDir } from "./helpers.mjs";

let logDir;
let env;
before(() => {
  logDir = tempDir("crew-hooks-");
  env = crewEnv(logDir);
});
after(() => rmTemp(logDir));

describe("dispatch-gate", () => {
  const gate = (tool_input, tool_name = "Agent") =>
    runHook("dispatch-gate.mjs", { tool_name, tool_input, session_id: "s1", cwd: REPO }, env);
  const deny = (r) => r.json?.hookSpecificOutput?.permissionDecision === "deny";
  const reason = (r) => r.json.hookSpecificOutput.permissionDecisionReason;

  test("missing model denies, names field and default route", () => {
    const r = gate({ subagent_type: "agents-crew:crew-scout", effort: "low", description: "find x" });
    assert.equal(r.status, 0);
    assert.ok(deny(r));
    assert.match(reason(r), /missing model/);
    assert.match(reason(r), /Default: fast\/low = model haiku, effort low/);
    assert.doesNotMatch(reason(r), /missing effort/);
  });
  test("missing effort denies", () => {
    const r = gate({ subagent_type: "agents-crew:crew-scout", model: "haiku", description: "x" });
    assert.ok(deny(r));
    assert.match(reason(r), /missing effort/);
  });
  test("missing both names both", () => {
    const r = gate({ subagent_type: "agents-crew:crew-builder", description: "x" });
    assert.ok(deny(r));
    assert.match(reason(r), /missing model.*missing effort/);
    assert.match(reason(r), /Default: balanced\/medium = model sonnet, effort medium/);
  });
  test("model banana denies as invalid", () => {
    const r = gate({ subagent_type: "agents-crew:crew-scout", model: "banana", effort: "low", description: "x" });
    assert.ok(deny(r));
    assert.match(reason(r), /invalid model "banana"/);
    assert.match(reason(r), /haiku\|sonnet\|opus/);
  });
  test("invalid effort denies", () => {
    const r = gate({ subagent_type: "agents-crew:crew-scout", model: "haiku", effort: "turbo", description: "x" });
    assert.ok(deny(r));
    assert.match(reason(r), /invalid effort "turbo"/);
  });
  test("valid dispatch is allowed with a notice", () => {
    const r = gate({ subagent_type: "agents-crew:crew-scout", model: "haiku", effort: "low", description: "find x" });
    assert.equal(r.status, 0);
    assert.ok(!deny(r));
    assert.match(r.json.systemMessage, /crew → crew-scout · haiku\/low · find x/);
  });
  test("Task tool name is gated too", () => {
    assert.ok(deny(gate({ subagent_type: "agents-crew:crew-scout", description: "x" }, "Task")));
  });
  test("non-crew agent: empty output", () => {
    const r = gate({ subagent_type: "caveman:cavecrew-reviewer", description: "x" });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  });
  test("non-Agent tool: empty output", () => {
    assert.equal(gate({ command: "ls" }, "Bash").stdout, "");
  });
  test("AGENTS_CREW_MODE=off does not deny", () => {
    const r = runHook(
      "dispatch-gate.mjs",
      { tool_name: "Agent", tool_input: { subagent_type: "agents-crew:crew-scout", description: "x" } },
      crewEnv(logDir, { AGENTS_CREW_MODE: "off" }),
    );
    assert.ok(!deny(r));
  });
  test("garbage stdin fails open", () => {
    const r = runHook("dispatch-gate.mjs", "not an object", env);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  });
  test("events are logged to the temp log dir only", () => {
    const text = readFileSync(join(logDir, "log.jsonl"), "utf8");
    const events = text.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.event === "blocked" && e.role === "crew-scout"));
    assert.ok(events.some((e) => e.event === "dispatch" && e.model === "haiku"));
  });
});

describe("subagent-start", () => {
  const dirs = [];
  const run = (agentType) => {
    const dir = tempDir("crew-start-");
    dirs.push(dir);
    const chat = tempDir("crew-start-chat-"); // not the log folder: that one would be refused
    dirs.push(chat);
    const r = runHook("subagent-start.mjs", { session_id: "S", agent_id: "a1", agent_type: agentType, cwd: chat }, crewEnv(dir));
    const file = join(dir, "log.jsonl");
    return { r, events: existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [] };
  };
  after(() => dirs.forEach(rmTemp));
  test("crew role logs a started event", () => {
    const { r, events } = run("agents-crew:crew-scout");
    assert.equal(r.status, 0);
    const e = events.find((x) => x.event === "started");
    assert.ok(e);
    assert.equal(e.role, "crew-scout");
    assert.equal(e.session_id, "S");
    assert.equal(e.agent_id, "a1");
    assert.ok(e.ts);
  });
  test("non-crew role logs nothing", () => {
    const { r, events } = run("caveman:cavecrew-reviewer");
    assert.equal(r.status, 0);
    assert.equal(events.length, 0);
  });
});

describe("bg-guard", () => {
  const BUILDER = "agents-crew:crew-builder";
  const run = (command, agent_type = BUILDER, extra = {}) =>
    runHook("bg-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", agent_type, tool_input: { command, ...extra } }, env);
  const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === "deny";
  // Built from parts so this file never contains a literal trailing ampersand command.
  const AMP = String.fromCharCode(38);

  const table = [
    ['grep -r "start /b" docs', false],
    ["grep -r 'nohup x " + AMP + "' .", false],
    ['echo "a ' + AMP + ' b"', false],
    ["ls " + AMP + AMP + " ls", false],
    ["cmd 2>" + AMP + "1", false],
    ["start /b foo", true],
    ["nohup x " + AMP, true],
    ["Start-Process foo", true],
    ["sleep 5 " + AMP, true],
    ["echo 'a' " + AMP + AMP + " nohup y", true],
    ["setsid y", true],
    ["x; disown", true],
  ];
  for (const [cmd, shouldDeny] of table) {
    test(`${shouldDeny ? "deny " : "allow"} ${cmd}`, () => {
      const r = run(cmd);
      assert.equal(r.status, 0);
      assert.equal(denied(r), shouldDeny, r.stdout);
      if (!shouldDeny) assert.equal(r.stdout, "");
    });
  }
  test("run_in_background is denied", () => assert.ok(denied(run("ls", BUILDER, { run_in_background: true }))));
  test("Monitor tool is denied", () => {
    const r = runHook("bg-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Monitor", agent_type: BUILDER, tool_input: {} }, env);
    assert.ok(denied(r));
  });
  test("non-crew agent is out of scope", () => assert.equal(run("nohup x " + AMP, "caveman:cavecrew-reviewer").stdout, ""));
  test("no agent_type (the lead) is out of scope", () => {
    const r = runHook("bg-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "nohup x" } }, env);
    assert.equal(r.stdout, "");
  });
  test("AGENTS_CREW_BG_GUARD=off disables", () => {
    const r = runHook(
      "bg-guard.mjs",
      { hook_event_name: "PreToolUse", tool_name: "Bash", agent_type: BUILDER, tool_input: { command: "nohup x" } },
      crewEnv(logDir, { AGENTS_CREW_BG_GUARD: "off" }),
    );
    assert.equal(r.stdout, "");
  });
});

describe("session-start", () => {
  const start = (input, extra = {}) =>
    runHook("session-start.mjs", { session_id: "ss1", cwd: REPO, ...input }, crewEnv(logDir, extra));
  const ctx = (r) => r.json?.hookSpecificOutput?.additionalContext;

  test("startup: systemMessage and additionalContext, one JSON object", () => {
    const r = start({ source: "startup" });
    assert.equal(r.status, 0);
    assert.ok(r.json && typeof r.json === "object", r.stdout);
    assert.match(r.json.systemMessage, /^Agents Crew v/);
    assert.match(ctx(r), /Agents Crew active/);
    assert.match(ctx(r), /agents-crew:<role>/);
    assert.match(ctx(r), /Session source: startup/);
    assert.match(ctx(r), /- agents-crew:crew-scout \| fast\/low \| read-only/);
    assert.match(ctx(r), /- agents-crew:crew-builder \| balanced\/medium \(fast\/low for/);
  });
  test("report data line names this session; unsafe ids are left out", () => {
    assert.match(ctx(start({ source: "startup" })), /Report data .*crew-log\.mjs" --session ss1$/m);
    const bad = ctx(start({ source: "startup", session_id: "x; rm -rf ~" }));
    assert.doesNotMatch(bad, /Report data/);
  });
  test("resume and unknown source also show status", () => {
    assert.ok(start({ source: "resume" }).json.systemMessage);
    assert.ok(start({}).json.systemMessage);
  });
  test("clear: additionalContext but no systemMessage", () => {
    const r = start({ source: "clear" });
    assert.ok(r.json);
    assert.equal(r.json.systemMessage, undefined);
    assert.match(ctx(r), /Agents Crew active/);
  });
  test("compact: additionalContext but no systemMessage", () => {
    const r = start({ source: "compact" });
    assert.equal(r.json.systemMessage, undefined);
    assert.ok(ctx(r));
  });
  test("AGENTS_CREW_MODE=off: systemMessage only", () => {
    const r = start({ source: "startup" }, { AGENTS_CREW_MODE: "off" });
    assert.ok(r.json.systemMessage);
    assert.equal(r.json.hookSpecificOutput, undefined);
    assert.match(r.json.systemMessage, /mode off/);
  });
  test("AGENTS_CREW_STATUS=off: no systemMessage, context stays", () => {
    const r = start({ source: "startup" }, { AGENTS_CREW_STATUS: "off" });
    assert.equal(r.json.systemMessage, undefined);
    assert.ok(ctx(r));
  });
  test("mode off with status off prints nothing", () => {
    const r = start({ source: "startup" }, { AGENTS_CREW_MODE: "off", AGENTS_CREW_STATUS: "off" });
    assert.equal(r.stdout, "");
  });
  test("every case prints at most one JSON object", () => {
    for (const source of ["startup", "resume", "clear", "compact", undefined]) {
      for (const extra of [{}, { AGENTS_CREW_STATUS: "off" }, { AGENTS_CREW_MODE: "off" }]) {
        const r = start({ source }, extra);
        assert.notEqual(r.json, undefined, `not one JSON object: ${r.stdout}`);
        if (r.stdout) assert.equal(JSON.stringify(r.json), r.stdout.trim());
      }
    }
  });
  test("dashboard off: reported, no dashboard dir created", () => {
    const r = start({ source: "startup" });
    assert.match(r.json.systemMessage, /\[off\] dashboard \(AGENTS_CREW_UI=off\)/);
    assert.ok(!existsSync(join(logDir, "dashboard")));
  });
  test("empty stdin object does not crash", () => {
    const r = runHook("session-start.mjs", {}, env);
    assert.equal(r.status, 0);
    assert.notEqual(r.json, undefined);
  });
});

describe("user-prompt", () => {
  const prompt = (p) => runHook("user-prompt.mjs", { prompt: p, session_id: "up1" }, env);
  const long = "implement a new feature for the auth module please";

  for (const p of ["/solo do it please", "solo: fix all the things", "No Crew: fix all the things", "/other command here ok"]) {
    test(`quiet: ${p}`, () => assert.equal(prompt(p).stdout, ""));
  }
  test("quiet: short question", () => assert.equal(prompt("what does this function do really?").stdout, ""));
  test("quiet: very short prompt", () => assert.equal(prompt("continue").stdout, ""));
  test("nag: long prompt", () => {
    const r = prompt(long);
    assert.equal(r.status, 0);
    assert.equal(r.json.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(r.json.hookSpecificOutput.additionalContext, /crew-orchestrator/);
  });
  test("nag: opt-out words mid-sentence do not count", () => {
    assert.ok(prompt("please fix the thing, no crew needed").stdout);
    assert.ok(prompt("solo project of mine needs refactor").stdout);
  });
  test("nag: long question (over 80 chars)", () => {
    assert.ok(prompt("how should we restructure the whole authentication module to support multiple tenants?").stdout);
  });
  test("quiet: AGENTS_CREW_MODE=off", () => {
    const r = runHook("user-prompt.mjs", { prompt: long }, crewEnv(logDir, { AGENTS_CREW_MODE: "off" }));
    assert.equal(r.stdout, "");
  });
  test("no dashboard dir with UI off", () => assert.ok(!existsSync(join(logDir, "dashboard"))));
});

describe("dispatch-gate budget", () => {
  // Sonnet is $2 per 1M input tokens, so `mtok` million input tokens cost $2 x mtok.
  const done = (session_id, mtok, ts = new Date().toISOString()) => ({
    ts, event: "done", session_id, tool_use_id: "t-" + session_id + mtok, resolved_model: "claude-sonnet-5-5", duration_ms: 1, tokens: mtok,
    input_tokens: mtok * 1_000_000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cache_write_5m_tokens: 0, cache_write_1h_tokens: 0,
  });
  // Own temp log dir (config.json + log.jsonl), own cwd without a repo config. Never the real ~/.agents-crew.
  function fixture(budget, events) {
    const dir = tempDir("crew-budget-");
    const cwd = join(dir, "repo");
    mkdirSync(cwd);
    if (budget) writeFileSync(join(dir, "config.json"), JSON.stringify({ budget }));
    writeFileSync(join(dir, "log.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const gate = () =>
      runHook("dispatch-gate.mjs", {
        tool_name: "Agent", session_id: "S", cwd,
        tool_input: { subagent_type: "agents-crew:crew-scout", model: "haiku", effort: "low", description: "find x" },
      }, crewEnv(dir, { HOME: dir, USERPROFILE: dir, AGENTS_CREW_LOG: "off" }));
    return { dir, gate };
  }

  test("no budget configured: plain notice only", () => {
    const f = fixture(null, [done("S", 5)]);
    try {
      const r = f.gate();
      assert.equal(r.status, 0);
      assert.match(r.json.systemMessage, /crew → crew-scout/);
      assert.doesNotMatch(r.json.systemMessage, /Budget/);
      assert.equal(r.json.hookSpecificOutput, undefined);
    } finally { rmTemp(f.dir); }
  });
  test("under warn_at: no budget warning", () => {
    const f = fixture({ session_usd: 10 }, [done("S", 3)]); // $6 = 60%
    try {
      const r = f.gate();
      assert.doesNotMatch(r.json.systemMessage, /Budget/);
      assert.equal(r.json.hookSpecificOutput, undefined);
    } finally { rmTemp(f.dir); }
  });
  test("at 80% of the session budget: systemMessage, no model context", () => {
    const f = fixture({ session_usd: 10 }, [done("S", 4), done("other", 9)]); // S: $8 = 80%; other session ignored for session budget
    try {
      const r = f.gate();
      assert.match(r.json.systemMessage, /crew → crew-scout/); // existing notice kept
      assert.match(r.json.systemMessage, /Budget: \$8\.00 of \$10\.00 session \(80%\)/);
      assert.equal(r.json.hookSpecificOutput, undefined);
    } finally { rmTemp(f.dir); }
  });
  test("over 100%: additionalContext for the model, still allowed", () => {
    const f = fixture({ session_usd: 10 }, [done("S", 6)]); // $12 = 120%
    try {
      const r = f.gate();
      assert.match(r.json.systemMessage, /Budget: \$12\.00 of \$10\.00 session \(120%\)/);
      assert.equal(r.json.hookSpecificOutput.hookEventName, "PreToolUse");
      assert.equal(r.json.hookSpecificOutput.additionalContext, "Over budget: prefer cheaper tier or ask user.");
      assert.equal(r.json.hookSpecificOutput.permissionDecision, undefined);
    } finally { rmTemp(f.dir); }
  });
  test("a repo file can lower the budget, never raise it or cheapen the prices", () => {
    const f = fixture({ session_usd: 10 }, [done("S", 4)]);
    const repo = (data) => writeFileSync(join(f.dir, "repo", ".agents-crew.json"), JSON.stringify(data));
    try {
      repo({ budget: { session_usd: 1000, warn_at: 1 }, pricing: { haiku: { in: 0.000001, out: 0.000001, cr: 0.000001, cw5m: 0.000001, cw1h: 0.000001 } } });
      assert.match(f.gate().json.systemMessage, /Budget: \$8(\.00)? of \$10/);
      repo({ budget: { session_usd: 5 } });
      assert.match(f.gate().json.systemMessage, /of \$5/);
    } finally {
      rmTemp(f.dir);
    }
  });
  test("daily budget counts today's events from every session, not yesterday's", () => {
    const yesterday = new Date(Date.now() - 36 * 3600_000).toISOString();
    const f = fixture({ daily_usd: 10, warn_at: 0.5 }, [done("A", 2), done("B", 1), done("C", 50, yesterday)]); // today $6 = 60%
    try {
      const r = f.gate();
      assert.match(r.json.systemMessage, /Budget: \$6\.00 of \$10\.00 daily \(60%\)/);
    } finally { rmTemp(f.dir); }
  });
  test("an invalid budget is ignored: gate still allows", () => {
    const f = fixture({ session_usd: -1, warn_at: 7 }, [done("S", 6)]);
    try {
      const r = f.gate();
      assert.equal(r.status, 0);
      assert.doesNotMatch(r.json.systemMessage, /Budget/);
    } finally { rmTemp(f.dir); }
  });
  test("5 MB log: budget scan stays fast", () => {
    const filler = Array.from({ length: 30000 }, (_, i) => ({ ...done("X" + (i % 50), 1), tool_use_id: "f" + i }));
    const f = fixture({ session_usd: 10 }, [...filler, done("S", 6)]);
    try {
      const r = f.gate();
      assert.match(r.json.systemMessage, /Budget: \$12\.00 of \$10\.00 session/);
      assert.ok(r.ms < 1500, "took " + r.ms + " ms"); // loose bound; real timing is checked by hand
    } finally { rmTemp(f.dir); }
  });
});

describe("user agents (catalog, launcher, gate)", () => {
  let dir;
  let cenv;
  let claudeDir;
  const agentFile = (name) =>
    `---\nname: ${name}\ndescription: Custom helper. Use for testing user agents.\ntools: Read, Grep\n---\n\nYou are ${name}.\n`;
  before(() => {
    dir = tempDir("crew-ua-");
    claudeDir = join(dir, "claude");
    cenv = crewEnv(dir, { CLAUDE_CONFIG_DIR: claudeDir });
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "agents", "crew-foo.md"), agentFile("crew-foo"));
    writeFileSync(join(dir, "agents", "crew-scout.md"), agentFile("crew-scout"));
    writeFileSync(join(dir, "agents.json"), JSON.stringify({ disabled: ["crew-pedant"] }));
  });
  after(() => rmTemp(dir));
  const gate = (subagent_type, extra = {}) =>
    runHook(
      "dispatch-gate.mjs",
      { tool_name: "Agent", tool_input: { subagent_type, model: "haiku", effort: "low", description: "x", ...extra }, session_id: "u1", cwd: REPO },
      cenv,
    );
  const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === "deny";

  test("session-start lists user agent, hides disabled, installs launcher and syncs Claude Code", () => {
    const r = runHook("session-start.mjs", { session_id: "u1", cwd: REPO, source: "startup" }, cenv);
    assert.equal(r.status, 0);
    const c = r.json.hookSpecificOutput.additionalContext;
    assert.match(c, /^- crew-foo \| balanced\/medium \| read-only \|/m);
    assert.match(c, /^- crew-scout \|/m); // overridden: bare name
    assert.doesNotMatch(c, /^- (agents-crew:)?crew-pedant \|/m);
    assert.match(c, /User agents: .*crew-foo.* \(call by bare name\)/);
    assert.match(c, /Disabled by user: crew-pedant \(do not dispatch\)/);
    assert.ok(existsSync(join(dir, "bin", process.platform === "win32" ? "crew.cmd" : "crew")));
    assert.ok(existsSync(join(claudeDir, "agents", "crew-foo.md")));
  });
  test("gate denies a disabled role", () => {
    const r = gate("agents-crew:crew-pedant");
    assert.ok(denied(r));
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /crew-pedant is disabled by the user.*crew agents enable crew-pedant/);
  });
  test("gate denies the namespaced call to an overridden role, allows the bare one", () => {
    const r = gate("agents-crew:crew-scout");
    assert.ok(denied(r));
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /Dispatch subagent_type "crew-scout" instead of "agents-crew:crew-scout"/);
    assert.ok(!denied(gate("crew-scout")));
  });
});

describe("session-start and session-end: problems show in the status", () => {
  const dirs = [];
  const tmp = (p) => {
    const d = tempDir(p);
    dirs.push(d);
    return d;
  };
  after(() => dirs.forEach(rmTemp));
  const box = () => {
    const log = tmp("crew-warn-");
    const chat = tmp("crew-warn-chat-");
    const run = (name, input, extra = {}) => runHook(name, { session_id: "w1", cwd: chat, ...input }, crewEnv(log, extra));
    return { log, chat, run, status: (input, extra) => run("session-start.mjs", { source: "startup", ...input }, extra).json.systemMessage };
  };

  test("no warning when all is well", () => {
    assert.doesNotMatch(box().status(), /Warning:/);
  });
  test("launcher and user agent sync errors", () => {
    const b = box();
    writeFileSync(join(b.log, "bin"), ""); // a file where the launcher folder goes
    mkdirSync(join(b.log, "agents"));
    writeFileSync(join(b.log, "agents", "crew-mine.md"), "---\nname: crew-mine\ndescription: x\n---\nx\n");
    const claude = join(b.chat, "claude-is-a-file");
    writeFileSync(claude, "");
    const s = b.status({}, { CLAUDE_CONFIG_DIR: claude });
    assert.match(s, /^Warning: crew launcher not written: /m);
    assert.match(s, /^Warning: user agents not synced to Claude Code: /m);
  });
  test("a user agent with a mistake and a damaged backup index", () => {
    const b = box();
    mkdirSync(join(b.log, "agents"));
    writeFileSync(join(b.log, "agents", "crew-mine.md"), "no frontmatter");
    mkdirSync(join(b.log, "backups"));
    writeFileSync(join(b.log, "backups", "index.json"), "{");
    const s = b.status({}, { CLAUDE_CONFIG_DIR: join(b.chat, "claude") });
    assert.match(s, /^Warning: user agents with a mistake, not copied to Claude Code: crew-mine\. /m);
    assert.match(s, /^Warning: session backups: index\.json was damaged; kept as index\.damaged-\d+\.json/m);
  });
  test("a backup that fails at session end shows at the next start", () => {
    const b = box();
    writeFileSync(join(b.log, "backups"), ""); // a file where the backup folder goes
    const transcript = join(b.chat, "t.jsonl");
    writeFileSync(transcript, "{}\n");
    const end = b.run("session-end.mjs", { transcript_path: transcript });
    assert.equal(end.status, 0);
    assert.equal(end.stdout, "");
    assert.match(b.status(), /^Warning: session backups: \d+ failed/m);
  });
  test("a transcript too large for the hooks shows once", () => {
    const b = box();
    const transcript = join(b.chat, "big.jsonl");
    writeFileSync(transcript, "");
    truncateSync(transcript, 65 * 1024 * 1024);
    b.run("session-end.mjs", { transcript_path: transcript });
    assert.match(b.status(), /^Warning: session backups: 1 transcript\(s\) over 64 MB not saved/m);
    assert.doesNotMatch(b.status(), /Warning:/);
  });
  test("large transcripts of other chats are reported once each", () => {
    const b = box();
    const large = (name) => {
      writeFileSync(join(b.chat, name), "");
      truncateSync(join(b.chat, name), 65 * 1024 * 1024);
    };
    const own = join(b.chat, "own.jsonl");
    writeFileSync(own, "{}\n");
    large("other.jsonl");
    assert.match(b.status({ transcript_path: own }), /^Warning: session backups: 1 transcript\(s\) over 64 MB/m);
    assert.doesNotMatch(b.status({ transcript_path: own }), /Warning:/);
    large("later.jsonl");
    assert.match(b.status({ transcript_path: own }), /^Warning: session backups: 1 transcript\(s\) over 64 MB/m);
  });
});

test("the hold on pruning after a backup index rebuild ends after a week", async () => {
  const dir = tempDir("crew-hold-");
  const old = process.env.AGENTS_CREW_LOG_DIR;
  process.env.AGENTS_CREW_LOG_DIR = dir;
  try {
    const lib = await import("../scripts/hooks/lib.mjs");
    lib.saveBackupIssue({ rebuilt: "index.json was missing", errors: 0, large: [] });
    assert.equal(lib.rebuildPending(), true);
    const file = join(dir, "backup-issue.json");
    const at = Date.now() - 8 * 86_400_000;
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), rebuilt_at: at }));
    lib.saveBackupIssue({ errors: 1, large: [] }); // a later issue does not start the week again
    assert.equal(lib.rebuildPending(), false);
  } finally {
    if (old === undefined) delete process.env.AGENTS_CREW_LOG_DIR;
    else process.env.AGENTS_CREW_LOG_DIR = old;
    rmTemp(dir);
  }
});
