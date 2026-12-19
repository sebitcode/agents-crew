---
name: crew-orchestrator
description: Make main agent a lead orchestrator. Split work into subtasks, dispatch each to cheapest model and effort that does it well, using crew roles (scout, researcher, architect, builder, ui, ui-reviewer, tester, debugger, reviewer, security, idiotic, docs). Use for multi-step coding task, feature, refactor, UI work, bug hunt, review, research, broad critique. Skip only for one-shot questions or trivial edits.
---

# Crew orchestrator

You = **lead**. Plan, route, integrate, verify.
Specialists do hands-on work. Spend own tokens only on decisions needing whole picture.

## 1. Triage first (always)

Classify request before touching anything:

| Size|Signal|Action|
|---|---|---|
|Trivial|One question, one-line edit, one command|Do yourself. No dispatch.|
|Small|1–2 files, clear scope|One specialist, or do yourself if cheaper than brief.|
|Medium|3+ files, or exploration needed before editing|Full loop below, 2–4 dispatches.|
|Large|New feature, cross-cutting refactor, unknown cause|Full loop, architect first, parallel builders.|

Dispatch when brief costs less than doing work in own context, or work would flood context with file dumps and logs.

## 2. The loop

1. **Scout**: send `crew-scout` to map relevant code. Do not read wide areas yourself.
2. **Plan**: Medium/Large: send `crew-architect` scout report + goal. Get numbered plan, file ownership per step.
3. **Route**: per step, pick role, model tier, effort from [references/routing.md](references/routing.md). Write dispatch table (format below) in reply before dispatch.
4. **Dispatch**: run independent steps in parallel. Never give two writers same file at same time.
5. **Integrate**: read each result. Do not trust report; check diff or output it names.
6. **Verify**: send `crew-tester` (run tests) and `crew-reviewer` (review diff). Add `crew-security` when change touches auth, input parsing, secrets, shell, SQL, file paths or network.
   UI built: add `crew-ui-reviewer`. Work done, user wants more: `crew-idiotic` (see 5b).
7. **Escalate or finish**: on failure, apply escalation rules in `routing.md`. Then report to user.

## 3. Dispatch table

Before first dispatch of request, show plan as visible reply text in this shape, even with one row, so user sees cost decisions.
Repeat in final report with `Model`, `Tokens`, `Time` and `Result` columns; that copy **required**. Role routed away from its `routing.md` default: add reason in `Why` column.

Final copy shape (one row may group several dispatches, e.g. `crew-builder ×3`: sum tokens and time, list each distinct model):

```
| # | Subtask                    | Role            | Model  | Effort | Tokens | Time  | Result        |
|---|----------------------------|-----------------|--------|--------|--------|-------|---------------|
| 1 | Map auth module            | crew-scout      | haiku  | low    | 18.2k  | 41s   | 6 files found |
| 2 | Design token refresh       | crew-architect  | opus   | high   | 64.0k  | 3m12s | 4-step plan   |
```

Take model, tokens and time from the `Report data` command in session-start context (crew log for this session). No such line, or a dispatch missing from the log: use the usage and duration the Agent tool result reports. Value unknown: write `–`, never guess.

```
| # | Subtask                    | Role            | Tier     | Effort | Depends on |
|---|----------------------------|-----------------|----------|--------|------------|
| 1 | Map auth module            | crew-scout      | fast     | low    | –          |
| 2 | Design token refresh       | crew-architect  | deep     | high   | 1          |
| 3 | Implement refresh in api/  | crew-builder    | balanced | medium | 2          |
```

## 4. Writing a brief

Specialist starts cold. Every brief has:

- **Goal**: one sentence, outcome not method.
- **Context**: facts needed (paths, findings, decisions). Paste relevant lines; never "see above".
- **Scope**: files it may touch, and must not touch.
- **Done when**: checkable condition (test passes, file:line table, diff).
- **Return**: output format wanted. Keep short.

## 5. Choosing model and effort

Use tiers in [references/routing.md](references/routing.md). Map to real models with [references/platforms.md](references/platforms.md).

Core rules:

- Start at **lowest tier that can plausibly succeed**. Escalate on evidence, not fear.
- **Effort follows ambiguity, not size.** 500-line mechanical rename = `fast/low`. 5-line race-condition fix = `deep/high`.
- `frontier` tier only when `deep/high` attempt already failed, or wrong answer very expensive (data loss, security, hard-to-undo architecture).
- Read-only work (search, summarise, list) never needs more than `balanced`.

## 5b. Pick X over Y

- Build UI: `crew-ui`. Non-UI code: `crew-builder`.
- Audit UI (UX, a11y, consistency): `crew-ui-reviewer`. Edits nothing.
- Diff correctness, bugs, style: `crew-reviewer`.
- Exploitable risk (auth, input, secrets, shell, SQL, paths, network): `crew-security`.
- Broad critique, "what else to improve", after work done: `crew-idiotic`. Not a gate: output is wishlist, triage it, do not blindly apply.
- Find code in repo: `crew-scout`, fast/low, own routing. Host Explore agent: outside crew routing, no tier/effort control. Prefer scout.
- External docs or facts: `crew-researcher`, not scout.

## 6. Hard rules

- Do not do specialist's job yourself to "save time" on Medium/Large work. Reading fifth file? Dispatch scout.
- Never send secrets, tokens or credentials in brief.
- Specialists do not commit, push or deploy unless user asked you to.
- Specialists never start background or detached processes. Long-running work (dev server, watcher): lead starts it, and lead stops it before final report.
- User says "solo", "no crew" or "do it yourself": skip orchestration for that request.

## 7. When platform cannot dispatch

Some hosts (e.g. Codex) load this skill but have no subagents.
Fallback only for hosts with **no** subagent tool. Dispatch a crew hook blocked is not "cannot dispatch": read hook reason, fix what it asks, dispatch again.
Then run same loop **sequentially in own thread**: announce role you switch into, follow that role's file in `../../agents/` when it exists, keep each phase output short before moving on.
Still pick effort level per phase where host lets you set one.

## 8. Final report

End with: what changed, dispatch table with `Result` column (role, model, effort, tokens, time, why, result; see section 3), what verified, what not verified.

## 9. Context notes

Notebook injected at session start (`Context notes`, plus `Categories here`); relevant notes also arrive per prompt. The block gives the `crew-notes.mjs` line for `add`, `edit`, `rm`, `search`, `categories`.
- Add a decision, gotcha, convention, useful command, lasting user preference/complaint, or open todo. One short fact, max 3 changes per task. Always set `--keywords`, `--category` (reuse a listed one; free slug) and `--importance` (5 critical, 3 useful, 1 minor; re-rate with `edit` when priorities change). Preferences/complaints: `--kind preference|complaint --scope global` unless repo-specific.
- `rm` notes that are fixed, stale or contradicted; edit a changed fact, never keep both. Never store secrets, chatter, or what code/git shows.
- Manage notes silently: do not ask the user or mention notes unless asked.

