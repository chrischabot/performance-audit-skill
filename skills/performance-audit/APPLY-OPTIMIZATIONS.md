# Apply mode: measured optimisation execution

Apply mode turns verified audit findings into clean, measured, low-risk source changes protected by regression guards. It enforces both governing principles of [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md):

1. **Never optimise blind.** Record a reproducible baseline (Part 1) before editing source code, verify every optimisation batch against its pre-batch baseline, and re-verify the combined diff at the end of the run.
2. **Work in safety and leverage order, one isolated batch at a time.** Apply verified `critical` hazards first, then Tier 1 (Parts 14, 2, 3, 11), Tier 2 (Parts 10, 8, 9, 7), Tier 3 (Parts 4, 6, 12, 13, plus compiler/build config `5.8`), and touch Part 5 hardware micro-optimisations (`5.1`–`5.7`, `5.9`) ONLY when profiling proves the loop is hot and a benchmark confirms a win above noise.

## Authorisation and safety gates

- **Explicit user approval required.** Never enter Apply mode from a read-only audit or diff review without the user explicitly asking to apply/fix findings (or approving the apply plan).
- **Clean git state and matching commit enforced.** `plan-apply.cjs` verifies the working tree has no uncommitted changes and that `HEAD` matches the audited commit (override explicitly with `--allow-dirty` or `--allow-stale` only when intended). Never commit or push unless explicitly requested.
- **Confirmed findings only by default.** `plan-apply.cjs` requires second-check confirmation (`check.verdict === "confirmed"` or six-phase `status === "confirmed"`) unless `--include-unchecked` is passed, and defers conditional findings (`holds_if`) unless `--include-conditional` is passed.
- **No external side effects.** Benchmarks and profiles run locally against representative local fixtures or synthetic workloads. Never load-test production or spend paid LLM/cloud quota without explicit approval.
- **Safe per-batch snapshots and reverts.** Use `apply/snapshot.cjs` before and after every batch rather than raw `git checkout -- <file>`, so reverting a batch restores exact pre-batch file contents and removes scratch files created during that batch without wiping earlier kept batches on the same file.

## Workflow

### Step 1. Plan the optimisation batches

Generate an Amdahl-prioritised batch plan from a full audit (`final.json`), unit review (`findings.json`), or deep six-phase `findings.json`:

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

Output: `$OUT/apply/apply-plan.json` (including `plan_id`, `head_commit`, `pre_hashes`) and per-batch packets `$OUT/apply/packets/a001.md`, `a002.md`, ...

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
7. **Re-measure with the exact same command and metric:** compute the numeric delta (`baseline.numeric` -> `after.numeric`, with `direction: "lower_is_better" | "higher_is_better"`), or run the hazard reproduction test (`proof: "hazard-test"` + `hazard_proof`).
8. **Apply the keep-or-revert gate:**
   - **Keep (`kept`)** when real correctness checks pass AND either:
     - `proof: "benchmark"`: measured numeric performance/resource usage improves clearly above measurement variance, OR
     - `proof: "hazard-test"`: `hazard_proof` confirms a verified structural hazard (unbounded leak `[4.5]`/`[3.2]`, missing timeout `[8.8]`, missing concurrency cap `[6.8]`, catastrophic regex `[2.9]`) is closed.
     Save the batch patch:
     ```bash
     node "$SKILL_DIR/apply/snapshot.cjs" --plan "$OUT/apply/apply-plan.json" --batch a001 --repo . --action patch
     ```
   - **Revert (`reverted`)** when correctness fails, tail latency or memory regresses unacceptably, or the measured gain falls within noise. Restore safely without touching earlier kept batches:
     ```bash
     node "$SKILL_DIR/apply/snapshot.cjs" --plan "$OUT/apply/apply-plan.json" --batch a001 --repo . --action restore
     ```
   - **Defer (`deferred`)** when applying requires external infrastructure/schema migration or a product trade-off needing owner approval (run `--action restore` if any scratch edits were made).
9. **Add a regression guard (`[1.13]`):** add a benchmark, query-count assertion, allocation/size budget check, or complexity test so the gain stays protected.
10. **Record the batch result** in `$OUT/apply/results/a001.json` (conforming to `apply-schema.json`).

### Step 4. Validate, run whole-run verification, and generate the Apply Report

1. Validate all batch records and write the Apply Report:
   ```bash
   node "$SKILL_DIR/apply/record-apply.cjs" \
     --plan "$OUT/apply/apply-plan.json" \
     --results "$OUT/apply/results" \
     --out "$OUT/apply" \
     --repo .
   ```
   `record-apply.cjs` verifies `plan_id`, exact `batch_id`/`finding_ids`, real (non-no-op) correctness commands, allowed `files_modified` existing and changed on disk, identical before/after commands and metrics, numeric directional improvement (or `hazard_proof`), and writes `$OUT/apply/apply-log.json` and `$OUT/apply/APPLY-REPORT.md`.

2. **Whole-run verification (after all batches finish):**
   - Re-run the full test suite and run-level benchmark suite against the Step 2 baseline to confirm combined end-to-end gains and zero cross-batch regressions.
   - Run a final read-only diff review over the combined working tree (`diff-review/build-packet.cjs --head WORKTREE`) to verify the optimisations introduced no new performance regressions.
