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

The role list injected at session start is authoritative: it includes user-defined agents (called by bare name) and omits disabled ones; roles missing from this table default to balanced/medium.

## Default route per role

|Role|Default tier|Default effort|Raise to|When to raise|
|---|---|---|---|---|
|`crew-scout`|fast|low|balanced / medium|Huge or unfamiliar codebase, unclear naming|
|`crew-researcher`|balanced|medium|deep / high|Conflicting sources, niche or very recent topic|
|`crew-researcher`|fast|low|–|Single fact lookup, read one known URL|
|`crew-architect`|deep|high|frontier / high|Irreversible decisions, many trade-offs|
|`crew-builder`|balanced|medium|deep / high|Concurrency, subtle invariants|
|`crew-builder`|fast|low|–|Mechanical: renames, codemods, boilerplate|
|`crew-legend`|deep|high|frontier / high|Performance target missed at `high`, costly hot path or data-loss risk|
|`crew-designer`|deep|high|frontier / high|Whole product or brand direction, first round rejected twice|
|`crew-designer`|balanced|medium|–|Refine a chosen variant, write the build spec|
|`crew-dreamer`|deep|high|–|Not raised: new brief with another angle instead|
|`crew-ui`|balanced|medium|deep / high|Complex interaction, design-system work, hard accessibility (custom widgets, focus management)|
|`crew-ui-reviewer`|balanced|high|deep / high|Whole-app audit, design-system consistency, complex accessibility|
|`crew-pedant`|balanced|medium|deep / high|Whole product or release critique|
|`crew-tester`|balanced|medium|deep / medium|Flaky tests, complex fixtures|
|`crew-debugger`|deep|high|frontier / xhigh|Root cause unknown after one pass|
|`crew-reviewer`|balanced|high|deep / high|Diff > 300 lines or touches core logic|
|`crew-security`|deep|high|frontier / high|Auth, crypto, payments, multi-tenant data|
|`crew-hacker`|deep|high|frontier / high|Auth, crypto, payments, multi-tenant data|
|`crew-hacker`|balanced|medium|–|Retest of a stored finding|
|`crew-docs`|fast|low|balanced / medium|Public API docs, migration guides|

**Small** work (1–2 files, obvious change): may drop one effort level below default. Never drop tier of `crew-security` or `crew-debugger`. Write reason in dispatch table `Why` column.

## Task-type quick map

|Subtask is…|Route to|
|---|---|
|"Where is X / what calls Y / map this folder"|scout · fast · low|
|"Look up one fact / read this URL / latest version of X"|researcher · fast · low|
|"How does library Z do W / compare options"|researcher · balanced · medium|
|"Niche, very recent, or multi-source research; sources disagree"|researcher · deep · high|
|"Design / plan / choose between approaches"|architect · deep · high|
|"Implement this clear spec in these files"|builder · balanced · medium|
|"Rename / move / reformat / add boilerplate"|builder · fast · low|
|"Hard or performance-critical code / simplify a medium or large change"|legend · deep · high|
|"Write or fix tests, run the suite"|tester · balanced · medium|
|"It crashes / wrong output / flaky, cause unknown"|debugger · deep · high|
|"Review this diff"|reviewer · balanced · high|
|"Is this safe?"|security · deep · high|
|"Attack it / pentest / try to break it"|hacker · deep · high|
|"Retest a security finding"|hacker · balanced · medium|
|"Retest any other finding"|tester, ui-reviewer, legend or pedant by `found_by` (skill section 11) · balanced · medium|
|"Design a new screen / redesign / show me UI ideas"|designer · deep · high|
|"Tweak the variant I picked / hand it over to build"|designer · balanced · medium|
|"Build or fix UI: component, layout, styling, accessibility"|ui · balanced · medium|
|"Analyse a UI / recommend UX and accessibility changes"|ui-reviewer · balanced · high|
|"Give me creative ideas / what if / dream big"|dreamer · deep · high|
|"Tear it apart / what else to improve / nitpick everything"|pedant · balanced · medium|
|"Write README / changelog / comments"|docs · fast · low|

## Web search

Internet work (search, read pages, docs, prices, versions, news) goes to `crew-researcher`. Lead does not search itself, except one quick lookup cheaper than a brief.

- Tier by question, not by topic: one fact or one known URL → fast/low. Normal lookup or comparison → balanced/medium. Niche, very recent, conflicting or multi-step → deep/high.
- Search depth: where host search tool has a mode (e.g. `standard` / `extended`), brief says which. `standard` by default. `extended` only when standard came back thin, off-target or possibly outdated, or from start for niche facts, very recent events, prices/availability, multi-step research.
- Known URL: read it directly, no search.
- Several independent questions: one researcher, searches sent in parallel. Unrelated topics, many sources each: split into parallel researchers.
- Brief must say: question, how fresh the answer must be (date or version), search depth, max sources.
- Never put secrets, private code or personal data in queries or URLs.
- Codebase questions are not web search: route to `crew-scout`.

## Escalation rules

1. Specialist fails or low-confidence output: retry **once** with better brief, same tier. Most failures are brief failures.
2. Fails again: raise **one** step, effort first, then tier.
3. Two escalations without progress: stop, ask user, with what you tried and learned.
4. Cheaper tier succeeded on similar subtask earlier in session: start there next time.

## De-escalation

`deep` specialist returns what `fast` could produce (list, rename, summary): route that subtask kind lower next time.
