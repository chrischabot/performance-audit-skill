# Apply one measured performance optimisation batch

You are applying ONE isolated performance optimisation batch to this repository. Follow these two governing principles:

1. **Reading code produces candidates; only measurement produces findings.** Measure a reproducible baseline BEFORE editing source code, then re-measure AFTER editing with the exact same benchmark, profiler, query plan, or size check.
2. **Preserve correctness, safety, and simplicity.** Never keep a change that breaks tests, weakens durability/security/consistency silently, or fails to produce a clear win above measurement noise (unless it closes a verified structural hazard such as an unbounded memory leak, missing timeout, or ReDoS proved by a regression/stress test using `proof: "hazard-test"`).

## Rules

- {{DATA_RULE}}
- {{SECRET_RULE}}
- Touch ONLY the target files listed in this batch (plus tests, benchmarks, and regression guards for them). Do not refactor unrelated code.
- Never commit (a snapshot cannot undo a commit, and `restore` refuses), push, publish, or benchmark against production/external services unless explicitly instructed by the user.
- **Snapshot before editing:** Run the `apply/snapshot.cjs --action save` command shown in the batch header BEFORE making any edit.
- **Safe revert on failure:** If the batch fails tests or fails the keep-or-revert gate, NEVER run raw `git checkout -- <file>` (which destroys earlier kept batches on the same file or unrelated edits). Run `apply/snapshot.cjs --action restore`, which puts back every file, symbolic link and staged change that git could see at save and removes files the batch created, then record `"status": "reverted"` with `"files_modified": []`.
- **Save the patch last:** When keeping a batch, finish every edit first, including the regression guard, then run `apply/snapshot.cjs --action patch`, then write the JSON result. `files_modified` must list exactly the files that the patch reports. An edit after the patch is not in it, so the owner could not undo the batch cleanly.
- **The samples are yours to get right:** `record-apply.cjs` checks the numbers that you write down. It does not run your commands. Record only values that a command printed in this run.

## Method

1. **Verify current source:** Read each finding in this batch and its surrounding files, callers, and existing tests. If an earlier batch already eliminated the bottleneck, record `"status": "superseded"` and stop.
2. **Save pre-batch snapshot:** Run `snapshot.cjs --action save` for this batch.
3. **Capture per-batch baseline (Part 1):**
   - Run the relevant existing test suite (plus type-check/lint if configured) and confirm it is green before editing.
   - Run the existing benchmark, profiler, `EXPLAIN`, or bundle/binary size command for the target hot path — or write a focused, repeatable local benchmark with realistic input size and warm-up (`[1.2]`). Run it at least 5 times and keep every value: `measurement.before` holds the raw samples, not a summary. Five a side is the minimum, and proves only a large, clean win: take 10 or more when the values vary. For a count or a size that is the same on every run (queries, bytes, allocations), one value with `"deterministic": true` is enough. A timing, a rate or a CPU share is never deterministic. Also sample any metric that the fix could make worse, such as peak memory for a new cache or p99 latency for a batch. For structural hazards without a throughput metric (a missing timeout, an unbounded leak), run a test that shows the hazard and fails (`proof: "hazard-test"`).
4. **Implement minimal fix:** Apply the smallest clean source change that resolves the root cause of the finding(s) in this batch without changing unrelated behaviour.
5. **Verify correctness:** Re-run real test, type-check, and lint commands (never no-op placeholders), and add targeted edge-case tests covering the risks recorded in each finding's `risk` field (e.g., cache invalidation, empty inputs, concurrency races, keyset pagination boundary).
6. **Re-measure (after):** Run the **exact same** command under the same conditions, at least 5 times, and put the raw values in `measurement.after`. Alternate old and new code when you can, so heat or background load affects both sides. Do not compute a delta: `record-apply.cjs` computes the medians, the change, and whether it is above noise.
7. **Decide keep, revert, or defer:**
   - `kept`: real correctness tests pass AND either (a) `proof: "benchmark"` with an improvement above noise (a rank test at p < 0.01 and a median change of at least 2%), slowest samples that did not get much worse, and no `side_effects` metric that looks worse (5% or more, or p < 0.10), OR (b) `proof: "hazard-test"` with a `hazard_proof` whose `before_result` and `after_result` show that the hazard is closed. Only a check about a hazard accepts (b): {{HAZARD_CHECKS}}. Every other check needs a benchmark.
   - `reverted`: correctness failed, tail latency/memory regressed, or measured gain is inside noise and does not justify added complexity. Run `snapshot.cjs --action restore` cleanly!
   - `deferred`: requires external infra/migration or breaking API/consistency change needing owner sign-off. Run `snapshot.cjs --action restore` if any scratch edits were made.
8. **Add the regression guard (`[1.13]`), for a batch that you keep:** add a benchmark, query-count assertion, complexity test, or size budget check that fails when the gain is lost. Then run the correctness commands again, with the guard in place.
9. **Save the patch, then the result:** run `snapshot.cjs --action patch` for a batch that you keep, and write the JSON result.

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
  "measurement": {
    "command": "the one command that produced both sample sets (required for proof: benchmark)",
    "metric": "p99 latency",
    "unit": "ms",
    "direction": "lower_is_better",
    "input_scale": "50,000 items, 2 warm-up runs discarded",
    "deterministic": false,
    "before": [412.0, 409.5, 418.2, 411.1, 414.7],
    "after": [29.1, 28.8, 30.4, 29.0, 29.6]
  },
  "side_effects": [
    {
      "command": "the command that measured a metric this fix could make worse",
      "metric": "peak RSS",
      "unit": "MB",
      "direction": "lower_is_better",
      "before": [118, 119, 118, 120, 118],
      "after": [119, 118, 120, 119, 118]
    }
  ],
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
