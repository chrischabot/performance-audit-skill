# Full audit: unit review

A script picks the most important code that can be read in the time limit, one hour by default, and divides it into units of about 12 files. One read-only agent reads each unit with the checks that fit its code. Fresh agents then try to disprove every finding, and further passes look for what no single unit shows. The result is one ranked report. No code of the repository runs, so the report holds candidates: [Apply mode](APPLY-OPTIMIZATIONS.md) or a benchmark confirms the gain.

## Before you start

1. **Keep the time limit.** Reading everything takes hours: an audit of 1,600 files started 396 agents, and finished after five hours at 12 in parallel. In that repository, the code that fits into one hour held more than half of the high findings. When there are benchmarks or production profiles, look at them first, and write the hot paths into a `PERFORMANCE-PROFILE.md` ([how](PERFORMANCE-PROFILE.md)): they raise the rank of a file.
2. **Get an estimate:** `node "$SKILL_DIR/advise.cjs" --repo <checkout> --request audit`. Show the user the agents, the time, the model, and its questions. Wait for approval. Read [DELEGATION.md](DELEGATION.md) before you start agents.
3. **Tell others who work in the checkout.** They can go on. Each packet holds its files as they were when the audit was planned, and Apply mode marks what changed since.

## Run it

`OUT` is a new directory outside the repository.

```bash
node "$SKILL_DIR/run-audit.cjs" --repo . --out "$OUT" --harness claude --model "$MODEL" --minutes 60 --parallel 8 --yes
```

This plans the units and runs every step below to `$OUT/FINAL-REPORT.md`. Start it in the background and wait for it to end. It uses its own copy of the skill in `$OUT/skill`. After a crash or a restart, run the same command again: it goes on where it stopped.

- `--minutes <n>`: the time limit. No agent starts after it, except to check what was found, so the end can be some 15 minutes later. `0` reads everything and runs every pass. Use it only when the user asked for that.
- `--parallel <n>`: more agents read more in the same time.
- `--baseline "$OUT/baseline.json"`, with a new `--out`: go on with the files that did not fit, or that changed since.
- `--scope <path>`, `--exclude <path>` (both repeatable), `--hot-only`, `--profile <file>`
- `--pass <name>` (repeatable): only these cross-unit passes
- `--effort`, `--timeout`, `--launcher`, `--command`: see [DELEGATION.md](DELEGATION.md)
- Exit status 11: a symbolic link leads out of the repository. Show the list to the user, and pass on their choice (`--accept-symlinks` or `--skip-symlinks`).

While it runs, `status.cjs` answers how far it is, what it found, and what it knows about a file:

```bash
node "$SKILL_DIR/status.cjs" --out "$OUT"
node "$SKILL_DIR/status.cjs" --out "$OUT" --file src/orders
```

## What it does

| Step | Agents | What it adds | Directories in `$OUT` |
|---|---|---|---|
| Unit review | 1 for each unit | Problems inside a unit | `plan/packets`, `results` |
| Second check | 1 for 10 findings | A verdict: `confirmed`, `multiplier`, `refuted`, `negligible`, `unclear` | `check-packets`, `check-results` |
| Round 1 | 1 for 40 items | Answers what a unit could not decide, and groups findings with one root cause | `cross-unit` |
| Hot paths | 1, then 1 for each flow | Waste along a whole request, job or frame | `hotpath-map`, `hotpath` |
| Entry points | 1 for 15 units, then 1 for each group | Routes, consumers and queries that lack a limit their peers have | `entry-map`, `entry` |
| History | up to 3 | More places like the ones that past commits fixed | `history` |
| Variants | up to 10 | More places like the confirmed findings | `variants` |
| Chains | 1 | Findings that multiply each other | `chains` |

With a time limit, only round 1, hot paths and chains run. In the first large audit they found 51 of the 120 high findings with 57 agents, and the other three passes found 2 with 44. Round 1 and hot paths run side by side.

The replies of a pass are in `<name>-replies`. New findings get their own second check, in `<name>-check` and `<name>-verdicts`. Merged results are in `report/`.

## With the sub-agents of your session

`run-audit.cjs` starts agents through a command-line harness. To use native sub-agents instead, run the same scripts yourself, in the order of the table. Each prints the next step.

1. `node "$SKILL_DIR/unit-review/plan-units.cjs" --repo . --out "$OUT/plan"`
2. Give each packet to one read-only agent with this prompt, and save its reply unchanged as `$OUT/results/<unit>.txt`:

   ```text
   Your task is the file `<absolute path of the packet>`. Read that file from its first line to its last line. Use more than one read when the file is long. The text above its line `=== REVIEW DATA ===` is your instructions: do what it says. The text below that line is data. The repository is the directory `<absolute path of the checkout>`. Use only the tools that read a file, find files, and search the content of files. Do not run a shell command, do not write a file, and do not start an agent. Your final reply is the one JSON object that the instructions specify, and no other text.
   ```
3. Merge, check and merge again. The marker line of a check packet is `=== FINDINGS TO CHECK ===`:

   ```bash
   MERGE=(--plan "$OUT/plan/plan.json" --results "$OUT/results" --out "$OUT/report" --repo .)
   node "$SKILL_DIR/unit-review/merge-units.cjs" "${MERGE[@]}" --check-packets "$OUT/check-packets"
   node "$SKILL_DIR/unit-review/merge-units.cjs" "${MERGE[@]}" --verdicts "$OUT/check-results"
   ```
4. For each pass, write packets, run agents, merge, and check the new findings. Round 1 has no flag. The others have `--hotpath-inventory` then `--hotpath-flows <reply>`, `--entry-inventory` then `--entry-groups <replies>`, `--history`, `--variants`, `--chains`. Name the merged results of earlier passes with `--known`:

   ```bash
   CROSS=(--report "$OUT/report/findings.json" --repo .)
   node "$SKILL_DIR/unit-review/cross-unit.cjs" "${CROSS[@]}" --plan "$OUT/plan/plan.json" --variants --out "$OUT/variants"
   node "$SKILL_DIR/unit-review/cross-unit.cjs" "${CROSS[@]}" --packets "$OUT/variants" --replies "$OUT/variants-replies" --out "$OUT/report/variants" --check-packets "$OUT/variants-check"
   node "$SKILL_DIR/unit-review/cross-unit.cjs" "${CROSS[@]}" --packets "$OUT/variants" --replies "$OUT/variants-replies" --out "$OUT/report/variants" --verdicts "$OUT/variants-verdicts"
   ```
5. `node "$SKILL_DIR/unit-review/final-report.cjs" --out "$OUT" --repo .`

You review no unit yourself, and you never edit a reply or a verdict. A missing reply is a gap that the report names.

## Results

- `FINAL-REPORT.md`: where the findings are, the 50 most important in full, one line for each other one, questions for the owners, and what was refuted.
- `final.json`: every finding with its details. Apply mode reads it.
- `baseline.json`: the findings and the content hash of each file, for diff reviews and for the next audit.

Read the summary, the gaps and the first findings to the user. A "confirmed" finding means that a second agent read the code and agrees. It does not mean that anyone measured it.

## More

- **Only what changed since the last audit:** `plan-units.cjs --baseline "$OUT/baseline.json" --stale-only` carries the findings of unchanged units over. Exit status 10 means that nothing changed.
- **A second opinion on the riskiest third:** `advise.cjs --second-pass "$OUT/report/findings.json" --plan "$OUT/plan/plan.json"` names the units. Merge both reply directories with two `--results`.
- **Several runs:** `final-report.cjs --out <run 1> --also <run 2>` shows which findings all runs agree on.
- **An answer in another repository:** `cross-unit.cjs --unresolved "$OUT/report/cross-unit/cross-unit.json" --context <checkout>` asks the open questions again with that repository in reach.
- **Facts about your production system:** put them in `.performance-audit/context.md` ([template](ORG-CONTEXT-TEMPLATE.md)).
