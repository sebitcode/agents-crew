# Agents Crew

Agents Crew turns your main agent into a **lead orchestrator**. The lead
triages each request, plans it, and sends every subtask to a crew role on the
cheapest model tier and reasoning effort that can do the job well. Then it
checks the results and reports.

Works in Claude Code, OpenAI Codex and OpenCode.

## How it works

1. **Triage**: trivial requests are answered directly. Larger work goes to the crew.
2. **Scout, plan, route**: a scout maps the code, an architect plans, and the
   lead shows a dispatch table before anything runs:

   ```
   | # | Subtask               | Role           | Tier     | Effort | Depends on |
   |---|-----------------------|----------------|----------|--------|------------|
   | 1 | Map auth module       | crew-scout     | fast     | low    | –          |
   | 2 | Design token refresh  | crew-architect | deep     | high   | 1          |
   | 3 | Implement in api/     | crew-builder   | balanced | medium | 2          |
   ```

3. **Dispatch** in parallel where steps own different files.
4. **Verify** with the tester, the reviewer and, for risky code, the security role.
5. **Escalate** only on evidence: retry with a better brief, then raise effort,
   then raise the tier, then ask you.

## Roles

| Role              | Does                                    | Default tier / effort | Changes files? |
|-------------------|-----------------------------------------|-----------------------|----------------|
| `crew-scout`      | Finds code, maps folders                | fast / low            | No             |
| `crew-researcher` | External docs, APIs, comparisons        | balanced / medium     | No             |
| `crew-architect`  | Designs the approach, splits the work   | deep / high           | No             |
| `crew-builder`    | Implements a clear spec                 | balanced / medium (fast / low if mechanical) | Only listed files |
| `crew-tester`     | Writes and runs tests                   | balanced / medium     | Test files only |
| `crew-debugger`   | Finds the root cause of bugs            | deep / high           | Temporary only  |
| `crew-reviewer`   | Reviews the diff                        | balanced / high       | No             |
| `crew-security`   | Security audit of the change            | deep / high           | No             |
| `crew-docs`       | README, changelog, docstrings           | fast / low            | Docs only      |

Tiers map to models per platform. In Claude Code: `fast` = Haiku,
`balanced` = Sonnet, `deep` = Opus, `frontier` = the top model (last resort).
Edit `skills/crew-orchestrator/references/routing.md` to change routes and
`references/platforms.md` to change the model mapping.

## Contents

- `skills/crew-orchestrator/` — the orchestration protocol, routing table and
  model mapping. Loaded on every platform.
- `agents/crew-*.md` — the nine roles (Claude Code; converted for OpenCode).
- `commands/` — `crew` (run a task with the crew), `crew-plan` (show the
  dispatch plan only), `crew-roles` (list roles), `crew-log` (what the crew did).
- `scripts/crew-log.mjs` — summarises the activity log.
- `hooks/hooks.json` — optional hooks that make the lead orchestrate by default
  (Claude Code, Codex).
- `.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/` — manifests and marketplaces.
- `scripts/install-opencode.mjs` — installer for OpenCode.

## Compatibility

| Component | Claude Code | Codex | OpenCode |
|-----------|-------------|-------|----------|
| Skills    | yes         | yes   | yes (via installer) |
| Agents    | yes         | no    | yes (via installer) |
| Commands  | yes         | no    | yes (via installer) |
| Hooks     | yes         | yes   | no |

Codex plugins cannot ship subagents. In Codex the skill runs the same loop
in one thread, switching role and reasoning effort per phase.

## Forcing orchestration (hooks)

The hooks inject the protocol and the full role roster at the start of every
chat, resume, `/clear` and compaction: each role with what it does, when to use
it, its default tier and effort, and whether it edits files, plus the tier to
model mapping (about 640 tokens). The roster is built at run time from
`agents/*.md` and the skill's `routing.md` and `platforms.md`, so it always
matches them. A short reminder is also added on each prompt, so the lead keeps
delegating after long sessions. In Claude Code a
`PreToolUse` gate blocks any crew dispatch that does not set both `model`
and `effort`, so every specialist runs on a deliberate route. The hooks are optional: without them, the
skill still triggers from its description and from the commands.

- Skip the crew for one prompt: start it with `solo` or write `no crew`.
- Turn the hooks off: set the environment variable `AGENTS_CREW_MODE=off`.
- Codex runs plugin hooks only after you trust the plugin.

## Background process guard (Claude Code)

Crew roles must not leave processes running after they finish. The
`bg-guard` hook enforces this in two steps:

1. **Before a command runs**, it blocks a crew role from starting anything that
   outlives the call: `run_in_background`, the Monitor tool, or a detached
   command (`nohup`, `setsid`, `disown`, a trailing `&`, `Start-Process`,
   `start /b`). The role is told to run in the foreground with a timeout, or to
   ask the lead to start long-running work.
2. **When a role finishes**, if a background task it started is still running,
   the hook blocks the stop once and tells the role to stop it. If the role
   stops again with the task still running, you see
   `crew ⚠ <role> finished with background tasks still running: <ids>` and a
   `leak` event goes to the log. Tasks the lead started, such as a dev server,
   are never touched.

- Cover every subagent, not only crew roles: `AGENTS_CREW_BG_GUARD=all`.
- Turn the guard off: `AGENTS_CREW_BG_GUARD=off`.

## Seeing what the crew did (Claude Code)

Each crew dispatch shows a one-line notice in the chat:

```
crew → crew-builder · haiku/low · Fix coupon math in cart.js
crew ✓ crew-builder · 38s · 64.5k tok
crew ✗ crew-tester blocked: missing effort
```

The hooks also append every dispatch, launch, finish and block to a local log,
`~/.agents-crew/log.jsonl`. It holds the session id, working folder, role,
model, effort, duration, token count and a short task description. It never
leaves your machine. Read it with:

```
/agents-crew:crew-log                 # last session
/agents-crew:crew-log --sessions 5    # last 5 sessions
/agents-crew:crew-log --all
```

or from a clone, `pnpm crew:log`. Each session prints a table (time, role,
model, effort, status, duration, tokens, task), then totals per model and the
number of blocked dispatches.

- Stop logging: set `AGENTS_CREW_LOG=off`. Notices still show.
- Log in another folder: set `AGENTS_CREW_LOG_DIR`.
- The log rotates at 5 MB and keeps one old file (`log.1.jsonl`).
- Codex and OpenCode have no crew subagents, so nothing is logged there.

## Requirements

- Node.js 18+ on `PATH`. Hooks and the scripts in `scripts/` run with `node`.
- [pnpm](https://pnpm.io) for scripts. Do not use npm or yarn.

Check the plugin with:

```bash
pnpm validate
```

## Claude Code

Test locally:

```bash
claude --plugin-dir ./
```

Install from GitHub:

```bash
/plugin marketplace add sebitcode/agents-crew
/plugin install agents-crew@agents-crew-marketplace
```

Commands: `/agents-crew:crew <task>`, `/agents-crew:crew-plan <task>`,
`/agents-crew:crew-roles`, `/agents-crew:crew-log`.

## Codex

Add the marketplace, then install the plugin from the Codex plugin directory:

```bash
codex plugin marketplace add sebitcode/agents-crew
```

## OpenCode

From a clone of this repo:

```bash
pnpm opencode:install --dest /path/to/project/.opencode   # one project
pnpm opencode:install --global                            # all projects
pnpm opencode:uninstall --global                          # remove
```

Items are namespaced under `agents-crew/`, for example `/agents-crew/crew`.
OpenCode sets the model per agent, so add a model per role in `opencode.json`
for routing to apply. See `skills/crew-orchestrator/references/platforms.md`.

## License

MIT. See [LICENSE](LICENSE).
