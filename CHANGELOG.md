# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
