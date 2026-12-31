# Agents Crew

Agents Crew turns your main agent into a **lead orchestrator**. The lead
triages each request, plans it, and sends every subtask to a crew role on the
cheapest model tier and reasoning effort that can do the job well. Then it
checks the results and reports.

Works in Claude Code, OpenAI Codex and OpenCode.

## Install

macOS, Linux and Git Bash:

```bash
curl -fsSL https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.sh | bash
```

Windows (PowerShell 5.1 or 7):

```powershell
irm https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.ps1 | iex
```

You need Node.js 18+ on `PATH`. No admin rights.
The script downloads this repository to a temporary folder, runs
`scripts/install.mjs` and deletes the folder. The installer handles every tool it finds:

- **Claude Code**: adds the marketplace and installs the plugin, or updates it if already installed.
- **Codex**: adds the marketplace and installs the plugin. Restart Codex and trust the plugin's hooks when it asks.
- **OpenCode**: copies skills, agents and commands into `$XDG_CONFIG_HOME/opencode` (default
  `~/.config/opencode`) and records the target in `~/.agents-crew/opencode-installs.json`. Each install
  replaces the `agents-crew/` folders there, so keep your own files elsewhere (custom agents go in
  `~/.agents-crew/agents/`). The commands run scripts from a folder on your machine: after the one-line
  installer, a copy of the plugin in `agents-crew/` in that folder (see [OpenCode](#opencode)). To
  update these files, run the installer again.

Restart open chats afterwards.

After a Claude Code or Codex install, the installer also sets up the `crew` command, so it works in
any new terminal:

- It adds `~/.agents-crew/bin` to your `PATH`. On Windows this is your user `Path` only, never the
  system one. On macOS and Linux it appends a marked block to your shell profile: `~/.zshrc`,
  `~/.bashrc` (on macOS also your bash login file), a file in fish `conf.d`, or `~/.profile`
  (sh, dash, ksh, ash). With another shell, or when `~/.zshenv` sets `ZDOTDIR`, it changes
  nothing and tells you what to add.
- For Claude Code it writes the `crew` launcher at once. With Codex only, your first new chat writes it.
- OpenCode alone gets no launcher and no `PATH` change.

Open a new terminal afterwards. On Windows, you may need to close the whole terminal app first.
Use `--no-path` or `AGENTS_CREW_NO_PATH=1` to keep your `PATH` as it is.

Options: `--only claude,codex,opencode`, `--setup` (see [crew setup](#crew-setup)), `--no-path`, `--dry-run` (prints the steps, changes nothing), `--help`.

```bash
curl -fsSL https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.sh | bash -s -- --only claude
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.ps1))) --only claude
```

`AGENTS_CREW_REF` picks a branch or tag for the installer and the OpenCode files only; Claude Code
and Codex always install the default branch. Set it on the shell that runs the script:
`curl -fsSL <url> | AGENTS_CREW_REF=x bash`, or `$env:AGENTS_CREW_REF = 'x'` in PowerShell.

For automation in PowerShell, keep the exit code: `irm <url> | iex; exit $LASTEXITCODE`.

To read the script before you run it, open [install.sh](./install.sh) or
[install.ps1](./install.ps1), or download it into a new temporary folder first:

```bash
dir=$(mktemp -d)
curl -fsSL https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.sh -o "$dir/install.sh"
less "$dir/install.sh"
bash "$dir/install.sh"
```

```powershell
$dir = New-Item -ItemType Directory (Join-Path $env:TEMP ([Guid]::NewGuid()))
irm https://raw.githubusercontent.com/sebitcode/agents-crew/main/install.ps1 -OutFile "$dir\install.ps1"
notepad "$dir\install.ps1"   # close it, then:
powershell -ExecutionPolicy Bypass -File "$dir\install.ps1"
```

Uninstall:

- Claude Code: `claude plugin uninstall agents-crew@agents-crew-marketplace`
- Codex: `codex plugin remove agents-crew@agents-crew-marketplace`
- OpenCode: after the one-line installer, `node ~/.config/opencode/agents-crew/scripts/install-opencode.mjs --uninstall --global`
  (use your `$XDG_CONFIG_HOME` if you set it); from a clone, `pnpm opencode:uninstall --global`, see [OpenCode](#opencode).
  In PowerShell: `node "$HOME\.config\opencode\agents-crew\scripts\install-opencode.mjs" --uninstall --global`
- `PATH` entry: on Windows, remove `.agents-crew\bin` from your user `Path` (Start > "Edit environment
  variables for your account"). On macOS and Linux, delete the lines from `# >>> agents-crew PATH >>>`
  to `# <<< agents-crew PATH <<<` in your shell profile (with fish, delete `conf.d/agents-crew.fish`).
- Your own crew agents: Claude Code keeps the copies in `~/.claude/agents/` (`$CLAUDE_CONFIG_DIR/agents`
  if set) after the uninstall. To remove them, delete the files there that have the same names as those
  in `~/.agents-crew/agents/`.
- Your data: no uninstall removes `~/.agents-crew`. It holds `crew.db` (notes, todos, memories, rules,
  ideas, findings), the saved chats in `backups/`, copies of the database in `db-backups/`, the log, your
  config and your agents. To delete it for good, stop the dashboard first (`crew server stop`), then run
  `rm -rf ~/.agents-crew`, or in PowerShell `Remove-Item -Recurse -Force "$HOME\.agents-crew"`. If you set
  `AGENTS_CREW_LOG_DIR`, the database, the saved chats and the log are in that folder.

Manual steps: [Claude Code](#claude-code), [Codex](#codex), [OpenCode](#opencode).

## crew setup

Installs and checks the optional companion tools: caveman, caveman-blocks and CodeGraph, plus the
Python that caveman-blocks needs.

```bash
crew setup            # check, show the plan, ask [y/N], install, check again
crew setup --check    # checks only
```

From a clone use `pnpm crew:setup`. In Claude Code: `/agents-crew:crew-setup`. With the one-line
installer add `--setup` (`curl -fsSL <url> | bash -s -- --setup`); the flag is your consent, it does
not ask again.

Options: `--yes` (do not ask), `--dry-run` (checks and plan), `--only caveman,blocks,python,codegraph`.
Without a terminal and without `--yes` nothing is installed.

- **It changes agent settings.** caveman and CodeGraph add hooks, MCP servers and permissions.
- **caveman** 5.1.0: `pnpm add -g @caveman-ai/cli@5.1.0`, then `caveman setup --yes`. Needs
  [pnpm](https://pnpm.io/installation) and Node.js 22.13+. If pnpm has no global bin folder, run
  `pnpm setup`, open a new terminal and try again.
- **caveman-blocks** comes with caveman. If only blocks is missing, `caveman setup --yes` can turn
  modules you turned off back on, so it runs only when you confirm it (or `--yes --only blocks`).
  Its blocks need Python 3.10+. Start them per repo with [`crew init`](#crew-init).
- **Python** 3.10+ is checked when caveman-blocks is there or is being installed (or with
  `--only python`), the way caveman-blocks looks for it: the first `python3` on `PATH`, and only if
  there is none, `python`. A check never installs anything, and ignores an active venv
  (`VIRTUAL_ENV`). If Python is missing, too old or shadowed, crew shows the plan and asks:
  - Windows, `shadowed` (the Python Install Manager's `python3` exists, but a broken or old one comes
    first, often the Microsoft Store alias): `%LOCALAPPDATA%\Python\bin` is moved to the front of your
    user `Path`. The system `Path` is never changed.
  - Windows, otherwise: `winget install --id Python.PythonInstallManager -e --source winget` (skipped
    if `pymanager` is there; it accepts the winget agreements), `pymanager install --yes 3`, then the
    same `Path` change if needed.
  - macOS with [Homebrew](https://brew.sh): `brew install python`. If Homebrew already has a good
    `python3` that is not first, the row says to put its folder first on `PATH`.
  - Anything else: nothing is installed and the row says `needs action`. crew never uses `sudo`.

  A folder that goes first on your user `Path` is used by other programs too. After a `Path` change,
  open a new terminal and restart your agents; an old terminal shows Python as `ok`, `already fixed`, and caveman-blocks
  asks for a new terminal.
  `AGENTS_CREW_NO_PATH=1` (or `--no-path` of the installer) keeps your `Path` as it is: the row then
  says `needs action` and which folder to put first. The same happens when the system `Path` has an
  old or broken `python3`, or when `LOCALAPPDATA` is not the usual folder.
- **CodeGraph** 1.6.7: its official install script, then `codegraph install --yes`, which also writes
  `~/.claude/CLAUDE.md`. The pinned SHA-256 covers that script only: the bundle it downloads from
  GitHub Releases is not verified by us.

Each tool is smoke-tested in a temporary folder, never in your repo; the checks also store one small
test record in caveman's local recovery store. A caveman that was never set up is `unconfigured`:
only `caveman setup --yes` runs, with no upgrade. States: `ok`, `unconfigured`, `limited` (works
partly, see the note), `missing`, `broken`, `skipped`; for Python also `shadowed`, `too old` and
`needs action`. Healthy tools are never upgraded or downgraded; broken ones are reported with a fix,
not reinstalled (Python is the exception, see above). The exit code is 0 only when every
selected tool is `ok` or `limited` (`--dry-run` exits 0 after the plan).

## crew init

`crew setup` prepares the machine; `crew init` prepares one git repo for the tools above. Run it
anywhere inside the repo:

```bash
crew init            # show the table, ask [y/N], run the missing steps
crew init --check    # the table only
```

| Step | Runs | Result |
|------|------|--------|
| `codegraph` | `codegraph init --yes --local-only` | `.codegraph/`, local and not in git; later chats keep it synced |
| `blocks` | `caveman-blocks init` | `.blocks/`, `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`: commit them |
| `config` | writes `{}` | `.agents-crew.json`, only with `--with-config` or `--only config`; commit it |

Each step has a status:

| Status | Meaning |
|--------|---------|
| `ready` | Already set up; left alone |
| `missing` | Not set up yet; `crew init` runs it |
| `incomplete` | A `crew init` run did not finish the CodeGraph index; it is built again |
| `in progress` | Another `crew init` or a chat's start-up hook is indexing now; nothing to run |
| `skipped` | The tool is not installed; run `crew setup` |
| `refused` | Something in the repo is unsafe: a link, a git repository inside `.codegraph`, or a local git setting that could run a program. The message names it |

`ready` with "came with the repo, review it" means the files are tracked by git, or `crew` did not
build that index. `refused` exits 1, also with `--check`.

`crew` only runs CodeGraph in a repo whose own git settings are known to be harmless. A repo with other
local settings (include files, aliases, custom filters or merge drivers) is not indexed automatically;
if the repo is yours, run `codegraph init` yourself. A folder that arrives with its own `.git` (an
unpacked archive, a copy, a shared drive) is only partly covered: do not index one you do not trust.

It never commits or stages anything. It shows the commands before it asks, and lists the files to
commit at the end; files touched by a failed step are listed apart, so you can check them first.
`blocks` edits an existing `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`, and an existing `.agents-crew.json` is never overwritten.
Change settings with `crew config set <key> <value> --repo`.

Options: `--yes` (do not ask), `--dry-run` (table and commands), `--with-config`,
`--only codegraph,blocks,config`. Without a terminal and without `--yes` nothing changes.

Exit code 1: a step failed, no tool was installed so nothing was set up, a tool named in `--only` is
not installed, you said no, there is no terminal and no `--yes`, or the folder is not a git repo (the
home folder and filesystem roots are refused). `--check` exits 0 whatever the table shows, except for
a missing `--only` tool, a `refused` step or an unusable folder. In Claude Code: `/agents-crew:crew-init`.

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
| `crew-legend`     | Simplest, most efficient code for hard or performance-critical work; reviews or builds | deep / high | Only listed files (none in review mode) |
| `crew-designer`   | Designs UI variants in a mockup to compare | deep / high (balanced / medium to refine) | Mockup file only |
| `crew-ui`         | Builds and polishes UI, accessibility   | balanced / medium     | Only listed files |
| `crew-ui-reviewer` | Analyses UI, recommends changes        | balanced / high       | No             |
| `crew-dreamer`    | Bold, original ideas, even beyond logic  | deep / high         | No             |
| `crew-pedant`     | Know-it-all nitpicker, usually right     | balanced / medium   | No             |
| `crew-tester`     | Writes and runs tests                   | balanced / medium     | Test files only |
| `crew-debugger`   | Finds the root cause of bugs            | deep / high           | Temporary only  |
| `crew-reviewer`   | Reviews the diff                        | balanced / high       | No             |
| `crew-security`   | Security audit of the change            | deep / high           | No             |
| `crew-hacker`     | Attacks your own project and proves each weakness; retests [findings](#findings) | deep / high (balanced / medium to retest) | Temporary copy only |
| `crew-docs`       | README, changelog, docstrings           | fast / low            | Docs only      |

UI work with an open direction starts with `crew-designer`: it makes one HTML mockup with
three variants, the lead shows it to you (as a private artifact where the host supports it,
else as a local file), and `crew-ui` builds only the one you pick. Start it with
`/agents-crew:crew-design <screen or idea>`, or just ask for a design.

Tiers map to models per platform. In Claude Code: `fast` = Haiku,
`balanced` = Sonnet, `deep` = Opus, `frontier` = the top model (last resort).
To change routes or models, use the files in [Configuration](#configuration): an update replaces any edit
made inside the plugin.

## Contents

- `skills/crew-orchestrator/` — the orchestration protocol, routing table and
  model mapping. Loaded on every platform.
- `skills/ui-styles/` — catalogue of popular UI styles and design-system
  tokens with CSS recipes; `crew-ui` loads it. Loaded on every platform.
- `skills/simple-code/` — how to write simple, idiomatic, efficient code, with
  references for TypeScript/JavaScript, Python, Go, Rust, Java and C#;
  `crew-legend` and `crew-builder` load it. Loaded on every platform.
- `agents/crew-*.md` — one file per role (Claude Code; converted for OpenCode).
- `commands/` — `crew` (run a task with the crew), `crew-plan` (show the
  dispatch plan only), `crew-roles` (list roles), `crew-log` (what the crew did), `crew-stats` (stats),
  `crew-dashboard` (dashboard URL, open it), `crew-config` (effective routes),
  `crew-setup` (companion tools), `crew-init` (set up the current repo),
  `crew-note` (context notes), `crew-todo` (todos), `crew-memory` (memories), `crew-rules` (rules), `crew-ideas` (ideas),
  `crew-design` (design UI variants before building), `crew-cli` (run the `crew` CLI), `crew-findings` (findings).
- `scripts/crew.mjs` — the `crew` CLI; subcommands live in `scripts/cli/`. See [crew CLI](#crew-cli).
- `scripts/crew-log.mjs` — summarises the activity log.
- `scripts/crew-config.mjs` — prints the effective routes and config files.
- `scripts/crew-stats.mjs` — stats CLI (tables by role and model) over the SQLite index.
- `scripts/crew-notes.mjs` — context notes CLI (add, rm, edit, search, categories, list, prune).
- `scripts/crew-todo.mjs` — todos CLI (add, done, start, block, reopen, edit, rm, search, list).
- `scripts/crew-memory.mjs` — memories CLI (add, edit, supersede, retire, restore, approve, rm, show, search, list).
- `scripts/crew-rules.mjs` — rules CLI (add, list, show, edit, approve, off, rm).
- `scripts/crew-ideas.mjs` — ideas CLI (list, show, names, brief, save, opine, status, rm); library in
  `scripts/lib/ideas.mjs`.
- `scripts/crew-findings.mjs` — findings CLI (list, show, save, status, rm); library in
  `scripts/lib/findings.mjs`.
- `scripts/lib/notes.mjs`, `scripts/lib/todos.mjs`, `scripts/lib/memories.mjs` — the three stores.
- `scripts/crew-backup.mjs` — session backup CLI (list, run, show, prune); library in `scripts/lib/backup.mjs`.
- `scripts/lib/` — shared code, including `crew-db.mjs` (SQLite index of the log).
- `scripts/dashboard/` — local dashboard server, UI and auto start/stop lifecycle.
- `hooks/hooks.json` (Claude Code) and `hooks/codex-hooks.json` (Codex) — the same optional hooks, which
  make the lead orchestrate by default.
- `hooks/register.tsx`, `types/` — the crew panel. See [Crew panel](#crew-panel-claude-code).
- `scripts/hooks/` — hook scripts; `session-data.mjs` adds the stored memories, todos and notes to a new chat,
  `session-end.mjs` releases the dashboard lease and backs up the transcript, `subagent-start.mjs` tells crew
  roles which tools to use.
- `.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/` — manifests and marketplaces.
- `install.sh`, `install.ps1` — one-line install shims; they run `scripts/install.mjs`. See [Install](#install).
- `scripts/install.mjs` — installer for Claude Code, Codex and OpenCode (`pnpm crew:install`).
- `scripts/install-opencode.mjs` — installer for OpenCode.
- `scripts/validate.mjs` — `pnpm validate`: checks manifests, versions and docs against `agents/`.
- `test/` — `node:test` suites (`pnpm test`).
- `.github/workflows/ci.yml` — CI matrix on Ubuntu and Windows. macOS is not covered by CI.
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

The `crew` CLI runs wherever Node.js 18+ runs. The launcher that puts `crew` on
PATH comes from the SessionStart hook, so it needs hooks. Without hooks, run
`node <plugin-folder>/scripts/crew.mjs` instead.

## Forcing orchestration (hooks)

The hooks inject the protocol and the full role roster at the start of every
chat, resume, `/clear` and compaction: each role with what it does, when to use
it, its default tier and effort, and whether it edits files, plus the tier to
model mapping (about 2,000 tokens). The roster is built at run time from
`agents/*.md` and the skill's `routing.md` and `platforms.md`, so it always
matches them. A second `SessionStart` hook adds your stored memories, todos and notes: the host limits each
hook output to 10,000 characters, so the two have their own room (see
[Limits per event](#limits-per-event)). A short reminder is also added on each prompt, so the lead keeps
delegating after long sessions. In Claude Code a
`PreToolUse` gate blocks any crew dispatch whose `model` or `effort` is
missing or not a valid value, so every specialist runs on a deliberate route. The hooks are optional: without them, the
skill still triggers from its description and from the commands.

- Skip the crew for one prompt: start it with `/solo`, `solo:` or `no crew:`. Short questions (under 80 characters, ending in `?`), prompts under 12 characters and slash commands get no reminder either.
- Turn the crew protocol off: set the environment variable `AGENTS_CREW_MODE=off`. It also hides the
  [crew panel](#crew-panel-claude-code). It stops the
  context the hooks inject (protocol, roster, rules, memories, notes, the per-prompt reminder and the
  tool notes for subagents), the gate's `model` and `effort` check, the automatic dashboard start and
  the Caveman Blocks auto-init. It does not turn every hook off. These keep running:

  | Still runs | Turn it off with |
  |------------|------------------|
  | [Background process guard](#background-process-guard-claude-code) | `AGENTS_CREW_BG_GUARD=off` |
  | Activity log (dispatch notices still show) | `AGENTS_CREW_LOG=off` |
  | [Session backups](#session-backups) | `AGENTS_CREW_BACKUP=off` |
  | CodeGraph auto-index | `AGENTS_CREW_CODEGRAPH_AUTO=off` |
  | Status summary at session start | `AGENTS_CREW_STATUS=off` |
  | `crew` launcher and [user agent](#custom-agents) sync | no variable |
  | Gate denial of roles you disabled or replaced | no variable |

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
  non-code files and anything CodeGraph misses.

  `crew-architect`, `crew-dreamer` and `crew-researcher` have no shell, so in Claude Code the binary is
  not enough for them: the CodeGraph MCP server must be registered. `codegraph install` does that.
  `crew setup` runs `codegraph install --yes` only when it installs CodeGraph itself; if `codegraph`
  was already on your machine, run `codegraph install` yourself.

  **Auto-index (on by default).** At the start of each chat, the
  `SessionStart` hook keeps the index fresh in the background, so the chat
  never waits:
  - git repo with no index: it runs `codegraph init --yes --local-only`
    (`.codegraph/` is kept out of git);
  - repo whose index this hook or `crew init` built: it runs `codegraph sync --quiet`. An index
    you built yourself with `codegraph` is left alone.

  It runs at most once per repo every 10 minutes, only inside a git repo, and
  never when the repo root is your home folder or a filesystem root. Set
  `AGENTS_CREW_CODEGRAPH_AUTO=off` to turn it off; the lead then suggests
  `crew init` and never runs it. OpenCode has no hooks, so there you run
  `crew init` yourself.
- **Caveman** (`caveman` on `PATH`): noisy commands such as test suites run
  through `caveman shrink -- <cmd>`, and compacted output is recovered with the
  `caveman_retrieve` tool.
- **Caveman Blocks** (`caveman-blocks`, on `PATH` or in `~/.caveman/bin/`):
  in a repo with `.blocks/`, agents check `.blocks/INDEX.md` before writing a
  throwaway script.

  **Auto-init (on by default).** At the start of a chat, the `SessionStart`
  hook runs `caveman-blocks init` in a git repo that has no `.blocks`. It
  creates `.blocks/`, creates or edits `AGENTS.md`, and edits `CLAUDE.md` and
  `GEMINI.md` if they are there. Nothing
  is committed, and a message lists the files. It runs once per checkout: if
  you delete `.blocks/`, it does not come back. It does not run in the home
  folder or a filesystem root, in a linked worktree or submodule, in CI, on
  compaction, with `AGENTS_CREW_MODE=off`, or when one of those files is not a regular file (`CLAUDE.md` and
  `GEMINI.md` may link to another instruction file beside them).
  Set `AGENTS_CREW_BLOCKS_AUTO=off` to turn it off.

  If the repo still has no `.blocks/`, the lead suggests
  [`crew init`](#crew-init) (or `caveman-blocks init` when there is no `crew`
  launcher); it never runs it. If the binary is only in
  `~/.caveman/bin/` and that folder is not on `PATH`, the lead and the
  start-up summary give the full path (`~/.caveman/bin/caveman-blocks init`)
  and tell you to add `~/.caveman/bin` to `PATH`.

Detection happens in the `SessionStart` hook (for the lead) and the
`SubagentStart` hook (for crew roles), in Claude Code and Codex. Detection only checks
the file system, adds about 130 ms per session and installs nothing. The
`SessionStart` hook also sets up the repo as described above (CodeGraph index
and Caveman Blocks). The agent prompts also tell agents to check for
`.codegraph/` themselves, so OpenCode, which has no hooks, gets the CodeGraph
behaviour too.

### Status summary at session start

On every new chat or resume the `SessionStart` hook shows the user a short status block:
what is active in this repo and on this machine (CodeGraph, Caveman, Caveman
Blocks, agent history, background guard) and what could still be enabled, with the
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
- Log in another folder: set `AGENTS_CREW_LOG_DIR` to an absolute path. A folder inside the current repo
  (without git: inside the current folder, also below it), a relative or `/proc/` path, or a network or
  device path is ignored: `~/.agents-crew` is used instead, and the chat and the CLI say so.
  Commands that write (todos, notes, memories, rules, ideas, findings, `crew db vacuum|reindex|reset`, user
  config and custom agents) do not use the default folder instead: they stop with an error and write
  nothing.
- The log rotates at 5 MB and keeps one old file (`log.1.jsonl`).
- Codex has no crew subagents, and OpenCode has them but no hooks, so nothing is logged on either.

## Crew panel (Claude Code)

A side panel with what crew is doing in this chat: running and finished agents, what waits for your
approval, setup steps, findings, todos, rules, memories, notes, Caveman Blocks and the state of the tools.
Open it with `/crew-panel`, or with **Open crew** in the band above the prompt.

- Its buttons approve or reject memories and rules, run a todo, ask for the fix of a finding, accept a risk
  or mark a false positive, set up Caveman Blocks and open the dashboard ready to edit. Nothing happens
  until you press one.
- `TO APPROVE N` in NEEDS YOU is closed by default. Open it to read the whole text of each memory or rule,
  with Approve and Discard for each. When every one is shown, Approve all is there too.
- Approve, Discard and Undo start the local dashboard server if it is off. No browser opens. It
  closes with the last chat; if no chat is live, it runs until `crew server stop`.
- The panel has an Undo for the last discarded memory. It puts it back to waiting. Use Undo in the panel or
  dashboard right after a discard; else `crew memory restore <id>` in your own terminal. A discarded rule has no
  Undo: it is under Off in the dashboard, where "Turn on" makes it active.
- **Learn** asks the lead to review this chat. It closes or updates stale todos and notes, and saves what
  it learned. Notes, todos and findings are saved at once. Memories and rules wait for your approval.
  It saves at most 5 new rows, or 10 in a new project. Zero is a valid result. It never starts on its
  own. The button is highlighted when the context is large or after 4 finished crew runs.
- Learn never changes an approved memory or a rule. It names the ones that look stale, and you decide.
- In a new project, Learn reads `README.md`, `AGENTS.md` and the last 50 commit subjects. What it takes
  from them is only ever a memory waiting for your approval.
- **IMAGES N** lists the images of this chat: images it made or read, and images you pasted, newest
  first. It is closed by default. **View** opens one at full size in the dashboard. Use it when your
  terminal cannot show images, such as Windows Terminal. It does not change how Claude Code shows
  `[Image #1]`.
- Codex and OpenCode have no panel. Ask in chat, "learn from this session". Approve the rows in the
  dashboard Project tab: ask in the chat to open the dashboard (`crew server open`), then press the
  button yourself.
- It needs Claude Code 2.1.287 or newer. Without the panel, the `crew` CLI and the dashboard do the same.
- Set `AGENTS_CREW_PANEL=off` to turn it off. `AGENTS_CREW_MODE=off` hides it too.

## Configuration

Change the default routes without editing the plugin (updates would wipe that).
Two optional JSON files:

- User: `~/.agents-crew/config.json` (`AGENTS_CREW_LOG_DIR` moves it).
- Repo: `.agents-crew.json`, the nearest one at the working folder or an ancestor. It must be a regular
  file: a link is ignored with a warning.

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
- What a cloned repo's file can change, only for chats in that repo (and in the dashboard when that
  repo is chosen): routes and models (can raise your cost), shown prices (not in the dashboard), a lower
  budget, or a budget where you have none, note thresholds, and turning its backup off.

Budget (optional, advisory): warn when a chat or a day gets expensive. Never blocks a dispatch.

```json
{ "budget": { "session_usd": 5, "daily_usd": 20, "warn_at": 0.8 } }
```

- `session_usd`, `daily_usd`: numbers > 0 (USD). `warn_at`: fraction in (0, 1], default 0.8.
  Per field, the lower of the user file and the repo file applies, so a repo cannot raise your budget, and the budget check uses only your own prices. A repo can set a budget where you have none. The dashboard applies a repo's file when that repo is chosen in the Repo filter; with all repos, only the user file. Invalid values are skipped with a warning.
- At `warn_at` of a budget, the dispatch notice adds `Budget: $X of $Y session (Z%)`.
  Above 100% the model also gets "Over budget: prefer cheaper tier or ask user." The dispatch is still allowed.
- Spend is summed from the last 512 KB of `~/.agents-crew/log.jsonl` (no database, works on Node 18),
  so only runs with a token breakdown count and very old runs may fall outside the window.
  "Session" is the current chat; "daily" is the local calendar day across all chats.
- The dashboard shows budget bars under Cost in the Crew tab.

Commands (from a clone, `pnpm crew:config`, `pnpm crew:stats`, `pnpm crew:dashboard-status`):

- `/agents-crew:crew-stats [--since ISO] [--repo PATH]` - stats per role and model.
- `/agents-crew:crew-dashboard` - dashboard URL, or why it is not running. When you ask, it opens it with its key (`crew server open`).
- `/agents-crew:crew-config [--json]` - effective routes table, config files and warnings.
- `/agents-crew:crew-note [add <text> | rm <id> | edit <id> | search <query> | categories | list | prune]` - context notes (see Notes, todos and memories).
- `/agents-crew:crew-todo [add <text> | done <id> | start <id> | block <id> | reopen <id> | edit <id> | rm <id> | search <query> | list]` - todos.
- `/agents-crew:crew-design <screen or idea>` - compare UI variants in a mockup, pick one, then build it.
- `/agents-crew:crew-memory [add <rule> --why <reason> --kind K --topic a,b | edit <id> | supersede <old> <new> | retire <id> | rm <id> | show <id> | search <query> | list [--pending]]` - memories. Approve them in the panel, the dashboard or your own terminal.
- `/agents-crew:crew-rules [add <rule> --why <reason> --audience lead|all|<role> | list [--all] | show <id>]` - rules (see [Rules](#rules)).
- `/agents-crew:crew-ideas [list | show <id> | names | status <id> <status>]` - the dreamer's ideas and the opinions on them (see [Ideas](#ideas)).
- `/agents-crew:crew-findings [list [--status S] [--kind K] [--all] | show <id> | status <id> <status> | save --file <path>]` - findings of every kind (see [Findings](#findings)).

### Stats database and dashboard

The hooks only append to the JSONL log. A separate SQLite database,
`~/.agents-crew/crew.db`, indexes that log for reporting. The stats CLI or the
dashboard builds it. Use them with `crew stats` and `crew server open` (see [crew CLI](#crew-cli)), or
with the `pnpm` scripts below from a clone of this repo.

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
- After a plugin update, the next chat start or prompt replaces an older
  auto-started dashboard. Reload the page with `crew server open`. A server you
  started yourself keeps the old code until `crew server restart`. Restart keeps
  the mode; with no chat open, the new server runs until `crew server stop`.
- `AGENTS_CREW_UI=off` turns the auto start off.
  `AGENTS_CREW_UI_PORT` sets the port (default 4319).
- `AGENTS_CREW_LOG_DIR` moves the leases, `server.json` and the database.

You can still start it yourself. It then runs until you stop it (`crew server start --auto` makes it
close with the last chat; with no live chat it runs until you stop it):

```bash
pnpm crew:ui                 # http://127.0.0.1:4319/
pnpm crew:ui --port 4320     # another port
```

Press Ctrl+C to stop it.

The dashboard has three places, **Project**, **Chats** and **Crew**, and one repo selector for all of them.
It refreshes every 15 seconds. The sections of Project and Crew start closed, each behind one line; Needs
you is always open. Linked git worktrees and
subfolders of a repo count as that repo. A home folder or drive that is a repo does not stand for the
folders in it. A folder that a link takes to another machine is not read. A linked worktree counts as its
repo here, but todos, memories and notes saved in a worktree load only in chats there; the page marks them.

The **Project** tab starts with **Needs you**: the rules and memories that wait for your approval, open
critical and high findings, and unfinished todos, with their buttons. The number on the tab counts the
approvals and those findings. Below it are Files (see [Assets](#assets)), Other findings (see
[Findings](#findings)), Rules, Memories, Ideas, Notes (read only) and Done todos. One search covers them all.
With one repo selected, "N more in other repos" says what waits elsewhere.

Under Rules you add, approve, turn off and delete your [rules](#rules). Todo status changes and discarded or
removed memories have Undo. A discarded or removed memory is retired, not deleted:
`crew memory restore <id>`, in your own terminal, brings it back (a discarded one goes back to waiting).
Changes need the same token as the agents. Ask in the chat to open the dashboard: the agent runs
`crew server open`, which only opens the page, and you press the button. You can also run it yourself.

The **Chats** tab reads the transcript backups (see [Session backups](#session-backups)). Under **Crew work**,
a run that retries an earlier one shows "↻ retry of #id", and "▲ escalated" when it moved to a higher tier
or effort.

The **Crew** tab shows four figures for the time range you pick: cost, savings against all-opus, runs and
tokens. Below them are Agents, Per day, By model, Retries, What a new chat gets and Raw tables. When some
finished runs have no token breakdown, a note says "cost known for N of M runs".

Under **Agents** you see the plugin agents and your custom agents, with their usage. You can edit
an agent's description, tools and prompt, add an agent, disable or remove one,
and reset an edited plugin agent. Changes apply in the next chat. The agent
writes go through `POST`, `PUT` and `DELETE` endpoints that need a random token.
The server makes the token for each run and stores it in
`~/.agents-crew/dashboard/server.json`, or `server-manual.json` when you start the
server yourself. The file is readable by you only (mode 0600 on macOS and Linux).
The page never contains the token. `crew server open` opens
`http://127.0.0.1:<port>/#c=<code>`. The code works once and for 60 seconds: the page removes it from
the address bar, trades it for the token and keeps the token in `sessionStorage` for that tab. The
token itself is never in a link. If the running server is from an older version, `crew server open`
restarts it by itself. It never opens the page without a code. If another server holds the port, it
says so: run `crew server open --port <n>` with a free port. It only asks a server to stop and never
kills it; if the server does not answer, it asks you to try again. One limit remains: another account
on the computer that reads the process list could use the code first. Your own page then says that the
link was already used; run `crew server restart`, which makes a new token, and then `crew server open`.
Without the token the
page still lists agents, but the write buttons stay disabled and a notice says to use
`crew server open`.
Each write must pass the Origin and Sec-Fetch-Site checks, send JSON, and stay
under 64 KB. The server listens on 127.0.0.1 only. `crew server stop` uses
`POST /api/shutdown`.

**What a new chat gets** shows what Agents Crew would add to a new chat of the selected repo: the blocks,
the memories, todos and notes in them and why, what was left out, and the settings in use with the command
that changes each one. It reads only: nothing is counted, pruned or started. It uses the dashboard's own
environment, so a chat started with other `AGENTS_CREW_*` variables can differ. For a backed-up chat,
**Received** shows the injected text that the transcript recorded.

**Raw tables** browses the SQLite tables (session, dispatch, meta, agent_map, note, todo, memory,
rule, opinion, idea, idea_round; not finding),
read-only: pick a table, search its text columns, sort by a column, page through rows
and download the current filter as CSV (at most the first 5000 matching rows; cells starting with `=`, `+`,
`-` or `@` get a leading `'` so spreadsheets do not run them). Refresh reloads the current page.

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
- It refuses cross-site requests. Writes (agents, todos, memories, rules, ideas, your opinions on
  ideas, findings and stopping the server) need a per-server token (see Agents above).
- It has no login. On a shared machine, other local users can read it, including
  your notes, todos, memories and backed-up chats. Findings and files are the exception: reading them needs the token.
- Files does not show files that look like secrets, or files with a hard link. It only counts
  them. The secret check goes by name and is a best effort, not a safe list: a secret inside `notes.txt`
  is shown.

## crew CLI

`crew` is one command for logs, stats, notes, backups, the dashboard server,
the database, the configuration, custom agents and updates.

### Put crew on PATH

The `SessionStart` hook writes a launcher to `~/.agents-crew/bin`: `crew`, and
`crew.cmd` on Windows. The launcher points at the current plugin version. The
hook rewrites it after each update. If that folder is not on PATH, the
start-up summary says `add <dir> to PATH, then restart the terminal (crew CLI)`.

The [installer](#install) adds that folder to `PATH` for you. If you installed another way, used
`--no-path`, or the installer said it could not change `PATH`, do it by hand.

Windows: open Start > "Edit environment variables for your account", select `Path`, choose New,
add `%USERPROFILE%\.agents-crew\bin`, then open a new terminal.

macOS and Linux: add this line to your shell profile (for example `~/.zshrc`
or `~/.bashrc`), then open a new terminal:

```bash
export PATH="$HOME/.agents-crew/bin:$PATH"
```

Without hooks (OpenCode has none), there is no launcher. Run the script from
your plugin folder instead (with OpenCode, the clone you installed from, or `agents-crew/` in the
OpenCode config folder after the one-line installer):

```bash
node <plugin-folder>/scripts/crew.mjs help
```

### Commands

| Command | What it does |
|---------|--------------|
| `crew rules` | Add, list, approve, turn off and remove your rules (see [Rules](#rules)) |
| `crew ideas` | List the dreamer's ideas, set their status, remove them (see [Ideas](#ideas)) |
| `crew findings` | List (by `--kind` too), show, save and remove findings of every kind and set their status (see [Findings](#findings)) |
| `crew assets chat --transcript <file> [--json]` | List the images of a chat, newest first (see [Assets](#assets)) |
| `crew assets open --path=<p> [--repo=<root>] [--transcript=<file>]` | Open an image of a repo in the dashboard (see [Assets](#assets)) |
| `crew assets open --transcript=<file> --ref=<r>` | Open a pasted image of a chat in the dashboard (see [Assets](#assets)) |
| `crew log`, `crew stats`, `crew notes`, `crew todo`, `crew memory`, `crew backup` | Same as the older `scripts/crew-*.mjs` scripts. Those paths still work. |
| `crew dashboard` | Show the dashboard URL, or why it is not running |
| `crew setup [--check] [--yes] [--dry-run] [--only LIST]` | Install and check caveman, caveman-blocks (with Python) and CodeGraph. See [crew setup](#crew-setup) |
| `crew config` | Show the effective routes and the config files in use |
| `crew config get <key> [--repo]` | Read one value |
| `crew config set <key> <value> [--repo]` | Write one value (keys are dot paths; use `pricing["claude-3.5-sonnet"].in` for ids with dots) |
| `crew config unset <key> [--repo]` | Remove one value |
| `crew config edit [--repo]` | Open the config file in your editor |
| `crew config path [--repo]` | Print the config file path |
| `crew db info [--json]` | Show the database status |
| `crew db backup [dest]` | Back up the database |
| `crew db vacuum` | Compact the database |
| `crew db reindex` | Rebuild the index from the log |
| `crew db reset [--include-notes] [--yes]` | Clear the index. `--include-notes` also clears notes, todos, memories, rules, ideas and findings, and needs your own terminal |
| `crew server start [--port N] [--auto]` | Start the dashboard server; `--auto`: it closes with the last chat |
| `crew server stop` | Stop the dashboard server |
| `crew server restart` | Restart the dashboard server |
| `crew server status [--json]` | Show whether the server runs |
| `crew server open` | Open the dashboard in the browser, with editing unlocked (starts the server if needed) |
| `crew agents list [--json]` | List plugin and custom agents |
| `crew agents show <id>` | Show one agent |
| `crew agents add <id> --description <text> [--tools a,b] [--body-file f \| --body text]` | Add a custom agent |
| `crew agents edit <id> [flags]` | Change an agent. With no flags, opens `$VISUAL` or `$EDITOR` |
| `crew agents rm <id> [--force]` | Remove an agent |
| `crew agents enable <id>` | Enable an agent |
| `crew agents disable <id> [--force]` | Disable an agent |
| `crew agents reset <id>` | Return an edited plugin agent to the plugin version |
| `crew init [--check] [--yes] [--dry-run] [--with-config] [--only LIST]` | Set up the current git repo (see [crew init](#crew-init)) |
| `crew update [--check] [--yes] [--dry-run] [--only LIST]` | Update Claude Code, Codex, caveman, CodeGraph and the plugin, and repair Python (see [Update](#update)) |
| `crew version`, `crew help` | Print the version, or the help |

Config values are checked with the same rules the hooks use when they load
the file. Other keys in the file stay as they are. The user file is
`~/.agents-crew/config.json`. The repo file is `.agents-crew.json`, and `--repo`
selects it. Examples:

```bash
crew config set routes.crew-scout.effort medium
crew config set budget.daily_usd 5
```

The database is `~/.agents-crew/crew.db`. It needs Node 22.13+. `reindex`
rebuilds it from `log.jsonl` and `log.1.jsonl`. It keeps your notes and makes
a backup first in `~/.agents-crew/db-backups/`. `reset` clears the index and
skips the old log lines. It keeps notes and findings unless you pass `--include-notes`. It
always makes a backup first and prints its path. It never deletes log files.

### Update

```bash
crew update            # show versions and the plan, ask [y/N], update
crew update --check    # installed and latest versions only
```

It updates what is installed and nothing else (`crew setup` installs; Python is the one exception). A tool that already has the
latest version is left alone; if all of them do, it says `Nothing to update.` and asks nothing. If the
latest version cannot be read, the tool's own updater decides. In this order:

- **Claude Code** and **Codex**: `claude update`, `codex update`. These are their own updaters: they
  may use the package manager that installed them.
- **caveman**: `caveman update`. If a newer CLI exists and pnpm installed it, first
  `pnpm add -g @caveman-ai/cli@<version>`. Installed in another way: the row says `needs action`.
  caveman-blocks is checked afterwards.
- **Python**: only when caveman-blocks is installed (or with `--only python`). A usable Python 3.10+
  is `ok` and never upgraded. A missing, old or shadowed one is installed or repaired as in
  [crew setup](#crew-setup), after its own question (`--yes` answers it); the row then says `fixed`.
- **CodeGraph**: `codegraph upgrade` for its standalone install, `pnpm add -g
  @colbymchenry/codegraph@<version>` if pnpm installed it. Installed in another way: `needs action`.
  After a new version run `codegraph index` in your repos. On Windows close open chats first if it
  fails.
- **agents-crew**, last: the Claude Code plugin, the Codex plugin if Codex has it, the launcher and
  every OpenCode target in `~/.agents-crew/opencode-installs.json`. From a git checkout it only says
  to run `git pull`.

It installs the **latest** versions, which may be newer than the ones we tested, and there is no
automatic rollback. For Codex, caveman, CodeGraph and the plugin, crew runs no updater when your
version is newer than the latest release it can see; Claude Code's updater decides for itself. Options: `--yes` (needed without a terminal), `--dry-run`,
`--only claude,codex,caveman,python,codegraph,crew`. `--only crew` updates just the plugin without a
question, and refreshes every copy (Codex, OpenCode, launcher) even at the same version. The exit code is 1 if a row is `failed` or `needs action`, or a tool named in `--only` is
missing. Restart open chats after an update.
`AGENTS_CREW_CLAUDE_BIN` names the `claude` program that the installer and `crew update` run, instead of the
one on `PATH`.

With OpenCode only (no Claude Code or Codex), `crew update` downloads nothing new: run the
[installer](#install) again (from a clone: `git pull`, then the `pnpm opencode:install` command you
used, see [OpenCode](#opencode)).

## Custom agents

You can add your own crew agents, change plugin agents and turn agents off.
Use `crew agents` or **Agents** in the Crew tab of the dashboard.

- Files: `~/.agents-crew/agents/<id>.md` holds each agent. `~/.agents-crew/agents.json`
  holds the disabled list and the base version of each edited agent. Plugin
  updates do not remove them. If `agents.json` cannot be parsed, nothing is synced or changed until you
  fix or delete it. `crew agents list` also names agent files with a mistake.
- Ids start with `crew-`, then lowercase letters, digits and hyphens. Max 64 characters.
- Frontmatter keys: `name` (must equal the id), `description` (required, one
  line) and `tools` (optional, Claude Code only).

```bash
crew agents add crew-release --description "Writes release notes from the git history" --body "Write release notes from the git log. Do not edit files."
```

Plugin agents:

- Editing a plugin agent saves an **Edited** copy. It overrides the plugin
  version. `crew agents reset <id>` returns to the plugin version.
- A **Plugin updated** marker shows when the plugin's original changed after
  you edited it.
- Removing a plugin agent disables it. `crew-builder` can only be disabled with `--force`.

Changes apply in the next chat.

Where custom agents run:

- **Claude Code**: user agents are copied to `~/.claude/agents/<id>.md`
  (`CLAUDE_CONFIG_DIR` is respected). Call them by bare name, for example
  `crew-release`, not `agents-crew:crew-release`. Edited plugin agents also use
  bare names. The dispatch gate blocks the namespaced original of an edited
  agent and any disabled role. The crew never overwrites a file in
  `~/.claude/agents` that it did not write. It reports the file as a conflict.
- **OpenCode**: the installer includes custom agents and skips disabled ones.
  It records the install targets. `crew update` (see [Update](#update)) or running the installer
  again refreshes them. Changing an agent does not.
- **Codex**: no agents. Codex plugins cannot ship agents.

## Rules

Rules are mandatory instructions you set. The chat loads them first, before everything else.

```bash
crew rules add "Never commit without asking first." --audience all
crew rules approve 1
crew rules list
```

- Audience: `lead` (default, the main chat), `all` (the lead and the `crew-*` agents, not the built-in agents
  of the host, such as Explore) or one crew role such as `crew-ui`.
- Scope: `repo` (default) or `global`. You cannot change it later. A repo rule also loads in the
  linked git worktrees of that repo. A submodule or a repo inside the repo counts as its own project.
- `add` only proposes a rule. Approve it with `crew rules approve <id>` in your own terminal, or add and
  approve rules in the dashboard Project tab. `edit`, `off` and `rm` also need a terminal or the dashboard.
  Agents have no terminal, so they can only propose. This stops accidents, not a hostile program.
- A rule has at most 160 characters. At most 15 rules are active in one project (global plus repo).
  An optional `--why` (200 characters) is for you; it is never sent to the model.
- Rules are never cut to save space. `AGENTS_CREW_NOTES=off` does not turn them off; `AGENTS_CREW_MODE=off` does.
- A rule is an instruction to the model, not enforcement. Put team rules in `AGENTS.md`.
- A log folder inside the current repo or folder, or on a network path, is not used (see the log settings above).

## Ideas

Every idea of the `crew-dreamer` role is saved in `crew.db`, per project. You and the agents can give
an opinion on each one. Ideas are never loaded into any context.

```bash
crew ideas list                 # this repo and global ones; --all, --status, --level, --json
crew ideas show 1               # one idea with its opinions
crew ideas status 1 liked       # new, liked, building, done or discarded
crew ideas rm 1                 # needs your own terminal
```

- The lead saves the ideas word for word. It asks agents for an opinion (`for`, `doubts` or
  `against`, with a reason) on the ideas you like or name. There is no vote and no score: you decide.
- `crew ideas save` and `crew ideas opine` read their text only from `--file` (UTF-8 JSON).
- **Ideas** in the dashboard Project tab shows them. There you can like, discard or delete an idea and give
  your own opinion (open it with `crew server open`).

## Assets

**Files** in the dashboard Project tab lists the files of a git repo that the dashboard knows: images,
videos, audio files, and texts (`md`, `txt`, `json` and `csv`). It is read-only. It follows the repo's
`.gitignore` and lists the first 5,000 files. A chat that ran in a folder of a repo stands for the whole
repo. A nested repo is a repo of its own.

- `.gitignore` decides what is listed, not what can be opened: an ignored file is still read by its exact
  path, because the images of a chat are often in ignored folders.
- Only a git repo is read. A home folder or a drive that is a repo (dotfiles) is left out, also as the
  repo of a chat.
- Filter by type and folder, search by name, and sort by date or size.
- Open a file at full size. Copy its path, Copy `@path`, or open its folder.
- Files that look like secrets are counted, not shown. The check goes by name: `.env` files, keys and
  certificates (`.pem`, `.key`, `.p12` and similar), and names with words such as `secret`, `token`,
  `password` or `credential`. For `json`, `txt` and `csv` files also words such as `key`, `auth`,
  `cookie`, `wallet`, `recovery` or `service account`. It is a best effort, not a safe list: a file it
  lets through can still hold a secret.
- Links are never followed, and HTML is not an asset. A file with a hard link is left out too (counted,
  not shown), because it can be a file from outside the repo.
- **Open folder** starts Explorer on Windows, `open -R` on macOS, or `xdg-open` on Linux. Explorer can
  load icons that a hostile folder names, so use it only on repos you trust. Folder names with unusual
  characters are refused. **Copy path** always works.
- Files needs one repo in the repo selector, and the dashboard token. Open the dashboard with `crew server open`.

The CLI shows the images of a chat, and opens one image in the dashboard. An image of the chat's own repo
opens without any setup, also when the dashboard does not know that repo yet. This is what **View** in
the crew panel does. Of more than 200 MB of transcripts, only the newest part is read:

```bash
crew assets chat --transcript <file> [--json]
crew assets open --path=<p> [--repo=<root>] [--transcript=<file>]
crew assets open --transcript=<file> --ref=<r>
```

## Findings

The findings store keeps the problems the crew proves or suspects. It is not only for security.
Each finding has a `category`:

- `CWE-<n>` for a security weakness.
- `bug`, `ui`, `a11y`, `performance`, `quality`, `docs` or `test` for the other roles.

A finding with no category counts as security. Each finding also has a `kind`: `security`, or
its category. Existing findings have a CWE or no category, so they stay security. No database migration is needed.

Who saves findings, and who retests them before `verified`:

- `crew-hacker` and `crew-security` save vulnerabilities. `crew-hacker` retests them.
- `crew-reviewer`, `crew-debugger` and `crew-tester` save bugs and test gaps. `crew-tester` retests them.
- `crew-ui-reviewer` saves `ui` and `a11y` findings and retests them itself.
- `crew-legend` saves `performance` and `quality` findings and retests them itself.
- `crew-pedant` saves `docs` and `quality` findings and retests them itself.
- A security weakness found by any role is saved with its CWE and retested by `crew-hacker`.

The agent that made the fix never retests it: if the retesting role made it, a new `crew-reviewer`
retests. The lead saves only defects that are still unfixed when a task ends. It saves `low` ones only when you asked for an audit.

The `crew-hacker` role attacks a working build of your own project and proves each weakness
with a safe, minimal reproduction. `crew-security` is different: it reads a sensitive diff and
gives a ship verdict. The lead starts `crew-hacker` only when you ask, or to retest a finding.
After large risky work it may offer it once.

Findings are saved in `crew.db`, per project:

```sh
crew findings list                        # --status, --kind, --all, --json
crew findings list --kind ui              # one kind: security, bug, ui, a11y, performance, quality, docs, test
crew findings show 3                      # scenario, reproduction and fix
crew findings save --file <path>          # UTF-8 JSON, up to 64 KB and 30 items
crew findings status 3 fixed              # open, fixed or verified (verified only from fixed)
crew findings status 3 accepted --reason "..."   # needs your own terminal
crew findings rm 3                        # needs your own terminal
```

`--kind` combines with `--status` and `--all`.

The dashboard Project tab shows them and changes them: open critical and high ones under Needs you, the rest
under Other findings, with filters by kind, severity and status. You can set a status (`accepted` and
`false_positive` with a reason) or remove one. It needs the editing key even to read, so open the dashboard
with `crew server open`. The crew panel shows "N serious security" (red) and
"M serious non-security".

- Session transcripts, their backups and the dashboard Chats view can contain the hacker's
  report, and any program on this computer can read that view.
- Only you can mark a finding `accepted` or `false_positive`, undo that, or remove a finding:
  in your own terminal or in the dashboard. This is a working rule, not a security barrier: a
  program running as you can read the dashboard key and do it.
- A finding that comes back after it was fixed is opened again.
- Finding text is never loaded into any context. Text that looks like a secret is refused.
- Database backups include findings. Removed text can survive in old backups in
  `~/.agents-crew/db-backups/` until you delete them and run `crew db vacuum`.
- The limits of `crew-hacker` (local or throwaway targets only, a temporary copy, no damage)
  are instructions in its prompt. They are not a sandbox. Run it where a mistake is harmless.

## Notes, todos and memories

The crew keeps three stores in the stats database (`crew.db`). Each one has its own job:

- **Todos** are pending or half-finished work. They stay until you finish or remove them.
  Finished todos are deleted after 30 days. Unfinished ones are never deleted.
- **Memories** are lessons and preferences that prevent mistakes and record how you work (a preference,
  a complaint, a convention or a gotcha). A memory is shown only when one of its triggers
  matches (see below).
- **Notes** are durable facts: decisions, useful commands and facts about the project.

The lead manages all three by itself and silently. It never asks you and does not
mention them unless you ask. You can do the same with `/agents-crew:crew-todo`,
`/agents-crew:crew-memory` and `/agents-crew:crew-note`. The CLIs work on every platform.
Only Claude Code and Codex inject them into the model; OpenCode has no hooks, so nothing
is injected there.

### Memories and triggers

A memory has a rule, a reason (`--why`), a kind, an importance (1 to 5) and at least one trigger.
Triggers decide when a memory is shown:

- `--session`: shown at session start, to the lead only. Use this one by default.
- `--always`: shown at session start and to every crew subagent. Use it only if an agent that writes or
  reviews code would break the rule without knowing it.
- `--topic a,b`: shown when the prompt has these words. Matching compares words, not meaning,
  so list synonyms and both languages (`--topic deploy,deployment,despliegue`).
  `c++`, `c#` and `.net` count as one word each.
- `--path glob,glob`: shown when the prompt names a matching file. `*`, `**` and `?` work;
  a glob without `/` matches the file name.
- `--role crew-ui`: shown when that crew role starts as a subagent. The CLI refuses a role
  that does not exist and lists the valid ones, your own agents included.

Importance says how bad it is to forget a memory. It does not decide relevance. A memory with
no matching trigger is not shown, even at importance 5.

### Approval

A memory that the lead saves (`--source lead`) waits for your approval. No agent sees it until you
approve it.

- Approve it in the crew panel, in the dashboard Project tab, or run `crew memory approve <id>` in your own
  terminal. Approving needs a terminal, as rules do. `approve` is refused in an agent shell and in
  `/agents-crew:crew-memory`.
- `crew memory rm <id>` removes a memory for good. For an approved one it needs your own terminal, as
  `approve` does; an agent retires it instead. A pending one needs no terminal.
- Reject it with `crew memory retire <id>` (or Discard in the dashboard or the panel). Use Undo
  in the panel or dashboard right after a discard; else `crew memory restore <id>` in your own
  terminal; it goes back to waiting. `restore` needs your own terminal: it is refused
  in an agent shell and in `/agents-crew:crew-memory`.
- `crew memory list --pending` lists the waiting ones. A plain `crew memory list` shows them too,
  marked `[pending]`.

A memory you ask the lead to keep (`--source user`), one you add with `/agents-crew:crew-memory` or
`/agents-crew:crew-note`, or one you add from the CLI in your own terminal is active at once. Without
a terminal, `add` and `edit` with no `--source` count as `--source lead` (`crew notes add` too, for a
kind that is saved as a memory). Memories that already exist stay approved after the upgrade. Notes that an older
plugin still writes move to memories on the next open; those the lead wrote wait for approval.

The lead may not change the rule, reason or triggers of an approved memory. It proposes a new one
instead. It can still change importance, keywords and category. The same holds for a waiting memory, so the
text you read is the text you approve. If it changed meanwhile, the dashboard refuses and shows the
new text.

The lead is told never to approve, and the CLI refuses `approve` and `restore` in an agent shell, because
that shell has no terminal. This prevents mistakes; it is not a security barrier against a hostile agent.

### Limits per event

- Session start: every approved `session` and `always` memory, up to 20 per repo (global plus that repo) and
  3600 characters in all. One that does not fit is refused when you add or approve it. Also up to 10 todos,
  and notes up to 12 and 4,000 characters. Memories, todos and notes come from a hook of their own, apart
  from the protocol, roles and rules. Each of the two texts stays under 9,500 characters: if the data is over,
  notes are left out first, then todos, then memories, and the text says so.
- Each prompt: up to 6 matching memories (8 when importance is 5), each shown once per session.
  Notes fill the rest, up to 3 entries in all. A prompt under 12 characters gets memories only.
- Subagent start: up to 5 memories for that role (8 when importance is 5), plus every approved
  `always` memory (up to 20). If rules and memories together pass 9,500 characters, the last memories are
  left out and named by id.
- Memories that do not fit end with `+N more: M3, M5`. Read them with `crew memory show <id...>`.
  `crew memory search <query> --all` lists every match.

If more memories match than a limit allows, the order decides which ones show:

- Prompt: most distinct prompt words matched first, then score, then a repo memory over a global
  one, then the newest. A path match counts as two words.
- Session start and subagent start: best score (trigger weight × importance), then more matching
  triggers, then a repo memory over a global one, then the newest.

The code does not detect memories that contradict each other: both can be shown. The lead is told
to follow the repo one over the global one, then the most recent. Use `supersede <old> <new>` to
retire an old memory of the same scope. The new one must be approved first.

The CLI refuses a memory without `--why`, `--kind` or a trigger. It refuses an identical active rule
in the same scope even with `--force`, and a similar active memory unless you pass `--force`. It also
refuses a secret. The usefulness of a memory is for the agent to judge. At most 40 active memories per scope (global, and each repo).

### Notes

- Context: at session start the most important notes are injected into the lead's context,
  after the memories and todos. On each prompt, the memories and notes that match the
  prompt are added once per session (limits above). About every 15 prompts the lead gets a short reminder to
  record or clean up. All of it goes to the model only; you see nothing.
- Around compaction: when the context reaches 150k tokens (read from the transcript), the lead gets one silent reminder to save unfinished work to todos, corrections to memories and durable facts to notes, then again every further 150k. After a compaction, session start adds a one-line reminder to save facts from the summary and resets the counter. Tune with `notes: { compact_threshold_tokens, compact_step_tokens }` in `config.json` or `.agents-crew.json` (integers, 10000 or more).
- Scope: `repo` (the repo root, found by `.git`) or `global` (every repo).
- Kinds (fixed): `decision`, `command`, `fact`.
- Keywords (`--keywords a,b`, 1 to 8, lowercase) make search work. If missing they are taken from the text.
- Category: a free slug per repo (`--category deploy`, default `general`). The lead reuses the ones
  already in use (`categories` lists them); a near-duplicate (`tests` for `test`) maps to the existing one.
- Importance 1 to 5 (`--importance`, default 3): 5 critical, 3 useful, 1 minor. The lead re-rates with `edit`.
  Ranking uses the effective value: +1 when the note was edited or used in the last 7 days, -1 after 60 idle days.
- A note is 1 to 300 characters. Text that looks like a secret (API keys, tokens, private keys, `password=`) is rejected.
- Same text twice only refreshes the note (keywords merge, the higher importance stays). Notes can expire (`--expires 7d`).
- Cap: 40 per repo and 40 global. Over the cap, the lowest score goes first (importance, kind, recency, use); lead notes go before yours. Notes with effective importance 5 are never dropped.
- Stored in the stats database (`crew.db`): todos in table `todo`, memories in `memory`,
  notes in `note`. The dashboard Project tab shows todos, memories (the waiting ones too) and
  notes; Raw tables in the Crew tab shows the tables (read-only). Needs Node 22.13+.
- Older versions kept todos and memories as note kinds. On first use the database moves those
  rows into their own tables, in one step. If rows move, a backup is written next to the
  database as `crew.db.v5.bak` (`crew.db.v5.<timestamp>.bak` if an old one is already there).
  An older plugin version may keep using the same database: old-kind notes it writes are moved the
  next time this version opens it. `crew-notes.mjs add` with an old kind still works: it stores the
  item in its new table and prints a hint. A memory added that way has a placeholder reason
  (`Added with crew-notes`); fix it with `crew-memory.mjs edit <id> --why "<reason>"`.
- `crew db reset --include-notes` clears notes, todos, memories, rules, ideas and findings. It needs your own terminal, also with `--yes`. Without the flag they stay.
- `AGENTS_CREW_NOTES=off` turns off the injection for all three (session start, each prompt,
  subagents) and the reminders. The CLIs still work.

```bash
# Todos
pnpm crew:todo add "write the migration test" --priority 4 --due 7d
pnpm crew:todo start 3                  # status doing
pnpm crew:todo done 3                   # finished; deleted 30 days later
pnpm crew:todo search migration         # finished ones too
pnpm crew:todo list                     # this repo + global; --all, --done, --json

# Memories
pnpm crew:memory add "run pnpm test:fast before a release" --why "the full suite is slow" --kind gotcha --topic release,publish
pnpm crew:memory add "answer in Spanish" --why "the user asked for it" --kind preference --always --scope global
pnpm crew:memory add "check the hook timeout" --why "a slow hook blocks every session" --kind gotcha --path "scripts/hooks/*.mjs" --importance 4
pnpm crew:memory supersede 4 7          # memory 4 is retired in favour of 7
pnpm crew:memory retire 5               # stop using memory 5, keep it stored
pnpm crew:memory restore 5              # use it again
pnpm crew:memory approve 9              # your own terminal only; a memory the lead saved, used from now on
pnpm crew:memory show 9                 # full rule, why, triggers and state
pnpm crew:memory search deploy staging  # best matches first
pnpm crew:memory list                   # --all, --retired, --pending, --json

# Notes
pnpm crew:notes add --kind command --keywords pnpm,tests --category test --importance 4 "pnpm test:fast skips the slow lifecycle suite"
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
Roughly 10 times smaller than the transcript. Needs Claude Code or Codex hooks.
OpenCode has no hooks, so its chats are not backed up: `pnpm crew:backup run` there only finds
transcripts already recorded, or `*.jsonl` files in a `--dir` you give.

- When: SessionEnd backs up the chat. SessionStart backs up a resumed chat and catches up
  on up to 5 other transcripts of the same project that changed since their backup
  (it stops after about 150 ms and continues at the next start). A transcript whose
  modification time did not change is skipped.
- Where: `~/.agents-crew/backups/<YYYY-MM>/<session_id>.jsonl.br` and `index.json`
  (title, first message, counts, sizes). `AGENTS_CREW_LOG_DIR` moves them.
- Title: the first real request of the chat on one line, at most 200 characters; a leading link
  moves to the end. Older backups are retitled a few at a time (`crew backup run` does all).
- What is read: only `*.jsonl` files in the folder of the `transcript_path` the host sends
  in the hook input, or files recorded in the index from earlier runs. If the host sends no
  `transcript_path`, nothing is backed up. Backups hold your whole conversation, including
  tool output; they are plain files in your home folder, so treat them like the transcripts.
- Retention: `keep_days` (default 90) and `max_mb` (default 500, compressed size). Older
  backups go first. `keep_days` and `max_mb` go only in your own `config.json`, because the store is
  shared by every project: `{ "backup": { "enabled": true, "keep_days": 90, "max_mb": 500 } }`.
  A repo's `.agents-crew.json` can only set `backup.enabled` to `false`.
- `AGENTS_CREW_BACKUP=off` turns it off. The status summary shows `[on] backups N (X MB)`.
- Dashboard: the **Chats** tab lists the backups by day, with search by title or repo, and
  downloads the raw JSONL. A chat with crew work and no saved copy is listed too. In a chat,
  **Crew work** shows its crew runs and **Received** the text that was injected. Two views read the
  transcript: **Conversation** reads like a chat (tool calls
  and thinking are folded into steps), and **Log** shows one row per action with a map of the
  requests, filters and the detail of the selected row. Both search the whole chat, and everything is
  shown as text: no HTML or markdown is rendered. The dashboard stays on 127.0.0.1 and has no login: it is for the
  user of this machine. A backup larger than 50 MB is not opened there (413); use the CLI.
- Routes: `/api/backup?id=` pages the entries (`offset`, `limit`, `kinds`); tool calls, their results
  and result images share a `call` id, and a failed result has `failed: true`.
  `/api/backup/outline?id=` gives one short item per entry (`n`, `cat`, `ts`, `name`, `call`,
  `failed`, `text`); `limit` defaults to 10000 (max 20000). Item `n` is its offset in `/api/backup`.
  `/api/backup/find?id=&q=` searches the whole text of one chat (case and accents ignored, plain text,
  `q` up to 200 characters, `limit` 200, max 1000) and returns `n`, `cat`, a `snippet` and
  `beyond: true` when the match is past the cut text the reader shows.

```bash
pnpm crew:backup list [--json]
pnpm crew:backup run                 # back up every known transcript now, no time limit
pnpm crew:backup run --dir <folder>  # also scan a folder of *.jsonl transcripts
pnpm crew:backup show <session_id> [--raw]
pnpm crew:backup prune               # apply keep_days and max_mb now
```

## Requirements

- Node.js 18+ on `PATH`. Hooks and the scripts in `scripts/` run with `node`.
- Node.js 22.13+ is needed for what uses `crew.db` through the built-in `node:sqlite`: notes,
  todos, memories, rules, ideas, findings, `crew db`, `pnpm crew:stats` and the dashboard
  (`pnpm crew:ui` and the auto start). On older Node the scripts print a message and stop (a command
  that writes ends with exit code 1), and the hooks skip the dashboard.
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
`/agents-crew:crew-note`, `/agents-crew:crew-todo`, `/agents-crew:crew-memory`, `/agents-crew:crew-rules`, `/agents-crew:crew-ideas`,
`/agents-crew:crew-findings`, `/agents-crew:crew-cli`,
`/agents-crew:crew-design <screen or idea>`, `/agents-crew:crew-setup`, `/agents-crew:crew-init`.

## Codex

Add the marketplace, then install the plugin (or use the Codex plugin directory):

```bash
codex plugin marketplace add sebitcode/agents-crew
codex plugin add agents-crew@agents-crew-marketplace
```

## OpenCode

From a clone of this repo:

```bash
pnpm opencode:install --dest /path/to/project/.opencode   # one project
pnpm opencode:install --global                            # all projects ($XDG_CONFIG_HOME or ~/.config)
pnpm opencode:uninstall --global                          # remove
```

Items are namespaced under `agents-crew/`, for example `/agents-crew/crew`. The installer writes
`/agents-crew/<id>` where the files say `/agents-crew:<id>`.

OpenCode does not expand `${CLAUDE_PLUGIN_ROOT}`, so the installer writes into each command the
absolute path of the folder it runs from, such as your clone. If you move or delete that folder,
install again. When the installer runs from a temporary folder (the one-line installer) or from a
Claude Code or Codex plugin cache, it first copies the plugin to `agents-crew/` in the target folder
and the commands point there; uninstall removes that copy. It stops if an `agents-crew/` folder it
did not make is already there, or one that is a link. The copy holds its own `.gitignore`, so a project
install does not commit it. The copy holds only the plugin's kinds of file (never a `.env*`), and a
new one replaces the old one only when it is complete. The installer never deletes or writes through
a link: it refuses a linked `skills/`, `agents/` or `commands/` folder, a linked `agents-crew/` inside
them, and a linked target folder, except the global config folder. A path with a double quote, `$`, a backtick, a backslash (outside Windows)
or a line break is refused. OpenCode has no hooks: nothing is injected, logged or backed up there.
OpenCode sets the model per agent, so add a model per role in `opencode.json`
for routing to apply. See `skills/crew-orchestrator/references/platforms.md`.

## License

MIT. See [LICENSE](LICENSE).
