# Apply mode: measured optimisation execution

Apply mode turns verified audit findings into clean, measured, low-risk source changes protected by regression guards. It enforces both governing principles of [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md):

1. **Never optimise blind.** Record a reproducible baseline (Part 1) before editing source code, verify every optimisation batch against its pre-batch baseline, and re-verify the combined diff at the end of the run.
2. **Work in safety and leverage order, one isolated batch at a time.** Apply the highest verified severity first, because severity states how much the fix is worth in this repository. Within one severity, go by leverage: Tier 1 (Parts 14, 2, 3, 11), Tier 2 (Parts 10, 8, 9, 7), Tier 3 (Parts 4, 6, 12, 13, plus compiler/build config `5.8`), and touch Part 5 hardware micro-optimisations (`5.1`–`5.7`, `5.9`) ONLY when profiling proves the loop is hot and a benchmark confirms a win above noise.

## Authorisation and safety gates

- **Explicit user approval required.** Never enter Apply mode from a read-only audit or diff review without the user explicitly asking to apply/fix findings (or approving the apply plan).
- **Clean git state and matching commit enforced.** `plan-apply.cjs` verifies the working tree has no uncommitted changes and that `HEAD` matches the audited commit (override explicitly with `--allow-dirty` or `--allow-stale` only when intended). Never commit or push unless explicitly requested.
- **Confirmed findings only by default.** `plan-apply.cjs` requires second-check confirmation (`check.verdict === "confirmed"` or six-phase `status === "confirmed"`) unless `--include-unchecked` is passed, and defers conditional findings (`holds_if`) unless `--include-conditional` is passed.
- **No external side effects.** Benchmarks and profiles run locally against representative local fixtures or synthetic workloads. Never load-test production or spend paid LLM/cloud quota without explicit approval.
- **Safe per-batch snapshots and reverts.** Use `apply/snapshot.cjs` before and after every batch rather than raw `git checkout -- <file>`, so reverting a batch puts the working tree and the index back exactly as they were, including untracked files and your own uncommitted work. Files that git ignores are not covered.

## Workflow

### Step 1. Plan the optimisation batches

Generate a batch plan, ranked by severity and leverage, from a full audit (`final.json`), unit review (`findings.json`), or deep six-phase `findings.json`:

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
- `--include-unchecked`: allow unchecked findings (excluded by default so unverified candidates are never applied silently).
- `--include-conditional`: include findings with an external `holds_if` condition (deferred by default until the condition is verified).
- `--include-tier4`: include Part 5 hardware micro-optimisations (`5.1`–`5.7`, `5.9`; compiler/build config `5.8` is already included by default).
- `--allow-dirty` / `--allow-stale`: override clean-worktree or matching-commit checks when intentionally applying against a modified checkout.
- `--max-batches <n>`: cap batches in one campaign (default 10; overflow findings are recorded in `skipped`).
- `--batch-size <n>`: max findings per batch (default 3). Root-cause `groups` from `final.json` stay together in multi-file batches; ungrouped findings group by `(file, impact_tier)` so different tiers are never mixed, and all batches are ordered globally by priority.
- `--profile <file>`: path to `PERFORMANCE-PROFILE.md` (auto-detected if present).

Output: `$OUT/apply/apply-plan.json` (including `plan_id` and `head_commit`) and per-batch packets `$OUT/apply/packets/a001.md`, `a002.md`, ...

Show the ranked batch plan to the user (tiers, files, expected gains, risks, and excluded items) and confirm scope before editing code.

### Step 2. Establish the run-level Part 1 baseline (before any edit)

Follow [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md):
1. Run the project's full test, type-check, and lint suites to confirm a green starting point.
2. Discover or create reproducible local benchmarks/profiles covering the target hot paths (`[1.2]`):
   - Use realistic input sizes and distributions (never benchmark a 5-element array for an O(n^2) fix!).
   - Warm up JIT runtimes (V8, JVM) and run enough repetitions to measure median, p95/p99, and variance.
   - Capture the matching profiler view where relevant: CPU flame graph (`[1.3]`), off-CPU trace (`[1.4]`), allocation/heap profile (`[1.5]`), syscall count (`[1.6]`), `EXPLAIN (ANALYZE, BUFFERS)` (`[10.3]`), or bundle/binary size (`[13.2]`).
3. Record exact commands, environment, input sizes, and run-level baseline metrics in `$OUT/apply/baseline-metrics.json`.

### Step 3. Execute one batch at a time

Every batch goes through these states. `kept` is the only one that leaves a change in the working tree.

```mermaid
stateDiagram-v2
  [*] --> planned: plan-apply.cjs
  planned --> superseded: an earlier batch removed the bottleneck
  planned --> saved: snapshot save
  saved --> measured_before: tests pass, baseline sampled
  measured_before --> edited: smallest fix
  edited --> measured_after: tests pass, same command sampled again
  measured_before --> deferred: needs an owner decision
  edited --> reverted: tests fail
  measured_after --> reverted: inside noise, slower tail, or a side effect regressed
  measured_after --> guarded: above noise, regression guard added
  guarded --> reverted: tests fail with the guard in place
  guarded --> kept: tests pass, snapshot patch
  reverted --> [*]: snapshot restore
  deferred --> [*]: snapshot restore
  superseded --> [*]
  kept --> [*]: result recorded
```

For each batch (`a001`, `a002`, ...), in order:

1. **Read the batch packet** (`$OUT/apply/packets/a001.md`) and target files + callers + tests completely.
2. **Verify the bottleneck still holds** in the current working tree (earlier batches may have eliminated or reshaped it — if so, record `status: "superseded"`).
3. **Save a pre-batch snapshot:**
   ```bash
   node "$SKILL_DIR/apply/snapshot.cjs" --plan "$OUT/apply/apply-plan.json" --batch a001 --repo . --action save
   ```
4. **Capture the batch's immediate pre-edit baseline** (so each batch's delta is cleanly isolated from earlier kept batches).
5. **Implement the smallest effective fix** that removes the bottleneck while preserving observable behaviour, edge cases, error semantics, durability, and security boundaries.
6. **Verify correctness:** run real test, type-check, and lint commands. Add unit tests for subtle edge cases listed in each finding's `risk` field.
7. **Re-measure with the exact same command and metric:** collect at least 5 raw samples on each side into `measurement.before` and `measurement.after`, and 10 or more when the values vary (one is enough for a `deterministic` metric such as a query count, never for a timing), and sample metrics that the fix could make worse into `side_effects`; or run the hazard reproduction test (`proof: "hazard-test"` + `hazard_proof`).
8. **Apply the keep-or-revert gate:**
   - **Keep (`kept`)** when real correctness checks pass AND either:
     - `proof: "benchmark"`: the samples improve above noise, the slowest samples did not get much worse, and no `side_effects` metric looks worse, OR
     - `proof: "hazard-test"`: `hazard_proof` shows that a structural hazard is closed, for example an unbounded leak (`[4.5]`, `[3.2]`), a missing timeout (`[8.8]`), a missing concurrency cap (`[6.8]`) or a catastrophic regex (`[2.9]`). Checks about speed need a benchmark: "it is faster now" is not a hazard result.
   - **Revert (`reverted`)** when correctness fails, tail latency or memory regresses unacceptably, or the measured gain falls within noise. Restore safely without touching earlier kept batches:
     ```bash
     node "$SKILL_DIR/apply/snapshot.cjs" --plan "$OUT/apply/apply-plan.json" --batch a001 --repo . --action restore
     ```
   - **Defer (`deferred`)** when applying requires external infrastructure/schema migration or a product trade-off needing owner approval (run `--action restore` if any scratch edits were made).
9. **Add a regression guard (`[1.13]`) to a kept batch:** add a benchmark, query-count assertion, allocation/size budget check, or complexity test so the gain stays protected, and run the correctness commands again.
10. **Save the patch of a kept batch, after its last edit.** The patch is what undoes the batch later, so the guard must be in it:
   ```bash
   node "$SKILL_DIR/apply/snapshot.cjs" --plan "$OUT/apply/apply-plan.json" --batch a001 --repo . --action patch
   ```
11. **Record the batch result** in `$OUT/apply/results/a001.json` (conforming to `apply-schema.json`).

### Step 4. Validate, run whole-run verification, and generate the Apply Report

1. Validate all batch records and write the Apply Report:
   ```bash
   node "$SKILL_DIR/apply/record-apply.cjs" \
     --plan "$OUT/apply/apply-plan.json" \
     --results "$OUT/apply/results" \
     --out "$OUT/apply" \
     --repo .
   ```
   `record-apply.cjs` does not take the agent's word for a win. For every kept batch it:
   - computes the medians and the change from the raw samples, and accepts an improvement only when a one-sided rank test gives p < 0.01 and the median moved by at least 2% (`--min-change-pct`). With up to 25 samples a side the test is exact, also when values repeat;
   - rejects a win in the median that made the slowest samples more than 25% worse;
   - rejects the batch when a `side_effects` metric looks worse: 5% or more in the median, or p < 0.10. The bar is lower than for a win, because a regression that ships costs more than a second measurement;
   - rejects `deterministic` on a timing, and `hazard-test` on a check that is about speed;
   - requires a real correctness command, and a recorded patch whose files are exactly `files_modified`.

   It does not run the commands itself, so it cannot tell a measured number from an invented one. Re-run the `command` of a batch before you rely on its result.

   It writes `$OUT/apply/apply-log.json` and `$OUT/apply/APPLY-REPORT.md`, with a `git apply -R` line that undoes each kept batch on its own. Exit status 3 means that at least one result was not accepted.

2. **Whole-run verification (after all batches finish):**
   - Re-run the full test suite and run-level benchmark suite against the Step 2 baseline to confirm combined end-to-end gains and zero cross-batch regressions.
   - Run a final read-only diff review over the combined working tree (`diff-review/build-packet.cjs --head WORKTREE`) to verify the optimisations introduced no new performance regressions.
