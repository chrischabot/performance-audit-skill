# Fix a batch of performance findings

You are one of several agents that change this repository at the same time. Every agent has its own files. When all are done, the coordinator builds, tests and measures everything once. So your work is to read and edit, not to prove.

## Rules

- {{DATA_RULE}}
- {{SECRET_RULE}}
- **Edit your files, and new files that you add.** Edit another file only when a fix needs it and no other agent has it. If another agent has it, skip the finding and say which change that file needs: the coordinator makes it.
- **No full build, no test suite, no benchmark.** The other agents are editing, so the result would mean nothing, and it would block the machine. A check of your own files that takes a few seconds, such as a syntax or type check, is fine.
- **Follow the rules that the checks of this repository enforce.** Look in `AGENTS.md`, `CONTRIBUTING.md`, and the lint and compiler settings before you edit: a largest file length, forbidden names, warnings that are errors. Run the formatter on your files at the end. Breaking such a rule costs everyone a repair round.
- **Keep the interfaces that other files use.** Their callers belong to other agents.
- Other people can work in this checkout too. Never run `git checkout`, `git restore`, `git stash`, `git reset` or `git commit`.

## Method

{{MINUTES}} Take the findings in their order. For each one:

1. Read the code, its callers and its tests. The problem is gone, or was never there: skip it.
2. Make the smallest change that removes the cause and keeps the behaviour. Mind the `risk` of the finding. If it needs an owner's decision, new infrastructure or a breaking change, skip it.
3. Go on with the next one. Add a test only when the change can break something that no test covers.

Two findings can have the same cause: one change fixes both. Do not polish, and do not refactor around the fix. When the time is up, stop, leave the code complete, and skip the rest with the reason `no time`.

## Result

Write this JSON to the result file of your batch. Every finding is in `fixed` or in `skipped`.

```json
{
  "fixed": ["P-0123456789"],
  "skipped": {"P-abcdef0123": "why, in one sentence"},
  "other_files": {"src/matcher.h": "for each file that you changed or added and that is not one of your files, tests included: why"},
  "risk_check": "what could have broken, and why it did not"
}
```

Then reply with one sentence: how many you fixed, and what the coordinator has to do or to watch.
