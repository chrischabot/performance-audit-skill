# Apply mode

Apply mode turns the findings of an audit into measured changes. It works through one small batch after the other. A batch stays only when a benchmark shows its gain, or a test shows that its hazard is closed. Everything else is reverted, and that is normal: a finding is an opinion from reading code.

It edits source code, so start it only when the user asked for it.

## 1. Plan

```bash
node "$SKILL_DIR/apply/plan-apply.cjs" --findings "$OUT/final.json" --repo . --out "$OUT/apply" --min-severity high
```

This writes `apply-plan.json`, `INSTRUCTIONS.md` and one packet for each batch. The highest severity comes first, then code on a hot path of the performance profile, then the [leverage](SKILL.md) of the check. Findings with one root cause share a batch. Show the plan and what it leaves out to the user, and agree on the scope.

- `--exclude <path>` (repeatable; a `*` at the end matches the rest): files that someone else is working on. Ask before you plan.
- `--max-batches <n>` (default 10) and `--batch-size <n>` (default 3): start with the few batches that have a benchmark. They show whether the rest is worth it.
- `--allow-dirty`: the checkout has uncommitted changes, yours or of others. They stay as they are.
- `--allow-stale`: the audit has no `baseline.json`, and the commit has changed since. With a baseline this is not needed: each batch names the files that changed.
- `--include-unchecked`, `--include-conditional`, `--include-tier4`: findings that no second agent confirmed, that depend on an outside fact, or that tune hardware details.

## 2. Measure the starting point

Run the full test suite once. Then run the benchmarks of the hot paths, and keep the numbers in `$OUT/apply/baseline-metrics.json`: the report compares the whole run with them. [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md) says how to choose a workload and what to record.

On a shared machine, agree on a quiet time with the others, or measure CPU time and counts.

## 3. Work through the batches

Follow `$OUT/apply/INSTRUCTIONS.md`, one batch at a time and never two at once.

```mermaid
stateDiagram-v2
  [*] --> planned
  planned --> superseded: the problem is gone
  planned --> deferred: no benchmark reaches it, or an owner must decide
  planned --> saved: tests pass, snapshot save
  saved --> edited: smallest fix
  edited --> measured: tests pass, run-bench
  edited --> reverted: tests fail
  measured --> reverted: no gain, slower tail, or a side effect
  measured --> guarded: a real gain, guard added
  guarded --> reverted: tests fail
  guarded --> kept: snapshot patch
  reverted --> [*]: snapshot restore
  kept --> [*]
  deferred --> [*]
  superseded --> [*]
```

```bash
A=(--plan "$OUT/apply/apply-plan.json" --batch a001 --repo .)
node "$SKILL_DIR/apply/snapshot.cjs" "${A[@]}" --action save
node "$SKILL_DIR/apply/run-bench.cjs" "${A[@]}" --before "/tmp/old/bench 32" --after "build/bench 32" --metric cpu --metric rss --same-output "/digest=\w+/"
node "$SKILL_DIR/apply/snapshot.cjs" "${A[@]}" --action patch --extra tests/perf/matcher.test.ts
node "$SKILL_DIR/apply/snapshot.cjs" "${A[@]}" --action restore
```

`run-bench.cjs` alternates the two versions, so that heat and background load hit both. The first `--metric` is the one to improve. The others may not get worse.

`snapshot.cjs` saves, restores and patches the files of the batch, and those that you name with `--extra`. It lists other files that changed in the meantime and leaves them alone, because they can be the work of someone else. `--all` with `restore` puts the whole tree back. Use it only when nobody else works in the checkout.

## 4. Report

```bash
node "$SKILL_DIR/apply/record-apply.cjs" --plan "$OUT/apply/apply-plan.json" --results "$OUT/apply/results" --out "$OUT/apply" --repo .
```

The script decides from the samples, not from what the agent says. A kept batch needs:

- a gain of at least 2% in the median that has a chance below 1% to be noise (`--min-change-pct` changes the 2%);
- slowest samples that are not more than 25% worse;
- no side effect that looks worse: 5% or more, or less than 10% chance to be noise. The bar for harm is lower than the bar for a win, because a regression that ships costs more than another measurement;
- a real test command, and a patch with exactly the changed files.

It writes `APPLY-REPORT.md`, with a command that undoes each batch on its own. Exit status 3 means that a result was not accepted. The report says whether `run-bench.cjs` measured the samples or the agent reported them.

At the end, run the full test suite and the benchmarks of step 2 again. Then review the whole change with [diff review](DIFF-REVIEW.md) (`build-packet.cjs --head WORKTREE`). Do not commit unless the user asks.
