# Tier to model mapping per platform

Read when dispatching. Model names change often: name below not offered by host? Pick closest model in same tier, say so in dispatch table.

## Claude Code

Dispatch with Agent (Task) tool. Pass `subagent_type` = role name, plus `model` and `effort`.

|Tier|`model`|Notes|
|---|---|---|
|`fast`|`haiku`||
|`balanced`|`sonnet`||
|`deep`|`opus`||
|`frontier`|`fable`|Not offered: use `opus` with `effort: xhigh`|

`effort`: `low`, `medium`, `high`, `xhigh`, `max`. This skill = explicit instruction to set it.

## OpenCode

Dispatch with Task tool, `subagent_type` = `agents-crew/<role>` (installer namespaces agents). OpenCode sets model per agent, not per call. For routing to apply, put model per role in `opencode.json`:

```json
{
  "agent": {
    "agents-crew/crew-scout":     { "model": "<provider>/<fast-model>" },
    "agents-crew/crew-builder":   { "model": "<provider>/<balanced-model>" },
    "agents-crew/crew-architect": { "model": "<provider>/<deep-model>" }
  }
}
```

Without that config every role runs on session model; still use roles for focus and context isolation.

## Codex

Plugins cannot ship subagents. Run loop sequentially in own thread (see SKILL.md section 7). Match reasoning effort to phase: `low` scouting and docs, `medium` building and tests, `high` design, debugging, review, security.
