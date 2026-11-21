# Tier to model mapping per platform

Read this when you dispatch. Model names change often: if a name below is
not offered by your host, pick the closest model in the same tier and say so
in the dispatch table.

## Claude Code

Dispatch with the Agent (Task) tool. Pass `subagent_type` = the role name,
plus `model` and `effort`.

| Tier       | `model`  | Notes |
|------------|----------|-------|
| `fast`     | `haiku`  | |
| `balanced` | `sonnet` | |
| `deep`     | `opus`   | |
| `frontier` | `fable`  | If not offered, use `opus` with `effort: xhigh` |

`effort`: `low`, `medium`, `high`, `xhigh`, `max`. This skill counts as the
explicit instruction to set it.

## OpenCode

Dispatch with the Task tool and `subagent_type` = `agents-crew/<role>` (the
installer namespaces agents). OpenCode sets the model per agent, not per
call. Put a model per role in `opencode.json` if you want routing to apply:

```json
{
  "agent": {
    "agents-crew/crew-scout":     { "model": "<provider>/<fast-model>" },
    "agents-crew/crew-builder":   { "model": "<provider>/<balanced-model>" },
    "agents-crew/crew-architect": { "model": "<provider>/<deep-model>" }
  }
}
```

Without that config every role runs on the session model; still use the
roles for focus and context isolation.

## Codex

Plugins cannot ship subagents. Run the loop sequentially in your own thread
(see SKILL.md section 7). Match reasoning effort to the phase: `low` for
scouting and docs, `medium` for building and tests, `high` for design,
debugging, review and security.
