# Routing table

Read when filling dispatch table.

## Tiers

|Tier|Use for|Relative cost|
|---|---|---|
|`fast`|Search, listing, summarising, mechanical edits, formatting|1x|
|`balanced`|Normal implementation, tests, docs, research, routine review|~3x|
|`deep`|Design, hard debugging, concurrency, security, tricky review|~5x|
|`frontier`|Last resort: deep failed, or wrong answer costly|highest|

## Effort levels

`low` < `medium` < `high` < `xhigh` < `max`. `xhigh` and `max` only for `deep`/`frontier` work that already failed once at `high`.

## Default route per role

|Role|Default tier|Default effort|Raise to|When to raise|
|---|---|---|---|---|
|`crew-scout`|fast|low|balanced / medium|Huge or unfamiliar codebase, unclear naming|
|`crew-researcher`|balanced|medium|deep / high|Conflicting sources, niche or very recent topic|
|`crew-architect`|deep|high|frontier / high|Irreversible decisions, many trade-offs|
|`crew-builder`|balanced|medium|deep / high|Concurrency, perf-critical, subtle invariants|
|`crew-builder`|fast|low|–|Mechanical: renames, codemods, boilerplate|
|`crew-tester`|balanced|medium|deep / medium|Flaky tests, complex fixtures|
|`crew-debugger`|deep|high|frontier / xhigh|Root cause unknown after one pass|
|`crew-reviewer`|balanced|high|deep / high|Diff > 300 lines or touches core logic|
|`crew-security`|deep|high|frontier / high|Auth, crypto, payments, multi-tenant data|
|`crew-docs`|fast|low|balanced / medium|Public API docs, migration guides|

**Small** work (1–2 files, obvious change): may drop one effort level below default. Never drop tier of `crew-security` or `crew-debugger`. Write reason in dispatch table `Why` column.

## Task-type quick map

|Subtask is…|Route to|
|---|---|
|"Where is X / what calls Y / map this folder"|scout · fast · low|
|"How does library Z do W / compare options"|researcher · balanced · medium|
|"Design / plan / choose between approaches"|architect · deep · high|
|"Implement this clear spec in these files"|builder · balanced · medium|
|"Rename / move / reformat / add boilerplate"|builder · fast · low|
|"Write or fix tests, run the suite"|tester · balanced · medium|
|"It crashes / wrong output / flaky, cause unknown"|debugger · deep · high|
|"Review this diff"|reviewer · balanced · high|
|"Is this safe?"|security · deep · high|
|"Write README / changelog / comments"|docs · fast · low|

## Escalation rules

1. Specialist fails or low-confidence output: retry **once** with better brief, same tier. Most failures are brief failures.
2. Fails again: raise **one** step, effort first, then tier.
3. Two escalations without progress: stop, ask user, with what you tried and learned.
4. Cheaper tier succeeded on similar subtask earlier in session: start there next time.

## De-escalation

`deep` specialist returns what `fast` could produce (list, rename, summary): route that subtask kind lower next time.
