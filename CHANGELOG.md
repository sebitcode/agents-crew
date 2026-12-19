# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/).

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
