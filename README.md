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
| `crew-ui`         | Builds and polishes UI, accessibility   | balanced / medium     | Only listed files |
| `crew-ui-reviewer` | Analyses UI, recommends changes        | balanced / high       | No             |
| `crew-idiotic`    | Never-satisfied client, broad complaints | balanced / medium   | No             |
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
- `skills/ui-styles/` — catalogue of popular UI styles and design-system
  tokens with CSS recipes; `crew-ui` loads it. Loaded on every platform.
- `agents/crew-*.md` — one file per role (Claude Code; converted for OpenCode).
- `commands/` — `crew` (run a task with the crew), `crew-plan` (show the
  dispatch plan only), `crew-roles` (list roles), `crew-log` (what the crew did), `crew-stats` (stats),
  `crew-dashboard` (dashboard URL), `crew-config` (effective routes),
  `crew-note` (context notes).
- `scripts/crew-log.mjs` — summarises the activity log.
- `scripts/crew-config.mjs` — prints the effective routes and config files.
- `scripts/crew-stats.mjs` — stats CLI (tables by role and model) over the SQLite index.
- `scripts/crew-notes.mjs` — context notes CLI (add, rm, edit, search, categories, list, prune).
- `scripts/crew-backup.mjs` — session backup CLI (list, run, show, prune); library in `scripts/lib/backup.mjs`.
- `scripts/lib/` — shared code, including `crew-db.mjs` (SQLite index of the log).
- `scripts/dashboard/` — local dashboard server, UI and auto start/stop lifecycle.
- `hooks/hooks.json` — optional hooks that make the lead orchestrate by default
  (Claude Code, Codex).
- `scripts/hooks/` — hook scripts; `session-end.mjs` releases the dashboard lease and backs up the transcript,
  `subagent-start.mjs` tells crew roles which tools to use.
- `.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/` — manifests and marketplaces.
- `scripts/install-opencode.mjs` — installer for OpenCode.
- `scripts/validate.mjs` — `pnpm validate`: checks manifests, versions and docs against `agents/`.
- `test/` — `node:test` suites (`pnpm test`).
- `.github/workflows/ci.yml` — CI matrix on Ubuntu and Windows.
- `CHANGELOG.md` — release notes.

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
model mapping (about 950 tokens). The roster is built at run time from
`agents/*.md` and the skill's `routing.md` and `platforms.md`, so it always
matches them. A short reminder is also added on each prompt, so the lead keeps
delegating after long sessions. In Claude Code a
`PreToolUse` gate blocks any crew dispatch whose `model` or `effort` is
missing or not a valid value, so every specialist runs on a deliberate route. The hooks are optional: without them, the
skill still triggers from its description and from the commands.

- Skip the crew for one prompt: start it with `/solo`, `solo:` or `no crew:`. Short questions (under 80 characters, ending in `?`) get no reminder either.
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

## Optional companion tools: CodeGraph and Caveman

The crew works without these tools. When they are installed, it uses them by
default:

- **CodeGraph** (`codegraph` on `PATH` and a `.codegraph/` index in the
  repo): scout, debugger, reviewer and security locate code and callers with
  `codegraph explore` before Grep/Glob. Grep/Glob still cover literal strings,
  non-code files and anything CodeGraph misses. If the repo is not indexed,
  the lead suggests `codegraph init`; it never runs it.
- **Caveman** (`caveman` on `PATH`): noisy commands such as test suites run
  through `caveman shrink -- <cmd>`, and compacted output is recovered with the
  `caveman_retrieve` tool.
- **Caveman Blocks** (`caveman-blocks`, on `PATH` or in `~/.caveman/bin/`):
  in a repo with `.blocks/`, agents check `.blocks/INDEX.md` before writing a
  throwaway script. If the repo has no `.blocks/`, the lead suggests
  `caveman-blocks init`; it never runs it.

Detection happens in the `SessionStart` hook (for the lead) and the
`SubagentStart` hook (for crew roles), in Claude Code and Codex. It only checks
the file system, adds about 130 ms per session, and never installs or
initialises anything. The agent prompts also tell agents to check for
`.codegraph/` themselves, so OpenCode, which has no hooks, gets the CodeGraph
behaviour too.

### Status summary at session start

On every new chat or resume the `SessionStart` hook shows the user a short status block:
what is active in this repo and on this machine (CodeGraph, Caveman, Caveman
Blocks, crew log, background guard) and what could still be enabled, with the
exact command. It is not repeated on `/clear` or compaction. Set `AGENTS_CREW_STATUS=off` to hide it.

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

## Configuration

Change the default routes without editing the plugin (updates would wipe that).
Two optional JSON files:

- User: `~/.agents-crew/config.json` (`AGENTS_CREW_LOG_DIR` moves it).
- Repo: `.agents-crew.json`, the nearest one at the working folder or an ancestor.

Precedence: `routing.md` defaults, then the user file, then the repo file.

```json
{ "routes": { "crew-builder": { "tier": "fast", "effort": "low" } },
  "models": { "fast": "haiku", "balanced": "sonnet", "deep": "opus", "frontier": "fable" } }
```

- `tier`: fast, balanced, deep, frontier. `effort`: low, medium, high, xhigh, max.
  A model: haiku, sonnet, opus, fable. Roles must exist in `agents/`.
- Invalid entries are skipped and shown as warnings; bad JSON never breaks the session.
- Cost note: a repo file in a cloned repo can raise your cost (for example every role on
  `deep`). The start-up status shows a `Config:` line with the file path whenever an
  override file is in use. Check it before you trust a repo.

Budget (optional, advisory): warn when a chat or a day gets expensive. Never blocks a dispatch.

```json
{ "budget": { "session_usd": 5, "daily_usd": 20, "warn_at": 0.8 } }
```

- `session_usd`, `daily_usd`: numbers > 0 (USD). `warn_at`: fraction in (0, 1], default 0.8.
  A repo file wins over the user file per field. Invalid values are skipped with a warning.
- At `warn_at` of a budget, the dispatch notice adds `Budget: $X of $Y session (Z%)`.
  Above 100% the model also gets "Over budget: prefer cheaper tier or ask user." The dispatch is still allowed.
- Spend is summed from the last 512 KB of `~/.agents-crew/log.jsonl` (no database, works on Node 18),
  so only runs with a token breakdown count and very old runs may fall outside the window.
  "Session" is the current chat; "daily" is the local calendar day across all chats.
- The dashboard shows budget bars on the Cost card.

Commands (from a clone, `pnpm crew:config`, `pnpm crew:stats`, `pnpm crew:dashboard-status`):

- `/agents-crew:crew-stats [--since ISO] [--repo PATH]` - stats per role and model.
- `/agents-crew:crew-dashboard` - dashboard URL, or why it is not running. It never starts a server.
- `/agents-crew:crew-config [--json]` - effective routes table, config files and warnings.
- `/agents-crew:crew-note [add <text> | rm <id> | edit <id> | search <query> | categories | list]` - context notes (see Context notes).

### Stats database and dashboard

The hooks only append to the JSONL log. A separate SQLite database,
`~/.agents-crew/crew.db`, indexes that log for reporting. The stats CLI or the
dashboard builds it. Run both from a clone of this repo.

Print a summary with tables by role and by model:

```bash
pnpm crew:stats                                  # all dispatches
pnpm crew:stats --since 2026-12-01T00:00:00Z     # from an ISO date
pnpm crew:stats --repo /path/to/repo             # one repo
pnpm crew:stats --json                           # machine-readable output
```

Cost: the stats show cost in USD, an "all-opus equivalent" (the same tokens priced as
Opus) and the savings between them, plus retries and escalations. Cost needs the token
breakdown that the hooks log from this version on; older runs show a dash and are counted
as "unknown". Prices come from a built-in table (USD per million tokens). To override
them, add a `pricing` object to `~/.agents-crew/config.json`, keyed by model id or alias
(`in`, `out`, `cw5m`, `cw1h`, `cr`; numbers >= 0; invalid entries are skipped with a warning):

```json
{ "pricing": { "sonnet": { "in": 3, "out": 15, "cw5m": 3.75, "cw1h": 6, "cr": 0.3 } } }
```

The dashboard starts by itself with your chat (needs the hooks and Node.js
22.13+) and stops when the last chat ends. The start-up summary shows its URL,
by default http://127.0.0.1:4319/.

- Each chat keeps a lease file, `~/.agents-crew/dashboard/leases/s-<session_id>`.
  The hooks refresh it on every session start and every prompt, and the
  SessionEnd hook removes it.
- The server checks the leases every 15 seconds and exits when none is live.
  A lease older than 2 hours counts as dead (for example after a crash). The
  next prompt in a live chat starts the server again.
- One server serves all chats. If the port is taken, the extra server exits
  quietly.
- The server touches `server.json` every 15 seconds. The hooks treat it as dead
  when it is older than 45 seconds and start a new one.
- After a plugin update, the running dashboard keeps the old code until the
  last chat closes.
- `AGENTS_CREW_UI=off` turns the auto start off.
  `AGENTS_CREW_UI_PORT` sets the port (default 4319).
- `AGENTS_CREW_LOG_DIR` moves the leases, `server.json` and the database.

You can still start it yourself. It then runs until you stop it:

```bash
pnpm crew:ui                 # http://127.0.0.1:4319/
pnpm crew:ui --port 4320     # another port
```

Press Ctrl+C to stop it. The dashboard shows sessions, dispatches, tokens, time,
cost in USD (cards for cost, savings versus all-opus, retries and escalations; a cost
column in every table), and the latest retry chains. A dispatch that retries an earlier
one shows "↻ retry of #id", and "▲ escalated" when it moved to a higher tier or effort.
When some finished runs have no token breakdown, a note says "cost known for N of M runs". It has a daily chart (local time, last 30 days) and tables by role and by
model. Pick a session to see its dispatches. It refreshes every 15 seconds. You
can filter by repo and time range.

The **Data** tab browses the raw SQLite tables (session, dispatch, meta, agent_map),
read-only: pick a table, search its text columns, sort by a column, page through rows
and download the current filter as CSV (up to 5000 rows; cells starting with `=`, `+`,
`-` or `@` get a leading `'` so spreadsheets do not run them). Auto-refresh pauses
while this tab is open; Refresh reloads the current page.

The **Sessions** tab reads the transcript backups (see [Session backups](#session-backups)).

How the database stays in sync:

- Only one process writes at a time. The indexer uses a write lock.
- Each run reads only the new lines in the log. It handles log rotation, but
  only one old log is kept: if the log rotates twice between two runs, the
  events in the first rotated file are lost. Run the stats or dashboard now
  and then to avoid this.
- It is safe to run again at any time.

What is stored: role, model, effort, status, duration, tokens, repo path and
the short task description. This is the same data as the log. Prompts, code
and agent output are not stored.

A dispatch that still shows "running" after 6 hours is shown as "stale".
A dispatch whose subagent never started (for example "Agent type not found") is shown as "not started" once it is 2 minutes old. This needs a SubagentStart event after it in the log, so older rows keep running or stale.

Security:

- The dashboard listens on 127.0.0.1 only. It checks the Host header.
- It refuses cross-site requests. It is read-only.
- It has no login. On a shared machine, other local users can read it.

## Context notes

A small persistent notebook for durable facts: decisions, conventions, gotchas,
useful commands, your preferences and complaints, open todos. The lead manages it
by itself and silently (it never asks you and does not mention notes unless you ask);
you can do the same with `/agents-crew:crew-note`.

- At session start the most important notes are injected into the lead's context
  (8 notes or about 1200 characters, most important first; up to 3 open todos always come on top).
  On each prompt, up to 3 notes that match the prompt (keywords, words) are added
  once per session. About every 15 prompts the lead gets a short reminder to record
  or clean up notes. All of it goes to the model only; you see nothing.
- Around compaction: when the context reaches 150k tokens (read from the transcript), the lead gets one silent reminder to save durable facts to notes, then again every further 150k. After a compaction, session start adds a one-line reminder to save facts from the summary and resets the counter. Tune with `notes: { compact_threshold_tokens, compact_step_tokens }` in `config.json` or `.agents-crew.json` (integers, 10000 or more).
- Scope: `repo` (the repo root, found by `.git`) or `global` (every repo).
- Kinds (fixed): `decision`, `convention`, `gotcha`, `command`, `fact`, `todo`, `complaint`, `preference`.
  Preferences and complaints come first in the context, and are usually global.
- Keywords (`--keywords a,b`, 1 to 8, lowercase) make search work. If missing they are taken from the text.
- Category: a free slug per repo (`--category deploy`, default `general`). The lead reuses the ones
  already in use (`categories` lists them); a near-duplicate (`tests` for `test`) maps to the existing one.
- Importance 1 to 5 (`--importance`, default 3): 5 critical, 3 useful, 1 minor. The lead re-rates with `edit`.
  Ranking uses the effective value: +1 when the note was edited or used in the last 7 days, -1 after 60 idle days.
- A note is 1 to 300 characters. Text that looks like a secret (API keys, tokens, private keys, `password=`) is rejected.
- Same text twice only refreshes the note (keywords merge, the higher importance stays). Notes can expire (`--expires 7d`).
- Cap: 40 per repo and 40 global. Over the cap, the lowest score goes first (importance, kind, recency, use); lead notes go before yours. Notes with effective importance 5 are never dropped.
- Stored in the stats database (`crew.db`, table `note`), so they show in the dashboard Data tab (read-only). Needs Node 22.13+.
- `AGENTS_CREW_NOTES=off` turns all of it off (injection, retrieval, reminders).

```bash
pnpm crew:notes add --kind gotcha --keywords pnpm,tests --category test --importance 4 "pnpm test:fast skips the slow lifecycle suite"
pnpm crew:notes add --scope global --kind preference "answer in Spanish"
pnpm crew:notes search deploy staging   # best matches first
pnpm crew:notes edit 3 --importance 5   # re-rate; text is optional
pnpm crew:notes categories              # categories in use, with counts
pnpm crew:notes list        # this repo + global; --all for every repo, --json
pnpm crew:notes rm 12
pnpm crew:notes edit 12 "new text"
pnpm crew:notes prune       # drop expired notes, enforce the cap
```

## Session backups

Chat transcripts are kept by the host (for example `~/.claude/projects/`) and can be
cleaned up. Agents Crew copies them, compressed with brotli, so you can read old chats later.
Roughly 10 times smaller than the transcript. Needs Claude Code or Codex hooks;
OpenCode has no hooks, so run `pnpm crew:backup run` by hand there.

- When: SessionEnd backs up the chat. SessionStart backs up a resumed chat and catches up
  on up to 5 other transcripts of the same project that changed since their backup
  (it stops after about 150 ms and continues at the next start). A transcript whose
  modification time did not change is skipped.
- Where: `~/.agents-crew/backups/<YYYY-MM>/<session_id>.jsonl.br` and `index.json`
  (title, first message, counts, sizes). `AGENTS_CREW_LOG_DIR` moves them.
- What is read: only `*.jsonl` files in the folder of the `transcript_path` the host sends
  in the hook input, or files recorded in the index from earlier runs. If the host sends no
  `transcript_path`, nothing is backed up. Backups hold your whole conversation, including
  tool output; they are plain files in your home folder, so treat them like the transcripts.
- Retention: `keep_days` (default 90) and `max_mb` (default 500, compressed size). Older
  backups go first. Settings go in `config.json` or `.agents-crew.json`:
  `{ "backup": { "enabled": true, "keep_days": 90, "max_mb": 500 } }`.
- `AGENTS_CREW_BACKUP=off` turns it off. The status summary shows `[on] backups N (X MB)`.
- Dashboard: the **Sessions** tab lists the backups with search, shows a conversation
  as text (tool calls and thinking are collapsed; no HTML or markdown is rendered) and
  downloads the raw JSONL. The dashboard stays on 127.0.0.1 and has no login: it is for the
  user of this machine. A backup larger than 50 MB is not opened there (413); use the CLI.

```bash
pnpm crew:backup list [--json]
pnpm crew:backup run                 # back up every known transcript now, no time limit
pnpm crew:backup run --dir <folder>  # also scan a folder of *.jsonl transcripts
pnpm crew:backup show <session_id> [--raw]
pnpm crew:backup prune               # apply keep_days and max_mb now
```

## Requirements

- Node.js 18+ on `PATH`. Hooks and the scripts in `scripts/` run with `node`.
- Node.js 22.13+ is needed only for `pnpm crew:stats` and the dashboard
  (`pnpm crew:ui` and the auto start). They use the built-in `node:sqlite`. On
  older Node the scripts print a message and stop, and the hooks skip the dashboard.
- [pnpm](https://pnpm.io) for scripts. Do not use npm or yarn.

Check the plugin with:

```bash
pnpm validate
```

## Tests

```bash
pnpm test            # everything (about 70 s)
pnpm test:fast       # without the slow dashboard lifecycle suite
pnpm test:lifecycle  # only the lifecycle suite
```

Built-in `node:test`, no dependencies. Tests use a temp `AGENTS_CREW_LOG_DIR`
and never touch `~/.agents-crew`. The SQLite, dashboard and lifecycle suites
skip themselves on Node older than 22.13.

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
`/agents-crew:crew-roles`, `/agents-crew:crew-log`, `/agents-crew:crew-stats`,
`/agents-crew:crew-dashboard`, `/agents-crew:crew-config`,
`/agents-crew:crew-note`.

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
