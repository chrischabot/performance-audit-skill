# Engineering report: performance-audit-skill

Written by an `init` run of the good-engineering skill on 2026-12-18. `state.json` next to this file holds the status and evidence of every control.

## Stack

JavaScript (CommonJS) checked by TypeScript through JSDoc, and one Python file for Oh My Pi. The product in `skills/` has no dependencies and runs on Node.js 18. Development tools are pinned in `package-lock.json` and `.nvmrc`.

## Posture

| Pillar | Before | Now |
|---|---|---|
| Codebase shape | 0 of 5 | 4 of 4 |
| Static analysis | 0 of 6 | 6 of 6 |
| Testing | 0 of 6 | 6 of 6 |
| Formal methods | 0 of 3 | 1 of 1 |
| Runtime | 0 of 5 | 4 of 4 |
| Feedback loop | 0 of 5 | 5 of 5 |
| Agent judgment | 0 of 2 | 2 of 2 |

28 controls are active and 4 do not apply (codemods, model checking, proofs, observability); `state.json` says why. There are no baselines to pay down: type escapes, oversized modules and TODO markers are all 0.

## Guardrails, and the fault that each one caught

`sh scripts/ready.sh` runs all of these except the last two, and CI runs the same script. Each fault was planted in a copy of the repository, and the check had to pass before it and fail after it.

| Check | Planted fault |
|---|---|
| Biome format, lint | A badly spaced list; an unused variable |
| Ruff, ShellCheck, actionlint | A late import; an unquoted `rm -rf`; a misspelt `runs-on` |
| `tsc` strict, Node.js 18 library | A number passed as a path; `toSorted`, which Node.js 18 does not have |
| `lint/rules.cjs` | `main` run before `module.exports`; an npm package required by the skill. Six rules, each with a failing example in `tests/lint/` |
| `lint/shape.cjs` | An `any`; a module of 820 lines |
| `lint/text.cjs` | A right-to-left override in the README; origin-story wording |
| Import layers | `lib/` requiring a workflow; an import cycle |
| Dead exports, Knip | An export and a file that nothing uses |
| Gitleaks | A cloud key in an untracked file |
| Contract tests | An option that does not exist, in a document; a broken link; a severity that only the schema knows |
| Golden tests | A renamed heading in the final report |
| Model test of snapshots | The git index not restored |
| Property tests | The rank test turned round |
| Fault injection | A killed agent whose child process survives |
| Scaling benchmark | The full scan that `merge-units.cjs` had until this run, and a nested loop in the planner. It counts block executions instead of time: both show as exactly 16.0x for 4x the input, with the line. Three timing versions came first and were too noisy to trust |
| Mutation tests (`npm run mutation`) | 1,295 mutants, 81% detected; under 80% fails. Tests for the side-effect and slowest-sample rules were added after that run |
| Evals (`evals/`) | Not fault-tested: the first run found 9 of 9 planted bottlenecks and flagged no decoy |

`npm audit` is in the gate at level `high`. It was not fault-tested.

## Defects that the new checks exposed, now fixed

- **Restoring a reverted batch could damage files.** `snapshot.cjs` wrote through symbolic links into other files, left edits in untracked files (such as a benchmark from an earlier kept batch), and failed on staged files.
- **A gain inside noise counted as a win.** `record-apply.cjs` accepted 410 ms to 409.9 ms, and a batch that had changed nothing.
- **A denied directory could be read.** With opencode, `--deny` on a directory that was also named with `--read` had no effect.
- **Merging was quadratic.** 8,000 findings took 2.8 s, and now take 0.3 s.
- **Crashes** on a Claude event with plain text content, on `null` entries in a baseline or an inventory, and on emoji in quoted paths.
- **Silent gaps:** reports did not say that symbolic links were skipped or that baseline findings were dropped.

## Defects that an outside review found, now fixed

Gemini 4 Neon read the whole skill after this run. Each point below was confirmed against the code or the upstream documentation before it was fixed, and has a regression test, except the advice.

- **The apply gate could be talked round.** It took one timing sample as proof, a "hazard test" for a check about speed, and a side effect that was 38% worse. With tied samples it accepted p = 0.024 as p < 0.01. It now computes the exact test with ties, looks at the slowest samples, and uses a lower bar for harm than for a win.
- **The apply steps contradicted each other.** The regression guard was added after the patch was saved, so the record was rejected.
- **Restore** stopped on a nested git repository and widened private file modes.
- **Checks were chosen badly.** `JSON.stringify`, `ORDER BY` and `opt-level` never matched their signals. A C# service got no advice, and a Java service got browser advice. A stock `postgresql.conf` was skipped.
- **Findings were lost or changed in merging.** Two defects with one title in a file became one, a finding inherited the condition of the one it replaced, and unverified locations lost their mark.
- **The CI examples** never posted a comment and started the agent without the read-only limits. A test now runs both diff-review examples, with a stub agent.
- **Advice was out of date** for nginx, Django, SQLAlchemy, Prisma, Go, Next.js and Vite, and lacked warnings for reader-writer locks, `mmap` and `sendfile` over TLS.

## Defects that the first real audit found, now fixed

Gemini 4 Neon used the version of that morning on a C++ game of 1,590 files, in a checkout that other agents were editing too. It kept 7 of its first 12 batches: six cut time by 6% to 66%, one cut memory by 1.4%. One of them (`a031`) had three samples that overlap the old version, which the gate now refuses. The logs of that run showed the points below.

- **A revert could take someone else's work with it.** `restore` put back every changed file of the checkout, deleted files that were new since the save, and reset files that somebody else had begun to edit. It now touches only the files of the batch, and lists the others.
- **The second check never saw a profile that lay outside the repository.**
- **`report.md` stopped after 200 findings** without saying so.
- **Checks for the wrong kind of program.** 207 of 212 units got database checks and 88 got browser checks. With the same files the numbers are now 13 and 0.
- **The agent wrote its own tools**: a benchmark script that alternates the versions, some 15 progress queries, and shell pipelines that a restart broke. `run-bench.cjs`, `status.cjs` and `run-audit.cjs` replace them.
- **The estimate was wrong by a factor of three**: 1.6 hours became 5.2. It is recalibrated from this run.
- **It took all day.** The audit read everything, for 5.2 hours. Then one agent went through 81 batches one at a time, with 84 builds, 159 test runs and 82 benchmarks in the first 4.4 hours, and other work had to wait for a quiet machine. Both now have a time limit of one hour. The audit starts with the files that are most likely to matter: in that repository, the part that 12 agents read in an hour held 65 of the 120 high findings. Fixing is done by several agents side by side, followed by one build, one test run and one benchmark. That run went over to working side by side itself, and most of its last 16 batches were edited in about 8 minutes.
- **It fixed more than what mattered.** Side by side on a quiet machine, the finished build used 66% less CPU for frame updates, 38% less for the test swarm with 87% less memory, and 8% less for combat. The settlement and weekly benchmarks did not change beyond noise. The large gains that can be traced come from findings of high severity. What the 316 fixes of medium severity added was not measured. The default is now high severity only, and `--done` lets a later run go on.
- **Comparisons across the day misled.** The agent also compared one run at 14:07 with one at 20:13, and reported the weekly benchmark as 20% faster. The guide now says to report only what `run-bench.cjs` measured.
- **Quiet failures:** the diff review named 14 files and did not say that 762 others were left out; the report printed an undo command for 16 patches that do not exist; an Unreal test (`FolkTests.cpp`) did not count as a test.
- **Repair rounds:** fixes broke the file length limit and naming rules of the repository. The instructions now tell the agents to read those rules first.
- **Prompts and reports were too large.** Measured on the data of that run:

| Text | Before | After |
|---|---|---|
| Cross-unit prompts, all together | 13.3 MB | 2.6 MB |
| The chain prompt | 2.3 MB | 37 KB |
| `FINAL-REPORT.md` | 2.3 MB | 439 KB |
| One apply packet, on average | 27.7 KB | 11 KB |
| `SKILL.md`, read in every session | 15.0 KB | 6.6 KB |

## Limits

- The apply gate checks numbers. With `run-bench.cjs` they are measured by the script; without it an agent writes them down, and the report says which of the two happened.
- `run-audit.cjs` has run with a stub agent only, not with a real agent program.
- CI passes on GitHub since the first push (2026-12-18), on Linux only. Windows is not tested.
- The gate starts no real agent program. The evals used sub-agents of the session that wrote this.
- The container kit was built and run once by hand (planning on a read-only mount); the gate only lints it.

## Cadence

Run `maintenance` after a change to the check files or the harness adapters, and at least monthly. Run the evals and the mutation tests then too.
