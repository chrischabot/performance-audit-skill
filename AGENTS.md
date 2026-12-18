# Working on performance-audit-skill

`skills/performance-audit/` is what users install: prompts, check files and the scripts that run them. Everything else (`tests/`, `scripts/`, `evals/`, `benchmarks/`, `package.json`) is development tooling and never reaches a user.

## Commands

```sh
npm ci                                   # once
node scripts/affected.cjs                # inner loop: static checks and the tests that a change can reach
sh scripts/ready.sh                      # the full gate; CI runs the same script
node scripts/verify-app.cjs --out <dir>  # drive every workflow and read the reports it leaves
UPDATE_GOLDENS=1 node --test tests/integration/journey.test.cjs   # after an intended change to a report
npm run mutation                         # after a change to lib/ or its tests
```

## What the checks cannot see

- A check file or prompt is a product change. Run the [evals](evals/README.md) before and after; the tests only show that the text still parses.
- After a change to `diff-review/instructions.md`, `prompt-parts.md` or `PERFORMANCE-CLASSES.md`, run `node skills/performance-audit/diff-review/build-packet.cjs --write-host-instructions`.
- Text from a model or an audited repository is hostile until `lib/finding-rules.cjs` or `lib/sanitize.cjs` has seen it.
- When a review finds the same mistake twice, add a rule to `scripts/lint/rules.cjs` with a bad example in `tests/lint/fixtures/bad/`, and do not add a line here.
