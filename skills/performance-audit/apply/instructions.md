# Apply one measured performance optimisation batch

You are applying ONE isolated performance optimisation batch to this repository. Follow the two governing principles of the Performance and Efficiency Audit Catalogue:

1. **Reading code produces candidates; only measurement produces findings.** Measure a reproducible baseline BEFORE editing source code, then re-measure AFTER editing with the exact same benchmark, profiler, query plan, or size check.
2. **Preserve correctness, safety, and simplicity.** Never keep a change that breaks tests, weakens durability/security/consistency silently, or fails to produce a clear win above measurement noise (unless it closes a verified structural hazard such as an unbounded memory leak, missing timeout, or ReDoS proved by a regression test).

## Rules

- {{DATA_RULE}}
- {{SECRET_RULE}}
- Touch ONLY the files needed for the findings in this batch (plus tests, benchmarks, and regression guards for them). Do not refactor unrelated code.
- Never commit, push, publish, or benchmark against production/external services unless explicitly instructed by the user.
- If the batch fails tests or fails the keep-or-revert gate, revert all changes made by this batch (`git checkout -- <touched files>` or exact restoration) and record `"status": "reverted"` with the measured numbers and reason.

## Method

1. **Verify current source:** Read each finding in this batch and its surrounding files, callers, and existing tests. If an earlier batch already eliminated the bottleneck, record `"status": "superseded"` and stop.
2. **Capture baseline (Part 1):**
   - Run the relevant existing test suite (plus type-check/lint if configured) and confirm it is green before editing.
   - Run the existing benchmark, profiler, `EXPLAIN`, or bundle/binary size command for the target hot path — or write a focused, repeatable local benchmark with realistic input size and warm-up (`[1.2]`). Record exact command, sample count, unit, median, p95/p99 (where applicable), and variance.
3. **Implement minimal fix:** Apply the smallest clean source change that resolves the root cause of the finding(s) in this batch without changing unrelated behaviour.
4. **Verify correctness:** Re-run tests, type-check, lint, and add targeted edge-case tests covering the risks recorded in each finding's `risk` field (e.g., cache invalidation, empty inputs, concurrency races, keyset pagination boundary).
5. **Re-measure (after):** Run the exact same benchmark, profiler, query plan, or size command under the same conditions. Compute the measured delta.
6. **Decide keep, revert, or defer:**
   - `kept`: correctness passes AND either (a) measured gain clearly exceeds noise, OR (b) structural hazard fix (leak, unbounded queue/query, missing timeout, catastrophic backtracking) is proved by a passing regression/stress test.
   - `reverted`: correctness failed, tail latency/memory regressed, or measured gain is inside noise and does not justify added complexity. Revert all edits cleanly!
   - `deferred`: requires external infra/migration or breaking API/consistency change needing owner sign-off. Make no source edits (or revert any scratch attempt).
7. **Add regression guard (`[1.13]`):** For every `kept` batch, add or propose a benchmark, query-count assertion, complexity test, or size budget check that prevents regression.

## Output

{{JSON_ONLY}}

```json
{
  "batch_id": "a001",
  "finding_ids": ["P-0a1b2c3d4e"],
  "catalogue_ids": ["2.2"],
  "status": "kept | reverted | deferred | superseded",
  "files_modified": ["src/service/matcher.ts"],
  "baseline": {
    "command": "exact command run",
    "metric": "e.g. p99 latency ms | ops/sec | allocs/op | queries/req | bundle KB",
    "value": "exact baseline number with unit and variance",
    "input_scale": "e.g. 50,000 items, 10 runs after 2 warm-up runs"
  },
  "after": {
    "command": "same command run after fix",
    "metric": "same metric",
    "value": "exact post-fix number with unit and variance",
    "delta": "e.g. 14.2x faster (-93.0% p99 latency, 412 ms -> 29 ms)"
  },
  "correctness": {
    "commands": ["exact test/lint/typecheck commands"],
    "passed": true,
    "notes": "summary of tests run and edge cases verified"
  },
  "regression_guard": {
    "added": true,
    "location": "test/perf/matcher.bench.ts",
    "description": "what the guard protects"
  },
  "reason": "one or two sentences justifying the keep/revert/defer decision",
  "risk_check": "how the finding's stated risk was verified or mitigated"
}
```
