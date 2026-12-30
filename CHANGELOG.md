# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/).

## [0.7.0] - 2026-12-29

### Added
- Ideas: every idea of the `crew-dreamer` role is saved, and agents and you can give an opinion on it
  (`crew ideas`, `/agents-crew:crew-ideas`, the dashboard API `/api/ideas`). Ideas are never loaded into
  any context.

### Changed
- The database is now schema version 9 (new tables `idea_round`, `idea` and `opinion`). Existing data
  does not change.

### Fixed
- When the crew data folder is refused, commands that write (todos, notes, memories, rules, ideas,
  `crew db vacuum|reindex|reset`, user config and custom agents) now stop with an error and write
  nothing. Before, they warned and wrote to `~/.agents-crew`. Reads and hooks still fall back.
- The dashboard refuses a network or device path in the `repo` parameter. A share that did not answer
  could freeze the server.

## [0.6.0] - 2026-12-29

### Changed
- Memories with the trigger `session` or `always` share one limit (12 memories, 2400 characters).
- When the session start text is over 9,500 characters, notes and role descriptions are cut first, then
  the todos become one line and the last memories are left out.
- The database is now schema version 8 (a new table, `rule`). Existing data does not change.
- **Breaking:** the `crew-idiotic` role is replaced by `crew-pedant`, a nitpicking know-it-all who backs
  each correction with evidence. Settings that name `crew-idiotic` (disabled agents, route overrides)
  must be changed to `crew-pedant`. A disabled `crew-idiotic` does not disable `crew-pedant`, and a
  customised `crew-idiotic` in `~/.agents-crew/agents` stays as your own agent until you remove it.

### Added
- Rules: mandatory instructions you set (`crew rules`, `/agents-crew:crew-rules`), loaded first for the
  lead, for all crew agents or for one role. The lead can only propose a rule; you approve it. A repo rule
  also loads in the linked git worktrees of the repo.
- Memory trigger `session`: loads at session start for the lead only.
- `crew-dreamer` role (deep / high): bold, original ideas on three levels, from possible today to beyond
  logic, each impossible one with a small seed you can build.
- `crew-legend` role (deep / high): the simplest, most efficient code for hard or performance-critical
  work and for simplifying medium or large changes. Reviews by default; edits only the files its brief
  lists. `crew-builder` now loads the `simple-code` skill when it is available.
- `crew setup` and `crew update` install or repair Python 3.10+, which caveman-blocks needs (new
  `python` target). On Windows this can move `%LOCALAPPDATA%\Python\bin` to the front of your user
  `Path`. On Linux crew only says what to do.

Going back to 0.5.1 keeps your data, but memories with the trigger `session` do not load there until you
set them to `always` again.

### Security
- A crew data folder is no longer used when it is inside the current repo (without git: inside the
  current folder), is not a plain absolute path, or is on a network or device path: `~/.agents-crew` is
  used instead, and the chat and the CLI say so.
- Rules, memories, todos and notes with control or invisible characters are refused, and such characters
  are removed from stored text before it is shown.
- A broken or oversized git file and an unexpected port in the dashboard's server file are ignored.

### Fixed
- A rule that belongs to a project on an unreachable network share or drive no longer delays chats.
- `crew server restart` starts the dashboard at the first try after a crash.
- After a plugin update, an older auto-started dashboard is replaced by the new version on the next chat
  start or prompt, so the new UI shows. A dashboard tab open during the replacement needs
  `crew server open` before it can save changes.
- `crew server restart` keeps the mode: an auto-started server stays auto while a chat is open, so it
  still closes with the last chat and is replaced after updates.

## [0.5.1] - 2026-12-29

### Security
- Windows: a repo that ships `git.exe`, `git.com` or `tar.exe` where CodeGraph would run it is no longer
  indexed automatically. This affected CodeGraph older than 0.9.0 running on Node.js 18 or 20.

### Fixed
- Session start no longer drops every context note when shorter role descriptions would make room for one
  (seen with long install paths).
- `crew config` edit takes the editor from PATH only, never from the current repo.

## [0.5.0] - 2026-12-29

After updating, open one new chat before you use `crew` in a terminal: that chat replaces the old launcher.

### Security
- A cloned repo can no longer run its own programs through CodeGraph or caveman
  when `crew` starts them, including the automatic indexing at session start. Such a repo is skipped,
  and `crew init` says why. Update if you use the automatic indexing.
- Windows: the `crew` command no longer picks up programs from the folder you run it in, and it starts
  the Node.js it was installed with.
- `crew` ignores PATH entries that are relative or lie inside the current repo.
- `crew init` refuses links and unexpected file types that could make it write outside the repo.
- The index of a new clone at an old path is no longer synced automatically.
- Control sequences in tool output and paths are removed.
- `crew` indexes a repo only when its local git settings cannot start a program. A folder that arrives
  with its own `.git` (an unpacked archive, a copy) is only partly covered: do not index one you do not
  trust.

### Added
- `crew init` (and `/agents-crew:crew-init`) sets up the current git repo: CodeGraph index,
  `caveman-blocks init` and, with `--with-config`, an empty `.agents-crew.json`. It shows the commands
  before it asks, builds an unfinished index again and never commits. The session start hints suggest it
  in place of the separate commands when the `crew` launcher exists, and `crew setup` ends by
  pointing to it.
- Dashboard Context tab: what a new chat of a listed repo would be given at session start, with each
  message and at subagent start; the memories, todos and notes in it and why; what was left out; and
  the settings that differ from the default, each with the file it is set in and the command to change
  it, ready to copy. What was left out shows its text, and a repo whose folder is gone is marked.
- Dashboard Sessions tab: the injected context that a backed-up chat recorded, folded at its place in
  Conversation and in the detail panel of Log. The count of items opens them all in one list, with a
  jump to the place of each one. Long texts show their start and a `Show all` button.
- Dashboard data for chats: `/api/backup/outline` (one short line per entry), `/api/backup/find`
  (text search in one chat), and `call` and `failed` on tool entries of `/api/backup`.

### Changed
- The session, prompt and subagent hooks build their text in `scripts/lib/inject.mjs`, shared with
  the preview. Their output is unchanged.
- Dashboard Sessions tab rebuilt. One chat list grouped by day, with titles, repo color, time and
  message count; empty chats are folded. Each chat has two views that keep the same place:
  Conversation (`Messages`, `With steps`, `My requests`) and Log (one row per action, a map of the
  requests, filters, a detail panel and arrow keys). A call and its result are one step, failures show
  without opening anything, and `Find in this chat` searches the whole chat. Long chats load as you
  move. Auto-refresh now also updates this tab. The old category filters are replaced by the Log filters.
- Dashboard, Project tab with all repos: todos are grouped by repo in foldable lists, and each rule
  shows its repo. Click a repo name to show only that repo. Rules for every repo say `All repos`.
- Session titles are the first real request, up to 200 characters, with a leading link moved to the
  end. Existing backups are retitled at later session starts, or all at once by `crew:backup run`.
- A repo with other local git settings, such as include files, aliases or its own filters (git-crypt,
  nbstripout), is not indexed automatically; the next chat says why. Run `codegraph init` there yourself.
  git-lfs is not affected.

### Fixed
- A config file over 64 KB is ignored with a warning, and `crew config` does not rewrite it.
- Hooks no longer fail on input that is not a JSON object.
- Windows: `crew` returns the right exit code when a path holds non-ASCII characters.

## [0.4.1] - 2026-12-29

### Added
- The installer makes the `crew` command work in any new terminal. After a Claude Code or Codex
  install it adds `~/.agents-crew/bin` to your user `Path` (Windows) or shell profile (macOS, Linux),
  and writes the launcher for Claude Code. Opt out with `--no-path` or `AGENTS_CREW_NO_PATH=1`.

### Changed
- The lead shows one triage line before non-trivial work, with the reason when it does not delegate.
  A bug with an unknown cause is always Large, and work that grows is triaged again (#1).

### Fixed
- `crew update` no longer plans or offers updates for tools that already have the latest version.

## [0.4.0] - 2026-12-29

### Added
- `crew update` also updates Claude Code, Codex, caveman and CodeGraph, only what is installed.
  New flags: `--check`, `--yes`, `--only`.
- `crew setup` (and `/agents-crew:crew-setup`, `install.mjs --setup`): checks, installs after
  you confirm, and smoke-tests caveman 5.1.0, caveman-blocks and CodeGraph 1.6.7.
- One-line install: `install.sh` (curl) and `install.ps1` (irm) run `scripts/install.mjs`,
  which installs for Claude Code, Codex and OpenCode. Also `pnpm crew:install`.
- Role `crew-designer` and command `/agents-crew:crew-design`: UI variants in one HTML mockup
  to compare before any app code changes. The orchestrator skill has the full flow.
- Todos: pending or half-finished work in their own table (`todo`). `scripts/crew-todo.mjs`
  (add, done, start, block, reopen, edit, rm, search, list), `/agents-crew:crew-todo`,
  `crew todo`, and the `crew:todo` pnpm script. Unfinished todos are never deleted;
  finished ones are deleted after 30 days. Up to 5 are shown at session start.
- Memories: rules that prevent mistakes and record how you work, in their own table
  (`memory`). `scripts/crew-memory.mjs` (add, edit, supersede, retire, restore,
  approve, rm, show, search, list),
  `/agents-crew:crew-memory`, `crew memory`, and the `crew:memory` pnpm script.
  Kinds: `preference`, `complaint`, `convention`, `gotcha`. A memory needs `--why`, `--kind`
  and a trigger. Triggers: `--always`, `--topic`, `--path`, `--role`. A memory is shown only
  when a trigger matches; importance does not decide relevance.
- Approval: a memory saved by the lead (`--source lead`) waits for the user's approval. Approve it in
  the dashboard Project tab or with `crew memory approve <id>`; `crew memory list --pending` lists
  them. Until then no agent sees it. Reject with `retire`, undo with `restore`. Memories the user
  asks for, or adds from the CLI, are active at once. Memories that already exist stay approved.
- Limits per event: session start every approved `always` memory (12 per repo at most; a 13th is
  refused), 5 todos and 4 notes; each prompt up to 6 memories (8 with importance 5) and notes up to
  3 entries in all; subagent start up to 5 role memories (8 with importance 5) plus every `always`
  memory. A prompt under 12 characters still matches memories.
- `crew db reset --include-notes` also clears todos and memories.
- Database schema v7 (`pending` column on `memory`). Old todo and memory note kinds move to their new tables on first use,
  in one transaction. If rows move, a backup is written as `crew.db.v5.bak` next to `crew.db`.

- Dashboard: Project tab with todos by urgency and the rules agents follow, grouped by when they
  apply. Mark a todo done, change its status, or remove a rule, each with undo. Removing a rule
  retires it; it is not deleted. Memories waiting for approval have their own group, with Approve
  and Reject buttons.

### Changed
- Plain `crew update` now shows a plan and asks before it updates; without a terminal it needs
  `--yes`. `crew update --only crew` updates just the plugin without a question, as before.
- `crew update` updates the Codex plugin too, when Codex has it.
- Existing users: `crew.db` moves to schema v7 on first use (see Added).
- Note kinds are now fixed to `decision`, `command` and `fact` (default `fact`).
  `crew-notes.mjs add` with an old kind still works and stores the item in its new table.
- `AGENTS_CREW_NOTES=off` turns off injection for notes, todos and memories.
- The `crew-note` command and the orchestrator skill cover the three stores.
- `crew-reviewer` reproduces blockers and says how each finding was verified. `crew-docs` has a
  shell to run validators and safe examples. `crew-tester` shows regression tests failing
  before the fix. `crew-ui` and `crew-ui-reviewer` ask for screenshots. `crew-builder` and
  `crew-architect` cover old data and rollback. `crew-debugger` returns ranked hypotheses when
  it cannot reproduce. `crew-security` separates new from pre-existing issues. `crew-idiotic`
  lists at most 15 complaints.

### Fixed
- `crew server start` reports an error when the server cannot start, for example on a taken port.

## [0.3.0] - 2026-12-19

### Added
- The lead's final dispatch table now has `Model`, `Tokens` and `Time` columns.
  The SessionStart context gives the lead a `crew-log.mjs --session <id>` line
  to read these values from the crew log for the current session.
- `crew` CLI (`scripts/crew.mjs`, commands in `scripts/cli/`): `log`, `stats`,
  `notes`, `backup`, `dashboard`, `server` (start, stop, restart, status, open),
  `db` (info, backup, vacuum, reindex, reset), `config` (get, set, unset, edit,
  path), `agents`, `update`, `version`, `help`. The old `scripts/crew-*.mjs`
  paths still work. The SessionStart hook writes a launcher to
  `~/.agents-crew/bin` (`crew`, plus `crew.cmd` on Windows) and the start-up
  summary asks you to add that folder to PATH. New command `/agents-crew:crew-cli`.
- `crew update`: on Claude Code it updates the marketplace and the plugin, then
  refreshes the launcher and every recorded OpenCode install. On Codex it prints
  the manual step. From a git checkout it says to run `git pull`.
- Custom agents: create, edit, disable and remove crew agents with `crew agents`
  or the dashboard Agents tab. They are stored in `~/.agents-crew/agents/` and
  survive plugin updates. Edited plugin agents become overrides that `reset`
  restores. Claude Code copies user agents to `~/.claude/agents/`; OpenCode
  installs them on the next install or update.
- Dashboard Agents tab. Agent edits use write endpoints protected by a
  per-server token, Origin and Sec-Fetch-Site checks, and a 64 KB JSON limit.
- Database admin: `crew db` reindexes from the JSONL log, backs up, vacuums and
  resets the index. Notes are kept unless you ask otherwise, and a backup is
  made first.
- CodeGraph auto-index: the SessionStart hook indexes a git repo in the
  background (`codegraph init` when there is no index, `codegraph sync` when
  there is). Set `AGENTS_CREW_CODEGRAPH_AUTO=off` to turn it off.

### Fixed
- Caveman Blocks PATH hint: the status summary tells you to add `~/.caveman/bin`
  to PATH when the binary is not found there.
- Windows: the launcher and tools are found on PATH using PATHEXT, so a bash shim
  without an extension is not picked up by mistake.

- Session backups: transcripts are copied as brotli files to
  `<log dir>/backups/<YYYY-MM>/<session_id>.jsonl.br` with an `index.json`.
  SessionEnd backs up the chat; SessionStart backs up a resumed chat and
  catches up on up to 5 changed transcripts of the same project in about
  150 ms. Retention by `backup.keep_days` (90) and `backup.max_mb` (500);
  `AGENTS_CREW_BACKUP=off` disables it. Only `*.jsonl` files in the folder of
  the `transcript_path` the host sends are read. `scripts/lib/backup.mjs`,
  `pnpm crew:backup` (list, run, show, prune), a `[on] backups N (X MB)` item in
  the status summary and `test/backup.test.mjs`.
- Dashboard Sessions tab: search the backed up chats and read them (text only;
  tool calls and thinking collapsed), download the raw JSONL.
  `/api/backups`, `/api/backup`, `/api/backup.jsonl`; backups above 50 MB are refused (413).
- Context notes (repo and global) injected at session start (about 400 tokens),
  `pnpm crew:notes`, `/crew-note` and a `note` table in the stats database;
  the lead adds and removes notes by itself. `AGENTS_CREW_NOTES=off` disables it.
- Dashboard Data tab: read-only browser of the stats tables with search,
  sorting, paging and CSV export (formula-injection safe).
- `ui-styles`: observability console style (LLM-ops and tracing UIs).
- Cost in USD, token breakdown (input, output, cache read and write), savings
  versus all-opus, and retry and escalation chains in `crew:stats` and the dashboard.
- Optional spend budgets (`budget.session_usd`, `daily_usd`, `warn_at`):
  `dispatch-gate` warns, never denies; the dashboard shows a budget bar.
- Route and model overrides in `~/.agents-crew/config.json` and
  `.agents-crew.json`; commands `/crew-stats`, `/crew-dashboard`, `/crew-config`.

- A dispatch whose agent never started no longer shows as running: SubagentStart
  logs a start event and the dashboard shows "not started".

## [0.2.0] - 2026-12-19

### Added
- Roles `crew-ui` (builds UI), `crew-ui-reviewer` (audits UI) and `crew-idiotic`
  (never-satisfied client critique), with routes in `routing.md`.
- `ui-styles` skill: popular UI styles and design-system tokens with CSS recipes.
  `crew-ui` loads it and must compute contrast ratios.
- Toolkit detection (CodeGraph, Caveman, Caveman Blocks) in SessionStart and a
  new SubagentStart hook. It never installs or initialises anything.
- Startup status summary (`AGENTS_CREW_STATUS=off` hides it).
- SQLite index of the activity log (`scripts/lib/crew-db.mjs`, Node 22.13+),
  `pnpm crew:stats` CLI and `pnpm crew:ui` read-only dashboard on 127.0.0.1.
- Dashboard starts with the first chat and stops after the last, using per-chat
  leases (2 h TTL), a `server.json` heartbeat and a busy-port marker.
  `AGENTS_CREW_UI=off` disables it; `AGENTS_CREW_UI_PORT` sets the port.
- `node:test` suites (`pnpm test`, `test:fast`, `test:lifecycle`) and a CI
  matrix on Ubuntu and Windows with Node 18, 22 and 24.
- Validator checks that docs match `agents/`: every role in the README roles
  table and in `routing.md`, role counts in docs and manifests equal the agent
  count, and role names in manifest descriptions exist.
- This changelog, and a fuller README file map.

### Changed
- `crew-orchestrator` skill covers all twelve roles and adds a "pick X over Y"
  guide for the read-only reviewers and scout.
- Manifest descriptions list roles instead of stating a count.
- `roleOf` matches only roles that exist in `agents/` (no longer hijacks
  `caveman:cavecrew-*`).
- `dispatch-gate` validates model and effort values and names the default route
  in the deny reason.
- `bg-guard` ignores quoted text (no false positive on a quoted detached-command
  string).
- `user-prompt` opt-out is an explicit `/solo`, `solo:` or `no crew:` prefix;
  short questions are not nagged.
- Scout, debugger, reviewer and security use `codegraph explore` when a
  `.codegraph/` index exists; tester wraps noisy runs in `caveman shrink`.

### Fixed
- Codex `longDescription` said "nine crew roles" while 12 exist.

## [0.1.x]

### Added
- Orchestration plugin: lead orchestrator skill, nine crew roles, routing
  table, commands, and Claude Code, Codex and OpenCode support.
- Visible crew activity: chat notices and a local JSONL log.
- Web search routing rules.
- Guard against background processes left running by crew roles.
- Full role roster injected at session start.

### Changed
- Plugin prompts compressed caveman-style.
