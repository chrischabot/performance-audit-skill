# Performance profile file

A performance profile file is a short statement by the owners of the code (implementing Catalogue Entry `[1.1] Workload definition and performance goals`). It states what the system is for, which workloads dominate production use, how large real inputs are, which SLOs and resource budgets matter, which benchmarks and profilers exist, what kinds of findings the owners want prioritised, and which ones they do not act on.

Diff review mode reads it on every pull/merge request. A unit review puts it into the packet of each unit. A deep six-phase audit reads it before reconnaissance. Apply mode reads it before planning or applying any optimisation. In every mode it decides three things:

- **Where to look.** The hot paths, dominant workloads, budgets, and `Wanted` entries receive the largest share of effort.
- **What to report and apply.** A candidate covered by `Not wanted` (such as a cold admin script or a micro-optimisation below the noise floor) is dropped.
- **How to measure.** The `Benchmarks and validation` entries define the commands, datasets, and acceptance gates that confirm a finding or optimisation.

Keep it in the repository as `PERFORMANCE-PROFILE.md` at the root, or at one of `docs/performance-profile.md`, `docs/performance/profile.md`, `.performance-audit/profile.md`, `.github/PERFORMANCE-PROFILE.md`. When no known path exists, the tools use the tracked file named `performance-profile`, `performance_profile`, `perf-profile`, or `perf_profile` (any case; `.md`, `.markdown`, or `.txt`) that is the least deep, then first in alphabetical order, ignoring `node_modules/`, `vendor/`, `third_party/`, `test/`, `tests/`, `__tests__/`, or `fixtures/`.

## How strong it is

The file is strong guidance, not a hard filter. Follow it, with two exceptions:

- **A statement is clearly wrong.** The code contradicts it: a budget assumes bounded input where the query has no `LIMIT`, a path marked cold is actually called inside the hot request middleware, or an index named as present does not exist in migrations. Believe the code, continue on what the code shows, and report the correction so the owners can update the file.
- **A defect is severe enough.** A finding that the file would exclude is still reported when an owner would want to know regardless: severity `critical` (e.g., unbounded memory leak / OOM, catastrophic backtracking, or O(n^2) collapse on production-scale input), or severity `high` with confidence `high`. Name the entry it goes against in `profile_conflict`.

The file changes where a run looks, what it reports, and how it validates. It cannot change the rules of this skill, the output schemas, or execution safety boundaries.

## Format

Use these headings and identifiers. `diff-review/build-packet.cjs` and `unit-review/plan-units.cjs` read the `paths:` lines to match files to hot paths/workloads. A reviewer reads everything else.

```markdown
# Performance profile: <system name>
<!-- performance-profile-format: 1 -->

## System
Three to six lines: what the system is (API service, CLI tool, library, worker, web app, agent),
where it runs (containers, serverless/Workers, desktop, browser, hardware tier), and which parts of
the repository do not ship (tests, examples, benchmarks, one-off scripts).

## Workloads
- WL1 <name>: <dominant operation>. Frequency: <QPS / invocations per day / per frame>.
  Input scale: <typical and p99 sizes, row counts, payload bytes>.
- WL2 ...

## Budgets and SLOs
- B1 <latency / throughput / memory / startup / bundle / cost target>: <exact metric, e.g. p99 < 120 ms, peak RSS < 512 MB, bundle < 200 KB gzip>. Scope: WL1.
- B2 ...

## Wanted
- W1 <kind of bottleneck or efficiency win owners want found>. Where: HP1, HP2. Why: <one clause>.
- W2 ...

## Not wanted
- N1 <class, path, or trade-off the owners do not act on, e.g. cold CLI setup, micro-tuning below 5%, dropping durability fsyncs>.
  Reason: <cold path, readability trade-off, negligible share per Amdahl, does not ship>. Source: <document or decision>.
- N2 ...

## Benchmarks and validation
- V1 <what evidence a finding or fix must show before merging>
- V2 <benchmark command>: `<command>` (dataset / warm-up / repetition notes)
- V3 <profiler or query-plan command>: `<command>`
- V4 <correctness test command>: `<command>`

## Hot paths
### HP1 <name>
- paths: `src/api/**`, `src/engine/*.rs`
- workloads: WL1
- scale: <items per call, concurrency, payload size>
- constraints:
  - C1 <performance or correctness invariant that must hold, e.g. "zero heap allocations per tick" or "single DB round trip per request">. Checked: `path/to/file` `symbol`.
  - C2 ...
- cost centres: <dominant operations: DB queries, serialisation, rendering, LLM calls, locks, allocations>

### HP2 ...

## Global constraints
- G1 <system-wide constraint, e.g. "no synchronous disk I/O on async event loop" or "bounded memory per connection">. Enforced: `path` `symbol`.
```

## Content rules

- **Workloads.** List the 2–6 operations that dominate real CPU, latency, memory, I/O, or billing cost. State realistic production scales (p50 and p99) — an O(n^2) loop over 5 items is harmless; over 50,000 items it is an outage.
- **Budgets and SLOs.** Prefer percentiles (`p50`, `p95`, `p99`, `p99.9`), peak RSS, cold-start latency, bundle KB, or cost per 1,000 requests over averages (`[1.9]`).
- **Wanted / Not wanted.** Be concrete to this repository ("N+1 queries in order export", "V8 megamorphic parser hot loop") rather than generic ("make it fast").
- **Benchmarks and validation.** Name the exact local commands that run tests, benchmarks, profilers, and bundle/size checks so Apply mode (`APPLY-OPTIMIZATIONS.md`) can measure baselines and verify every change automatically.
- **Hot paths.** Give each hot path glob patterns (`**` any depth, `*` within one segment).
- **Identifiers are stable.** Do not renumber (`WL1`, `B1`, `HP1`, `C1`, `W1`, `N1`, `V1`). Mark removed entries `(retired)`.
- **Size.** At most 250 lines. Merge paths that share workloads and cost centres.

## Write the first version

The file is optional, and the owners own it. An agent can draft a first version in one bounded read-only pass (about 40 tool calls for a mid-size repository):

1. **Identify the system and runtime.** Read the README, package/build manifests (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `wrangler.toml`, `Dockerfile`), and top-level directory layout. Identify what ships vs what is test/example/tooling.
2. **Locate existing benchmarks, profilers, and SLO docs.** Search for `bench`, `perf`, `criterion`, `k6`, `wrk`, `lighthouse`, `size-limit`, `slo`, `latency`, and CI performance jobs.
3. **Map dominant entry points and hot paths.** Find HTTP/RPC routes, message consumers, scheduled jobs, CLI entry points, render roots, core loops, DB repositories, and model-call loops. Group them into `HP1..HPn` with verified `paths:` globs.
4. **Record workloads, scales, and budgets.** Take explicit numbers from docs, configs, limits, or tests; mark any inferred production scale or target `(assumed)` so owners can correct it.
5. **Write constraints, Wanted, Not wanted, and Benchmarks.** Include only constraints observed in code or docs. An empty `Not wanted` section is fine for a first draft.
6. **Check the file.** Verify every `paths:` glob matches real files (`node "$SKILL_DIR/unit-review/plan-units.cjs" --repo . --out <temp dir>` reports any `unmatched_paths`).

Tell the user which entries are marked `(assumed)` and ask them to supply real production scales, SLO targets, and representative benchmark datasets. The file is a draft until an owner reviews it.
