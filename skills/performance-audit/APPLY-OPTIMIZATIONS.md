# Apply mode

Apply mode fixes the findings of an audit. Several agents edit at the same time, each in its own files. Then the project is built, tested and measured **once**, with all changes in it. The whole run has a time limit, one hour by default.

Do not build, test or measure for each finding. The first large run did, and needed four and a half hours for 62 batches, while other work had to wait for the machine. Then it changed to the way described here, and finished the other 400 findings in less than two hours, tests included.

It edits source code, so start it only when the user asked for it.

| Step | Who | Time | The machine is |
|---|---|---|---|
| 1. Plan and save | You | 5 min | free |
| 2. Fix | One agent for each batch, all at the same time | up to 35 min | free: reading and editing only |
| 3. Build, test, measure | You | about 20 min | busy: tell others who use it |
| 4. Report | You | 2 min | free |

A compiled project with hundreds of changed files needs more for step 3: that run took 50 minutes.

## 1. Plan and save

```bash
node "$SKILL_DIR/apply/plan-apply.cjs" --findings "$OUT/final.json" --repo . --out "$OUT/apply" --minutes 60 --parallel 6
```

This picks the most severe findings that fit into the time, and divides them into batches that share no file. Show the user how many findings are in the plan and how many are not, and agree on it.

- `--minutes <n>`: the time limit. `0` plans everything.
- `--parallel <n>`: the number of agents. More agents fix more in the same time.
- `--min-severity <level>` (default `high`). Go lower only when the user asks. In the first large run the gains that could be traced came from findings of high severity, and nothing showed what 316 fixes of medium severity added.
- `--done <apply-log.json>` (repeatable): leaves out what an earlier run fixed, reverted or found to be gone.
- `--exclude <path>` (repeatable; a `*` at the end matches the rest): for example files that someone else is working on.
- `--allow-dirty`: the checkout has uncommitted changes, yours or of others. They stay as they are.
- `--allow-stale`: the audit has no `baseline.json`, and the commit has changed since.
- `--include-unchecked`, `--include-conditional`, `--include-tier4`: findings that no second agent confirmed, that depend on an outside fact, or that tune hardware details.

Then save the old state. It is what you compare with and go back to:

```bash
APPLY=(--plan "$OUT/apply/apply-plan.json" --repo .)
node "$SKILL_DIR/apply/snapshot.cjs" "${APPLY[@]}" --batch all --action save
```

Build the old version once, and copy the program, or for an interpreted language the source tree, out of the checkout. Keep it until the report is written: every comparison is against this one version. Pick one to three benchmarks that together run most of the code in the plan. When there is none, write one now.

## 2. Fix

Start one agent for each packet in `$OUT/apply/packets`, all at the same time. Each needs to edit files. Its prompt: `Do what <absolute path of the packet> says. Read it to the end first.` An agent writes its result to `$OUT/apply/results/<batch>.json`.

Wait for all of them, but not longer than the time in the plan. Then make the few changes that they left to you because they span the files of two agents, or leave them out. Add such a file to `other_files` in the result of one of the batches.

## 3. Build, test, measure

```bash
node "$SKILL_DIR/apply/run-bench.cjs" "${APPLY[@]}" --name combat --before "/tmp/old/bench 32" --after "build/bench 32" --metric cpu --metric rss --same-output "/digest=\w+/"
```

1. Build. Repair compile errors yourself: they are small.
2. Run the full test suite once.
3. Run each benchmark once with `run-bench.cjs`. It alternates the old and the new version six times, compares CPU time by default, and says `improved`, no clear change, or `WORSE`. `--same-output` checks that both versions compute the same. A program with several workers can give another result each time: use one worker for that check.

Measure when no agent and no build is running. Report only what `run-bench.cjs` measured. Numbers from the morning and the evening also differ by what else the machine did: in the first large run such a comparison showed a benchmark 20% faster, and side by side it was 2%, which is noise.

**When a test fails or a benchmark is worse**, look at the failure: it often names the file, and so the batch. Fix it, or take that batch back:

```bash
node "$SKILL_DIR/apply/snapshot.cjs" "${APPLY[@]}" --batch a003 --action restore
```

If you cannot see which batch it is, take back half of them, build and test again, and go on with the half that has the fault. Six batches need three rounds at most. Do not start to examine the findings one by one. When the time is up, take back what does not work and finish.

Then save the patches, which make it possible to undo a batch later:

```bash
node "$SKILL_DIR/apply/snapshot.cjs" "${APPLY[@]}" --batch all --action patch
```

It lists changed paths that belong to no batch. Those are the work of others, or a file that an agent forgot to name.

Add a guard against the return of the problem only where it is cheap: one benchmark with a limit, or one test that counts queries or allocations, for the whole run.

## 4. Report

Write `$OUT/apply/results/all.json`:

```json
{
  "correctness": {"commands": ["the build and test commands that ran"], "passed": true},
  "reverted": {"a003": "why, for each batch that you took back"}
}
```

```bash
node "$SKILL_DIR/apply/record-apply.cjs" "${APPLY[@]}" --results "$OUT/apply/results" --out "$OUT/apply"
```

This writes `APPLY-REPORT.md`: what was fixed and what not, the measured gain of everything together, and a command that undoes each batch. It accepts the run when the tests passed, at least one benchmark improved by 2% or more with a chance below 1% that it is noise, and no benchmark may be worse. Exit status 3 means that something is missing.

Tell the user the gain, what was left out, and that the gain belongs to all changes together: some of them may add nothing. Do not commit unless the user asks. For the findings that did not fit, plan again with `--done "$OUT/apply/apply-log.json"` and a new `--out`.

## Prove one change on its own

Do this only when the user wants to know what a single change is worth, or when it makes the code clearly more complex. Run `run-bench.cjs` with the ID of the batch as `--name`. The batch is then judged by that benchmark.
