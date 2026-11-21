# Routing table

Read this when you fill the dispatch table.

## Tiers

| Tier       | Use for                                                        | Relative cost |
|------------|----------------------------------------------------------------|---------------|
| `fast`     | Search, listing, summarising, mechanical edits, formatting     | 1x            |
| `balanced` | Normal implementation, tests, docs, research, routine review   | ~3x           |
| `deep`     | Design, hard debugging, concurrency, security, tricky review   | ~5x           |
| `frontier` | Last resort: deep failed, or the cost of being wrong is high   | highest       |

## Effort levels

`low` < `medium` < `high` < `xhigh` < `max`. Use `xhigh` and `max` only for
`deep`/`frontier` work that already failed once at `high`.

## Default route per role

| Role             | Default tier | Default effort | Raise to                       | When to raise |
|------------------|--------------|----------------|--------------------------------|---------------|
| `crew-scout`     | fast         | low            | balanced / medium              | Huge or unfamiliar codebase, unclear naming |
| `crew-researcher`| balanced     | medium         | deep / high                    | Conflicting sources, niche or very recent topic |
| `crew-architect` | deep         | high           | frontier / high                | Irreversible decisions, many trade-offs |
| `crew-builder`   | balanced     | medium         | deep / high                    | Concurrency, perf-critical, subtle invariants |
| `crew-builder`   | fast         | low            | –                              | Mechanical: renames, codemods, boilerplate |
| `crew-tester`    | balanced     | medium         | deep / medium                  | Flaky tests, complex fixtures |
| `crew-debugger`  | deep         | high           | frontier / xhigh               | Root cause still unknown after one pass |
| `crew-reviewer`  | balanced     | high           | deep / high                    | Diff > 300 lines or touches core logic |
| `crew-security`  | deep         | high           | frontier / high                | Auth, crypto, payments, multi-tenant data |
| `crew-docs`      | fast         | low            | balanced / medium              | Public API docs, migration guides |

For **Small** work (1–2 files, obvious change) you may drop one effort level
below the default. Never drop the tier of `crew-security` or `crew-debugger`.
Write the reason in the dispatch table's `Why` column.

## Task-type quick map

| The subtask is…                                   | Route to                        |
|---------------------------------------------------|---------------------------------|
| "Where is X / what calls Y / map this folder"     | scout · fast · low              |
| "How does library Z do W / compare options"       | researcher · balanced · medium  |
| "Design / plan / choose between approaches"       | architect · deep · high         |
| "Implement this clear spec in these files"        | builder · balanced · medium     |
| "Rename / move / reformat / add boilerplate"      | builder · fast · low            |
| "Write or fix tests, run the suite"               | tester · balanced · medium      |
| "It crashes / wrong output / flaky, cause unknown"| debugger · deep · high          |
| "Review this diff"                                | reviewer · balanced · high      |
| "Is this safe?"                                   | security · deep · high          |
| "Write README / changelog / comments"             | docs · fast · low               |

## Escalation rules

1. A specialist fails or returns low-confidence output: retry **once** with a
   better brief at the same tier. Most failures are brief failures.
2. Fails again: raise **one** step — first effort, then tier.
3. Two escalations without progress: stop and ask the user, with what you
   tried and what you learned.
4. A cheaper tier succeeded on a similar subtask earlier in the session:
   start there next time.

## De-escalation

If a `deep` specialist returns something a `fast` one could have produced
(a list, a rename, a summary), route that kind of subtask lower next time.
