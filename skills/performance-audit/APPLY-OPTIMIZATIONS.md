# Apply mode: measured optimisation execution

Apply mode turns verified audit findings into clean, measured, low-risk source changes protected by regression guards. It enforces both governing principles of [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md):

1. **Never optimise blind.** Record a reproducible baseline (Part 1) before editing source code, and verify every optimisation batch against that baseline.
2. **Work in leverage order, one isolated batch at a time.** Apply Tier 1 (Parts 14, 2, 3, 11) before Tier 2 (Parts 10, 8, 9, 7), before Tier 3 (Parts 4, 6, 12, 13), and touch Tier 4 (Part 5 hardware sympathy) ONLY when profiling proves the loop is hot and a benchmark confirms a win above noise.

## Authorisation and safety gates

- **Explicit user approval required.** Never enter Apply mode from a read-only audit or diff review without the user explicitly asking to apply/fix findings (or approving the apply plan).
- **Clean git state first.** Check `git status` before editing. Never discard unrelated user changes, never commit or push unless explicitly requested.
- **No external side effects.** Benchmarks and profiles run locally against representative local fixtures or synthetic workloads. Never load-test production or spend paid LLM/cloud quota without explicit approval.
- **Keep-or-revert discipline.** If a batch fails tests, introduces a correctness/durability/security risk, or fails to show a real measured improvement (or measurable complexity/resource reduction for leak/bound/unbounded-work fixes), **revert the batch cleanly** and record `status: "reverted"` in `apply-log.json`.

## Workflow

### Step 1. Plan the optimisation batches

Generate an Amdahl-prioritised, non-overlapping batch plan from a full audit (`final.json`), unit review (`findings.json`), or focused findings JSON:

```bash
node "$SKILL_DIR/apply/plan-apply.cjs" \
  --findings "$OUT/final.json" \
  --repo . \
  --out "$OUT/apply" \
  --min-severity medium
```

Options:
- `--findings <file>`: `final.json` (from `final-report.cjs`), `findings.json` (from `merge-units.cjs`), or a six-phase `findings.json` array.
- `--min-severity <critical|high|medium|low>`: lowest severity to include (default `medium`).
- `--include-unchecked`: allow unchecked findings (by default, if second-check verdicts exist, only `confirmed` findings are planned; `refuted`, `negligible`, and `unclear` findings are skipped).
- `--include-tier4`: include Part 5 hardware micro-optimisations (excluded by default until higher tiers are done and profiling proves the code hot).
- `--max-batches <n>`: cap batches in one campaign (default 10).
- `--batch-size <n>`: max findings touching the same file/component grouped into one batch (default 3; findings touching unrelated files are kept in separate batches so each measurement is attributable!).
- `--profile <file>`: path to `PERFORMANCE-PROFILE.md` (auto-detected if present).

Output: `$OUT/apply/apply-plan.json` and per-batch execution packets `$OUT/apply/packets/a001.md`, `a002.md`, ...

Show the ranked batch plan to the user (tiers, files, expected gains, risks, and excluded items) and confirm scope before editing code.

### Step 2. Establish the Part 1 baseline (before any edit)

Follow [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md):
1. Run the project's existing test, type-check, and lint suites to confirm a green starting point.
2. Discover or create a reproducible benchmark/profile covering the target hot paths (`[1.2]`):
   - Use realistic input sizes and distributions (never benchmark a 5-element array for an O(n^2) fix!).
   - Warm up JIT runtimes (V8, JVM) and run enough repetitions to measure median, p95/p99, and variance (relative standard deviation).
   - Capture the matching profiler view where relevant: CPU flame graph (`[1.3]`), off-CPU trace (`[1.4]`), allocation/heap profile (`[1.5]`), syscall count (`[1.6]`), `EXPLAIN (ANALYZE, BUFFERS)` (`[10.3]`), or bundle/binary size (`[13.2]`).
3. Record exact commands, environment, input sizes, and baseline metrics in `$OUT/apply/baseline-metrics.json` (or inside each batch entry in `apply-log.json`).

### Step 3. Execute one batch at a time

For each batch (`a001`, `a002`, ...), in order:

1. **Read the batch packet** (`$OUT/apply/packets/a001.md`) and the target files + callers + tests completely.
2. **Verify the bottleneck still holds** in the current working tree (earlier batches may have eliminated or reshaped it — if so, record `status: "superseded"`).
3. **Implement the smallest effective fix** that removes the bottleneck while preserving all observable behaviour, edge cases, error semantics, durability, and security boundaries.
4. **Verify correctness:** run the project's tests, type-check, and lint. Add unit tests for any subtle edge case introduced by the optimisation (e.g., cache invalidation, cursor pagination boundary, batch empty-input edge case, bounded ring-buffer wraparound).
5. **Re-measure against the Part 1 baseline:** run the exact same benchmark/profiler/query-plan/bundle check under the same conditions. Compute the delta (speedup factor, latency percentile delta, allocation/RSS reduction, query count reduction, or bundle KB reduction).
6. **Apply the keep-or-revert gate:**
   - **Keep (`kept`)** when correctness checks pass AND either:
     - Measured performance/resource usage improves clearly above measurement variance, OR
     - The fix closes a verified structural hazard (e.g. unbounded memory leak `[4.5]`/`[3.2]`, missing timeout `[8.8]`, missing concurrency cap `[6.8]`, or catastrophic regex `[2.9]`) verified by a stress/regression test.
   - **Revert (`reverted`)** when correctness fails, tail latency or memory regresses unacceptably, or the measured gain falls within noise and does not justify the added complexity. Restore modified files cleanly!
   - **Defer (`deferred`)** when applying requires external infrastructure/schema migration or a product trade-off (e.g., relaxing consistency `[11.5]` or changing an API contract) that needs owner approval.
7. **Add a regression guard (`[1.13]`):** whenever feasible, add a benchmark, query-count assertion, allocation/size budget check, or complexity test so the gain stays protected.
8. **Record the batch result** in `$OUT/apply/results/a001.json` (conforming to `apply-schema.json`).

### Step 4. Validate and generate the Apply Report

After all batches finish (or stop early), run:

```bash
node "$SKILL_DIR/apply/record-apply.cjs" \
  --plan "$OUT/apply/apply-plan.json" \
  --results "$OUT/apply/results" \
  --out "$OUT/apply" \
  --repo .
```

`record-apply.cjs` validates every batch record against `apply-schema.json`, checks that every `kept` batch has both correctness verification and before/after measurement (or hazard-test proof), flags unmeasured claims as gaps, and writes:
- `$OUT/apply/apply-log.json` — structured machine-readable optimisation ledger
- `$OUT/apply/APPLY-REPORT.md` — human-readable summary table of kept wins (with before -> after numbers), reverted attempts, deferred owner decisions, regression guards added, and remaining gaps.
