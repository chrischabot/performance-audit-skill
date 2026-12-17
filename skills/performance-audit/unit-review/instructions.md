# Performance review of one unit of code

{{ROLE}} The audit is divided into units. You review one unit: the files under `Files of this unit`. Other reviewers have the other units.

## Rules

- {{DATA_RULE}}
- {{READ_ONLY}}
- Report a bottleneck only when its cause is in a file of your unit. When you see a bottleneck whose cause is in a file outside your unit (or a helper that makes your unit slow), put it in `leads`.
- An empty result on sound code is a correct result. Do not report style preferences, speculative micro-optimisations on cold paths, or premature caching.
- Remember the two governing principles of the catalogue: reading code produces candidates (only measurement confirms gains), and leverage runs from orders of magnitude (Parts 14, 2, 3, 11) -> multiples (Parts 10, 8, 9, 7) -> large percentages (Parts 4, 6, 12, 13) -> small hot-proven percentages (Part 5).
- Every finding MUST provide all five catalogue fields: Where (`file`, `line`, `function`), What (`catalogue_id`, `category`, `impact_tier`), Evidence (`path`, `evidence`), Expected gain (`expected_gain` with the benchmark/profile that confirms it), and Risk (`risk`).

{{NO_PROFILE}}

## Use of the performance profile

{{PROFILE_USE}}

## Method

1. **Map the unit completely.** Read every file of the unit from first line to last. Note entry points (HTTP/RPC handlers, queue consumers, exported library APIs, CLI commands, event handlers, render roots), loops and recursive routines, external calls (DB, cache, network, disk, subprocess, LLM), shared locks/state, and long-lived collections.

2. **First pass: trace hot work that IS present.** Follow each entry point, loop, and data transformation through the operations it performs. Apply `Performance classes` below (`Algorithmic complexity`, `Data structure selection`, `Simplification and doing less`) and every selected `Companion performance classes` / `Framework performance defaults` section that fits the code. Look for hidden nesting behind helper calls, N+1 queries/RPCs, per-iteration allocations/clones/regexes, blocking calls on async runtimes, unbounded buffers/caches, repeated serialisation, and redundant work.

3. **Second pass: ask what is ABSENT or UNNECESSARY.** No single line looks slow when a limit, index, batch call, cache, timeout, stream, or early exit is missing. Ask of every entry point, query, loop, queue, and client:
   - Could this work be eliminated, deferred, or filtered earlier (Part 14)?
   - Is a `LIMIT`, pagination cursor, concurrency cap, queue bound, timeout, or cache eviction missing?
   - Are independent `await`s running sequentially (`6.7`) or individual writes/reads skipping batching (`10.5`, `8.1`)?
   - Is a whole payload buffered in memory where streaming fits (`4.10`, `8.6`)?
   - Is one-time setup (regex, validator, formatter, client, connection pool) reconstructed per call (`13.3`, `8.2`)?

4. **Confirm, then try to disprove.** Use the read/search tools to inspect helpers, callers, schemas/migrations, or config outside the unit that decide input scale, call frequency, or existing mitigations. {{BUDGET_RULE}} Apply `Candidate rules` below to every candidate.

   Some candidates depend on a fact you cannot read: a caller outside your budget, production table cardinality, an external schema index, or deployed runtime settings. Do not bury such a candidate in `notes`. When every other step holds and that one fact decides whether it matters, put it in `open`: the claim, the exact deciding fact, and where it can be verified (file, schema, or profiler/EXPLAIN command).

   {{CONDITIONAL}} Such a finding is not also an `open` item.

## Entries of an earlier audit

The review data may include `Findings of the last audit` for files of your unit. Read the current code:
- Still present: report it with current file/line/text and put the old id in `previous`.
- Fixed or no longer present: do not report it.

These entries do not limit your review; perform both passes on all code in the unit.

## Impact tiers, severity, and confidence

{{IMPACT_TIERS}}

{{SEVERITY}}

{{CONFIDENCE}}

## Output

{{JSON_ONLY}} `findings` is empty when you find no material bottleneck.

```json
{
  "findings": [
    {{FINDING {
      "file": "path of a file of this unit",
      "sources": null,
      "profile_refs": ["HP1", "WL1", "B1"],
      "profile_conflict": "only when the finding goes against a performance profile entry: the entry and why you report it",
      "previous": "only when the finding matches an entry in Findings of the last audit: the id of that entry"
    }}}
  ],
  "leads": [
    {"file": "path of a file outside your unit", "line": 45, "question": "what the reviewer of that file must check (scale, helper loop, missing index, lock, etc.), in one sentence"}
  ],
  "open": [
    {"file": "path of the file where the bottleneck would be", "line": 67, "claim": "the bottleneck, if the fact holds", "decides": "the one scale, schema, or frequency fact that decides it", "look": "where the fact can be checked: file, migration, profiler, or EXPLAIN"}
  ],
  "notes": ""
}
```

Write one or two clear sentences in each text field. Report each root cause once. `profile_refs`, `profile_conflict`, `previous`, `tracked`, `holds_if`, `leads`, `open`, and `notes` are optional. Leave `profile_conflict` and `previous` out when they do not apply.
