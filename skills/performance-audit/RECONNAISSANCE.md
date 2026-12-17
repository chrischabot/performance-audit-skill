# Phase 1: Reconnaissance (Deep 14-Lane Six-Phase Audit)

Use this file only for a **deep six-phase audit** (not for unit review mode or diff review mode). The fourteen check domains are structured so each can be handed to one agent, or a small group of agents, as a self-contained lane.

## Goal

Before launching hunters, build a deterministic map of the system, its workloads, its existing measurement tooling, and its initial `coverage-ledger.json`.

## Setup

Resolve before launching reconnaissance agents:
- **Skill directory:** absolute directory containing `SKILL.md`.
- **Target:** absolute checkout root.
- **Output directory:** writable directory outside target (default `~/performance-audit-skill/<repo-name>/run-<N>`).
- **Source ref:** `HEAD` commit SHA and dirty status.

The parent alone writes shared files: `run-metadata.json`, `architecture.md`, `coverage-ledger.json`, `findings.json`, `REPORT.md`, `FINDINGS-DETAIL.md`, `NEEDS-VALIDATION.md`.

## Baseline reconnaissance agents (4 parallel read-only calls)

Copy `DATA_RULE` and `SECRET_RULE` from [prompt-parts.md](prompt-parts.md) verbatim into each prompt (marker `=== AUDIT DATA ===`).

1. **System, build, and workload mapper (`research`):**
   - Read `PERFORMANCE-PROFILE.md` (if present), README, build/package manifests (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `Dockerfile`, `wrangler.toml`, bundler configs), and top-level layout.
   - Identify shipped code vs tests/examples/tooling, target runtimes (V8, Rust, Go, JVM, Python, Workers, browser, LLM/agent), and entry points (HTTP/RPC routes, consumers, CLI commands, scheduled jobs, render roots).
2. **Data, storage, network, and caching mapper (`research`):**
   - Locate database schemas, migrations, ORM models, query modules, cache definitions (in-process, Redis/Valkey/Memcached), HTTP/RPC clients, brokers/queues, and external service/LLM call sites.
   - Record connection pool configs, retry/timeout policies, and serialisation formats.
3. **Measurement and benchmark discovery (`research`):**
   - Apply [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md) (`[1.1]`, `[1.2]`, `[1.13]`): find existing benchmark suites, load tests, profiling scripts, SLO docs, bundle/size budgets, and CI performance checks.
   - Determine whether local offline execution of tests and benchmarks is possible (dependencies present locally vs requiring network).
4. **Prior evidence and hot-path history (`research`):**
   - Read any prior `coverage-ledger.json` and `findings.json` from earlier runs, plus recent git log commits mentioning `perf`, `latency`, `memory`, `N+1`, `cache`, `alloc`, `slow`, or `optimize`.

## Synthesise `architecture.md` and seed `coverage-ledger.json`

Combine the four reconnaissance outputs into:

1. **`architecture.md`** — concise system overview, dominant workloads & assumed/known scales, runtime stack, major hot paths (`HP1..HPn`), storage/cache/network topology, available benchmark/profiler commands, and selected companion files from Parts 4–13.
2. **`coverage-ledger.json`** — deterministic coverage units keyed by `(surface, workload_boundary, subsystem, performance_lane)`:
   - Canonical lanes map directly to Parts 1–14 (exact `performance_lane` values enforced by `validate-coverage-ledger.cjs`):
     - `part-01-measurement` (always seeded first)
     - `part-02-algorithms`, `part-03-data-structures`, `part-14-simplification` (universal lanes for every hot subsystem)
     - Domain lanes seeded for every subsystem where reconnaissance detected that domain (unused lanes are explicitly recorded as `not_applicable` with a non-empty `not_applicable_reason` rather than silently omitted):
       - `part-04-memory`
       - `part-05-cpu-hardware`
       - `part-06-concurrency`
       - `part-07-io-kernel`
       - `part-08-network`
       - `part-09-caching`
       - `part-10-database`
       - `part-11-distributed`
       - `part-12-runtime-language`
       - `part-13-startup-build`
   - Each unit carries: `coverage_id`, `canonical_refs`, `surface`, `workload_boundary`, `subsystem`, `performance_lane`, `starting_paths`, `ordinary_class_block`, `selected_companion_blocks`, `excluded_blocks`, `prior_status`, `attempts`, `wave`, `status`, `agent_id`, `reviewed_paths`, `local_checks`, `result_fingerprints`, `unresolved`.
3. **Validate the ledger** immediately:

```bash
node "$SKILL_DIR/validate-coverage-ledger.cjs" "$OUT/coverage-ledger.json" --repo "$TARGET"
```

Do not start Phase 2 hunting until `validate-coverage-ledger.cjs` exits `0`.
