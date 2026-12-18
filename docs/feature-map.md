# Feature map

What a user can do with the skill, how an agent reaches it, and what proves that it works. A user speaks to their agent; the agent runs the scripts in `skills/performance-audit/`.

`node scripts/verify-app.cjs --out <dir>` drives every row marked **journey** on a small repository, in 14 steps, and leaves the reports there to read. The scripts, git, the fix and its benchmark are real; a fixed stub answers in place of the model. How well a model reviews is measured separately by the [evals](../evals/README.md).

| ID | A user asks for | Reached through | What proves it works |
|---|---|---|---|
| `advise` | "What would an audit of this repository cost?" | `advise.cjs --repo <dir>` | journey, `tests/goldens/advice.txt` |
| `audit` | "Performance audit this codebase" | `run-audit.cjs`: every step below with one command | journey: it asks first, runs every pass, and resumes after losing replies and reports with the same result |
| `audit.status` | "How far is it? What about this file?" | `status.cjs` | journey, `tests/goldens/status.txt` |
| `audit.plan` | "You have an hour" (`--minutes`: the units that fit) | `unit-review/plan-units.cjs` | journey; `tests/integration/unit-review.test.cjs`; `tests/integration/time-limit.test.cjs` leaves files out, and reads them in the next run |
| `audit.review` | (the agents that read each unit) | `delegate/run-agents.cjs`, or the session's own sub-agents | journey; `tests/integration/run-agents.test.cjs` for the limits of each harness |
| `audit.merge` | A list of checked findings | `unit-review/merge-units.cjs` | journey, `tests/goldens/unit-report.md` |
| `audit.cross-unit` | Findings that span files | `unit-review/cross-unit.cjs` | journey (every pass); `tests/integration/unit-review.test.cjs` |
| `audit.report` | One ranked report | `unit-review/final-report.cjs` | journey, `tests/goldens/final-report.md` |
| `diff.review` | "Performance review of this branch" | `diff-review/build-packet.cjs`, then `diff-review/gate.cjs` | journey blocks a second query per row, `tests/goldens/diff-comment.md`; `tests/integration/diff-review.test.cjs` |
| `apply.plan` | "Fix the findings" (batches for agents that work side by side) | `apply/plan-apply.cjs` | journey, `tests/goldens/apply-packet-a001.md`; `tests/integration/apply.test.cjs`: no two batches share a file |
| `apply.revert` | A failed attempt leaves no trace | `apply/snapshot.cjs --action save`, `restore`, `patch` | journey, with someone else editing the same checkout; `tests/property/snapshot-restore.model.test.cjs` compares it with a model over random edits |
| `apply.measure` | "Is it really faster?" | `apply/run-bench.cjs` | journey; `tests/integration/run-bench.test.cjs` |
| `apply.record` | Proof that the changes together are faster | `apply/record-apply.cjs` | journey, `tests/goldens/apply-report.md`; `tests/property/benchmark-stats.property.test.cjs` |
| `deep.ledger` | "Deep audit, lane by lane" | `validate-coverage-ledger.cjs`, `validate-findings.cjs` | `tests/integration/validators.test.cjs` |
| `profile` | "Write a PERFORMANCE-PROFILE.md" | `PERFORMANCE-PROFILE.md` in the skill | Read by the planner in the journey; no script writes it |
| `container` | Run it isolated from the host | `containers/run.sh` | By hand, see [containers/README.md](../containers/README.md); the gate only lints it |

Add a row when a workflow ships, and delete it when one is removed. `tests/contract/docs-and-scripts.test.cjs` fails when a script is missing here.
