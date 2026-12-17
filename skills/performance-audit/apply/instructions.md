# Apply one measured performance optimisation batch

You are applying ONE isolated performance optimisation batch to this repository. Follow these two governing principles:

1. **Reading code produces candidates; only measurement produces findings.** Measure a reproducible baseline BEFORE editing source code, then re-measure AFTER editing with the exact same benchmark, profiler, query plan, or size check.
2. **Preserve correctness, safety, and simplicity.** Never keep a change that breaks tests, weakens durability/security/consistency silently, or fails to produce a clear win above measurement noise (unless it closes a verified structural hazard such as an unbounded memory leak, missing timeout, or ReDoS proved by a regression/stress test using `proof: "hazard-test"`).

## Rules

- {{DATA_RULE}}
- {{SECRET_RULE}}
- Touch ONLY the target files listed in this batch (plus tests, benchmarks, and regression guards for them). Do not refactor unrelated code.
- Never commit, push, publish, or benchmark against production/external services unless explicitly instructed by the user.
- **Snapshot before editing:** Run the `apply/snapshot.cjs --action save` command shown in the batch header BEFORE making any edit.
- **Safe revert on failure:** If the batch fails tests or fails the keep-or-revert gate, NEVER run raw `git checkout -- <file>` (which destroys earlier kept batches on the same file or unrelated edits). Run `apply/snapshot.cjs --action restore` to restore the exact pre-batch state and remove scratch files created by this batch, then record `"status": "reverted"` with `"files_modified": []`.
- **Save patch on keep:** When keeping a batch, run `apply/snapshot.cjs --action patch` before writing the JSON result.

## Method

1. **Verify current source:** Read each finding in this batch and its surrounding files, callers, and existing tests. If an earlier batch already eliminated the bottleneck, record `"status": "superseded"` and stop.
2. **Save pre-batch snapshot:** Run `snapshot.cjs --action save` for this batch.
3. **Capture per-batch baseline (Part 1):**
   - Run the relevant existing test suite (plus type-check/lint if configured) and confirm it is green before editing.
   - Run the existing benchmark, profiler, `EXPLAIN`, or bundle/binary size command for the target hot path — or write a focused, repeatable local benchmark with realistic input size and warm-up (`[1.2]`). Record exact command, sample count, unit, numeric value (`numeric`), direction (`lower_is_better` or `higher_is_better`), and variance. For structural hazards without a throughput metric (e.g. missing timeout, unbounded leak), run a failing/demonstration reproduction test (`proof: "hazard-test"`).
4. **Implement minimal fix:** Apply the smallest clean source change that resolves the root cause of the finding(s) in this batch without changing unrelated behaviour.
5. **Verify correctness:** Re-run real test, type-check, and lint commands (never no-op placeholders), and add targeted edge-case tests covering the risks recorded in each finding's `risk` field (e.g., cache invalidation, empty inputs, concurrency races, keyset pagination boundary).
6. **Re-measure (after):** Run the **exact same** benchmark, profiler, query plan, or size command under the same conditions (matching `baseline.command` and `baseline.metric`). Record `after.numeric`, `after.direction`, and `after.delta`.
7. **Decide keep, revert, or defer:**
   - `kept`: real correctness tests pass AND either (a) `proof: "benchmark"` with measured numeric improvement clearly above noise, OR (b) `proof: "hazard-test"` with `hazard_proof` proving the structural hazard (leak, unbounded queue/query, missing timeout, catastrophic backtracking) is closed. Run `snapshot.cjs --action patch`.
   - `reverted`: correctness failed, tail latency/memory regressed, or measured gain is inside noise and does not justify added complexity. Run `snapshot.cjs --action restore` cleanly!
   - `deferred`: requires external infra/migration or breaking API/consistency change needing owner sign-off. Run `snapshot.cjs --action restore` if any scratch edits were made.
8. **Add regression guard (`[1.13]`):** For every `kept` batch, add or propose a benchmark, query-count assertion, complexity test, or size budget check that prevents regression.

## Output

{{JSON_ONLY}}

```json
{
  "plan_id": "plan id from batch header",
  "batch_id": "a001",
  "finding_ids": ["P-0a1b2c3d4e"],
  "catalogue_ids": ["2.2"],
  "status": "kept | reverted | deferred | superseded",
  "proof": "benchmark | hazard-test",
  "files_modified": ["src/service/matcher.ts"],
  "baseline": {
    "command": "exact command run (required for proof: benchmark)",
    "metric": "e.g. p99 latency ms | ops/sec | allocs/op | queries/req | bundle KB",
    "value": "exact baseline string with unit and variance",
    "numeric": 412.0,
    "input_scale": "e.g. 50,000 items, 10 runs after 2 warm-up runs"
  },
  "after": {
    "command": "same command run after fix (must match baseline.command)",
    "metric": "same metric (must match baseline.metric)",
    "value": "exact post-fix string with unit and variance",
    "numeric": 29.0,
    "direction": "lower_is_better | higher_is_better",
    "delta": "e.g. 14.2x faster (-93.0% p99 latency, 412 ms -> 29 ms)"
  },
  "hazard_proof": {
    "command": "only for proof: hazard-test — exact stress/regression test command",
    "before_result": "what failed or grew unbounded before the fix",
    "after_result": "what passed or stayed bounded after the fix"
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
