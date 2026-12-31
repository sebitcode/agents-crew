# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/).

## [0.10.0] - 2026-12-30

### Added
- A second SessionStart hook, `scripts/hooks/session-data.mjs`, adds the stored memories, todos and context
  notes in a text of its own. Claude Code limits each hook output, so these no longer share their room with
  the protocol, roles and rules. Codex may ask you to trust the plugin's hooks again.
- A Notes view in the dashboard Project tab. It is read-only.
- Chats also lists chats with crew work and no saved copy.
- New dashboard API reads: `/api/projects`, `/api/chats`, `/api/notes`, `project=`, and `counts=1` on
  `/api/project` and `/api/findings`.

### Changed
- The dashboard has three places instead of nine tabs: Project, Chats and Crew, with one repo selector in
  the header. Project starts with Needs you: rules and memories to approve, serious open findings and open
  todos, with their buttons. Its other sections start closed. Assets is now Files, Sessions is Chats,
  Context is What a new chat gets and Data is Raw tables. A chat shows Conversation, Log, Crew work and
  Received.
- Linked git worktrees and subfolders of one repo count as one project in the dashboard, so totals per repo
  can differ from 0.9.0.
- Approving in the dashboard ignores a press just after the list changed.
- The dashboard does not read folders that a link takes to another machine.
- More loads at the start of a chat. Todos: 10 (was 5). Session and always memories: 20 and 3,600
  characters (was 12 and 2,400). Context notes: 12 notes and 4,000 characters (was 4 and 2,400). Active
  rules per project: 15 (was 10). With many rules, the role descriptions get shorter.
- A subagent with many rules and memories gets the last memories left out and named by id, so that its text
  stays under 9,500 characters.

### Fixed
- A prompt no longer misses a matching note because the notes already shown at session start filled the
  search limit.
- A repo that has only notes shows in the dashboard. Todos, memories and notes saved in a linked worktree
  load only in chats there, although the dashboard counts the worktree as its repo.
- The crew panel reads the same data folder as the hooks when `AGENTS_CREW_LOG_DIR` is one they refuse.
- The crew panel also finds `caveman-blocks` on `PATH`.
- The crew panel says which Status shows a finding after Accept risk or False positive.

## [0.9.0] - 2026-12-30

### Added
- Assets tab in the dashboard: the images, videos, audio files and texts (`md`, `txt`, `json`, `csv`) of a
  git repo that the dashboard knows. Filter by type and folder, search, sort, full-size view, Copy path,
  Copy `@path` and Open folder. It is read-only, follows `.gitignore`, lists the first 5,000 files and
  counts, but does not show, files that look like secrets and files with a hard link. The secret check
  goes by name and is a best effort, not a safe list. It needs the dashboard token. Only a git repo is read,
  never a home folder or drive. A file that git ignores is not listed, but opens by its exact path.
- Crew panel IMAGES section: the images of this chat, newest first. It is closed by default. View opens
  one at full size in the dashboard, for terminals that cannot show images. An image of the chat's own
  repo opens without setup, also when the dashboard does not know the repo yet.
- `crew assets chat` lists the images of a chat. `crew assets open` opens one image of a repo or a chat
  in the dashboard.
- Findings store for every auditing role, not only security. Each finding has a `category`: `CWE-<n>`
  for security, or `bug`, `ui`, `a11y`, `performance`, `quality`, `docs` or `test`. A finding with no
  category counts as security. Each finding has a `kind` (`security` or its category).
- `crew findings list --kind <kind>`. It combines with `--status` and `--all`.
- Who saves and who retests: `crew-hacker` and `crew-security` save vulnerabilities (`crew-hacker`
  retests). `crew-reviewer`, `crew-debugger` and `crew-tester` save bugs and test gaps (`crew-tester`
  retests). `crew-ui-reviewer`, `crew-legend` and `crew-pedant` retest their own findings. If the
  retesting role made the fix, a new `crew-reviewer` retests. A security weakness found by any role
  is saved with its CWE and retested by `crew-hacker`.
- The lead saves only defects still unfixed when a task ends. It saves `low` ones only when you asked
  for an audit.
- Learn, a button in the crew panel. The lead reviews the chat, closes or updates stale todos and notes,
  and saves what it learned. It saves at most 5 new rows, or 10 in a new project, and zero is fine. It
  never starts on its own, and the button is highlighted when the context is large or after 4 finished
  crew runs. Notes, todos and findings are saved at once. Memories and rules wait for your approval.
  Learn never changes an approved memory or a rule. It names the ones that look stale. In a new project,
  what comes from README, AGENTS.md and commit subjects is only a pending memory.
- `TO APPROVE N` in NEEDS YOU: the whole text of each memory or rule, with Approve and Discard. Approve all
  when every one is shown.
- Approve, Discard and Undo in the crew panel start the local dashboard server if it is off. No browser opens.
- Codex and OpenCode: ask in chat, "learn from this session", and approve in the dashboard Project tab.
- Ask in the chat to open the dashboard, or to approve or edit there: the lead runs `crew server open`.
  You press the buttons. `/agents-crew:crew-dashboard` offers it too.
- Refresh in the dashboard also reloads the Agents tab.
- A dashboard page opened without the key says that it is read-only and how to get the key.
- After a plugin update, an open dashboard page asks you to reload it.

### Changed
- Without a terminal (an agent shell), `crew memory add` and `edit` with no `--source` now count as
  `--source lead`, as does `crew notes add` for a kind saved as a memory: a new memory waits for your
  approval and approved text cannot be rewritten. In a terminal the default is still `user`.
  `/agents-crew:crew-memory` and `/agents-crew:crew-note` add `--source user` to what you type.
- `crew memory restore` needs your own terminal. Use Undo in the panel or dashboard right after a discard;
  else `crew memory restore <id>` in your own terminal.
- The approval check (`rev`) also covers a memory's kind and importance.
- Braille blank and other blank-looking characters are refused, as invisible characters are.
- `crew server start --auto`: the server closes with the last chat; with no live chat it stays manual.
  A server that the crew panel starts now closes with the last chat.
- The crew panel has an Undo for the last discarded memory. A discarded rule is under Off in the dashboard,
  where "Turn on" makes it active.
- `crew memory approve` needs your own terminal, as rules do. It is refused in agent shells and in
  `/agents-crew:crew-memory`. Approve in the crew panel, the dashboard Project tab or your terminal.
- In the crew panel, the agent history is part of the Crew DB row, and Bg guard has a row only when it is off.
- The dashboard Findings tab filters by kind. Open security findings are counted separately.
- The crew panel shows "N serious security" (red) and "M serious non-security".
- Existing findings have a CWE or no category, so they stay security. No database migration.
- `crew memory rm` of an approved memory needs your own terminal, as `approve` does. It removes it for
  good; `retire` stays free, because `restore` undoes it. An agent can still remove a pending memory.
- On Node older than 22.13, a command that writes to `crew.db` (rules, todos, memories, notes, ideas,
  findings) now ends with exit code 1. A command that only reads ends with 0, as before.
- `/agents-crew:crew-roles` shows the routes in use and your own agents, not the default table.
- The injected text says that a host without a subagent tool, such as Codex, runs the same steps in its
  own thread.
- `/agents-crew:crew-cli` asks before it adds `--yes` to any command, not only `db reset`.
- A warning at chat start that names a terminal command also says that you can ask in the chat.

### Fixed
- The crew panel runs `crew` from the plugin's own folder, so a program planted in a repo cannot start.
- One failed read no longer empties the crew panel.
- In the crew panel, "False positive" on a finding works after you pressed "Accept risk".
- The one-line installer no longer stops the Codex upgrade when the marketplace is already there.
- OpenCode: the installed commands, skills and agents name commands `/agents-crew/<id>`, not
  `/agents-crew:<id>`.
- "Dashboard: not started" no longer says that only a Claude Code chat starts it.

## [0.8.0] - 2026-12-30

### Added
- Crew panel in Claude Code 2.1.287 or newer: `/crew-panel`, and a band above the prompt while something
  runs or waits for you. It shows agents, approvals, findings, todos, rules, memories, notes and tools,
  with buttons to act on them. Set `AGENTS_CREW_PANEL=off` to turn it off. Not tested in older versions.
- `crew-hacker` role: attacks your own project, proves each weakness with a safe reproduction and
  retests stored findings.
- Security findings store, with `crew findings` and `/agents-crew:crew-findings`. Accepting a risk,
  marking a false positive and removing need your own terminal.
- The session start hook runs `caveman-blocks init` once per checkout in a git repo without
  `.blocks`. It creates or edits `AGENTS.md`, edits `CLAUDE.md` and `GEMINI.md` if present,
  commits nothing and lists the files. Set `AGENTS_CREW_BLOCKS_AUTO=off` to turn it off.
- Every crew agent ends its report with `Blocked:`: what it could not do as told. The lead must act on
  it. The line is asked for by the `SubagentStart` hook, so only where hooks run (not OpenCode or Codex,
  which has no crew subagents).
- Dashboard **Findings** tab: read the findings, set their status and remove them. It needs the editing
  key even to read.
- The lead adds a check for every fault that escaped, and has the whole project audited before a release.
- `pnpm validate` fails when an agent has no way to use CodeGraph.

### Changed
- Codex reads its own hooks file, `hooks/codex-hooks.json`, because it refuses a file that names the panel.
  The hooks are the same. Not tested in a real Codex.
- `crew db reset --include-notes` needs your own terminal, also with `--yes`.
- `crew-pedant` reports every correction it finds, not only 15, and says what it did not cover.
- `crew-architect` lists every real risk, not only 5.
- `crew-architect`, `crew-dreamer` and `crew-researcher` can use CodeGraph in Claude Code. They have no
  shell, so they could not run `codegraph explore`. Without CodeGraph they work as before.
- `--file` of `crew ideas` and `crew findings` refuses network paths and links.

### Security
- `crew server open` no longer puts the dashboard editing key in the link: the link holds a code that
  works once, for 60 seconds. Before, other accounts on Linux and macOS could read the key from the
  process list. An account that reads the list can still use the code first; your page then says the
  link was already used.
- `crew server open` never opens a page it cannot verify, never kills a process, and restarts an older
  server by itself.
- The OpenCode installer no longer deletes or writes through links. Before, a linked `skills/`,
  `agents/` or `commands/` folder, a linked `agents-crew/` inside them or a linked agent file could
  make install or uninstall delete or overwrite files elsewhere. It now refuses a linked folder before
  it changes anything, and replaces a linked agent file. A project's `.opencode` must not be a link;
  the global config folder may be one.
- A repo's `.agents-crew.json` could shorten `backup.keep_days` or `max_mb` and delete the backups of
  other projects. These now come only from your own `config.json`. If you set a longer `keep_days` in
  a repo file, move it there BEFORE you update: older backups are pruned at 90 days by default.
- Control characters in repo names no longer reach the status or the context.

### Fixed
- A `config.json` that cannot be used, or an invalid `keep_days` or `max_mb`, no longer prunes backups
  with the default limits. A BOM in a config file is accepted.
- A missing backup index is rebuilt from the stored files. After a rebuild nothing is pruned in that run.
- The OpenCode installer no longer deletes a folder of its own name that holds a `.git` entry.
- A repo file can no longer raise your budget or change the prices of the budget check.
- The dashboard takes prices from your own config, not from the folder the server started in.
- Crew agents are told to use only tools they have. Roles without a shell got shell commands.
- Chat start now warns when the launcher, the agent sync, a backup or CodeGraph indexing failed. These
  failures were silent.
- A dashboard that fails to start leaves its error in `dashboard/server-stderr.log`, and `crew dashboard` names it.
- `crew dashboard --help` prints usage.
- OpenCode: 13 commands (`crew-cli`, `crew-todo`, `crew-memory` and others) kept `${CLAUDE_PLUGIN_ROOT}`
  and ended in "only available in Claude Code". The installer now writes the path of the scripts into
  them. Run the installer again to get it. If you move or delete the folder they point at, install
  again.
- Command `argument-hint` values that are not valid YAML are now quoted, and `pnpm validate`
  catches them.
- `crew init` also checks `CLAUDE.md` and `GEMINI.md`, which `caveman-blocks init` edits, and says so.
- A link in the repo is never resolved to check it (a link to a network host could be contacted).
- Chat start no longer follows a linked `.agents-crew.json` or `.git`. A linked `.agents-crew.json` is
  now ignored with a warning, and a repo with a linked `.git` is not indexed automatically. The same goes
  for a linked `codegraph.json`, a nested linked `.git`, and a `.git` file that names another machine.
  `CLAUDE.md` and `GEMINI.md` may only link to an instruction file beside them; a linked
  `AGENTS.md` is refused. A linked `.blocks` or `.codegraph` counts as absent at chat start.
- The dashboard shows a repo's own budget when that repo is chosen; it never did.
- "Download CSV" always starts at the first row; from later pages it left out the earlier ones.
- The dashboard says when backups are off, not that none were saved yet.
- With OpenCode only, a `crew update` that ends in "needs action" now says to run the installer again.
  The installer's setup hint no longer tells OpenCode users to start a Claude Code or Codex chat.
- `crew-orchestrator` says how to reach the crew stores when no session start line gives the command,
  as in OpenCode, and to say so when nothing was saved.
- The Codex plugin description no longer promises subagents or cheaper models.
- `ui-styles` recipes: neumorphism border and dark SaaS control border now reach 3:1, neumorphism has a
  focus ring, and Liquid Glass, glassmorphism and Y2K chrome text have solid fallbacks.
- A damaged backup index is rebuilt: older backups no longer drop out of it.
- A damaged `agents.json` no longer re-enables disabled agents in the Claude Code copies or an OpenCode
  install, and chat start warns that agents you disabled can run until you fix it.
- Agent files with a mistake are named instead of vanishing.
- Transcripts too large to back up are reported once.
- `crew dashboard` page: session dispatches say "200 of N", sync errors are shown, and Context shows an
  error when the roles cannot load.
- A damaged record of OpenCode install targets is kept aside with a warning, instead of being
  overwritten.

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
