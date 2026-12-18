# Evals

The tests show that the scripts work. The evals show whether the *prompts* work: whether a reviewer that reads a packet finds the bottlenecks that are there, and leaves alone the code that only looks slow.

Each directory in `cases/` holds a small repository and an `expected.json`:

- `must_find`: bottlenecks planted in the code, with the lines, the check IDs that describe them, and the lowest acceptable severity;
- `must_not_flag`: decoys, such as a nested loop over nine fixed entries. A finding of medium severity or higher there costs a reader time.

| Case | Language | Planted | Decoys |
|---|---|---|---|
| `shop-api` | JavaScript | A query per order, a quadratic upload, an endless cache | A loop over fixed countries, a config file read at start-up |
| `ingest-job` | Python | A 9 GB file in memory, a commit per row | A cached lookup, a three-part string |
| `thumbs-worker` | Go | A goroutine per URL, a new HTTP client per request | A file write under a lock, a few times an hour |
| `support-agent` | TypeScript | A prompt prefix that changes every turn, tool calls in sequence | A static tool list |
| `clean-service` | Rust | Nothing | The whole service |

## Run them

One agent runs for each case, with the read-only limits of [`DELEGATION.md`](../skills/performance-audit/DELEGATION.md). That costs tokens, so nothing starts without `--yes`, and CI does not run it.

```sh
node evals/run.cjs run --out /tmp/evals --harness claude --model <model> --yes
```

With the sub-agents of your own session instead: `prepare` writes the packets, each sub-agent answers one into `<case>/replies/u001.txt`, and `grade` reads them.

```sh
node evals/run.cjs prepare --out /tmp/evals
node evals/run.cjs grade --out /tmp/evals --model <label>
```

`--save` records the result for that model in `baseline.json`. Later runs with the same model exit with status 1 when recall falls, or when more decoys or more unplanted code is flagged. Run the evals before and after a change to a prompt or a check file.

## Results

| Date | Reviewer | Found | Decoys flagged | Other material findings |
|---|---|---|---|---|
| 2026-12-18 | Sub-agents of the authoring session | 9 of 9 | 0 | 0 |
| 2026-12-18, after the outside review | The same | 9 of 9 | 0 | 0 |
| 2026-12-18, after the first real audit | The same | 9 of 9 | 0 | 0 |

Those are three single runs, and a perfect score means that these cases are a floor: they catch a prompt that got worse, and cannot show that one got better. Add a harder case when a real audit misses something.
