# performance-audit-skill

A coding-agent skill that finds performance and efficiency bottlenecks across a codebase, reviews pull requests for regressions, and fixes the most important ones in one go, with a measured before and after.

## Why

Asking an agent to "make this codebase faster" usually fails in predictable ways:

- It micro-optimises cold code while missing an N+1 query, an O(n²) loop, or a lock held across I/O.
- It reads one file at a time, missing duplicate parsing across layers, missing cache invalidation in another module, or an outer loop calling an expensive helper.
- It changes things without a baseline, so nobody knows whether anything got faster, or what quietly traded away correctness.
- Or it goes to the other extreme: it builds, tests and measures after every small edit, and takes days.
- It leaves nothing behind to stop the same regression from returning in the next pull request.

This skill replaces ad-hoc guesses with a repeatable workflow built around three rules:

1. **Reading code produces candidates; measurement produces findings.** Static review surfaces ranked, source-grounded leads. The old version is kept, all fixes are made, and then the two are compared once: tests must pass, something must be faster beyond noise, and nothing may be slower.
2. **Finish in a set time.** An audit takes an hour, and so does fixing, unless you say otherwise. Both start with what matters most, and say what they left out.
3. **Work in order of leverage (Amdahl's law).** Fix architecture, unnecessary work, algorithms, and data structures first (orders of magnitude), then database, network, caching, and I/O (multiples), then memory, concurrency, runtime/LLM usage, and startup footprint (large percentages). Hardware-level CPU tuning stays off by default until higher-leverage issues are gone and profiling proves a loop is hot.

## What it does

Every finding carries five required facts so you can judge whether it is worth acting on:

- **Where:** file, line, and enclosing function.
- **What:** the check ID (`1.1`–`14.8`), category, and expected leverage tier.
- **Evidence:** the hot call path and either a measurement or concrete reasoning about input size and call frequency.
- **Expected gain:** an estimate and the exact benchmark, profile, `EXPLAIN`, or size check that confirms it.
- **Risk:** what could break (correctness, durability, staleness, concurrency, memory) and what complexity the fix adds.

### Operating modes

| Mode | When to use it | What it produces |
|------|----------------|------------------|
| **Guidance** | Specific questions, profiling plans, or single-module reviews | Direct diagnosis and recommendations; writes no audit files. |
| **Performance profile** | Defining workloads, production scales, SLOs, hot paths, and benchmark commands | A draft `PERFORMANCE-PROFILE.md` for owners to review. |
| **Diff review** | Reviewing a PR, branch, or uncommitted diff (locally or in CI) | Pass/fail gate, Markdown PR comment, SARIF, GitLab Code Quality, and optional second check. |
| **Full codebase scan** | Auditing a repository or subsystem end to end (read-only) | `FINAL-REPORT.md`, `final.json`, `baseline.json`, and SARIF. |
| **Deep lane audit** | Exhaustive domain-by-domain coverage with a deterministic ledger and local benchmark checks | `coverage-ledger.json`, schema-validated `findings.json`, `REPORT.md`, `FINDINGS-DETAIL.md`, `NEEDS-VALIDATION.md`. |
| **Apply mode** | Implementing fixes from a completed scan | Agents fix separate files side by side, then one build, test run and benchmark for everything. `APPLY-REPORT.md`, with an undo for each batch. |

### What it checks

Core checks (algorithms, data structures, and removing unnecessary work) run on every unit and diff. Specialised check files and framework/runtime defaults load automatically based on the actual code and file paths in each unit, so a Rust async worker gets Rust and locking checks while a Prisma API gets database and caching checks — keeping prompts focused and cheap.

| Area | Check file | Covers |
|------|------------|--------|
| Measurement & baselines | [`MEASUREMENT-AND-METHOD.md`](skills/performance-audit/MEASUREMENT-AND-METHOD.md) | Workloads & SLOs, reproducible benchmarks, CPU/off-CPU/heap/syscall/lock profiling, hardware counters, tail latency & coordinated omission, tracing, Amdahl ranking, queueing, regression guards |
| Algorithms, data structures & doing less | [`PERFORMANCE-CLASSES.md`](skills/performance-audit/PERFORMANCE-CLASSES.md) | Loop complexity, accidental O(n²), linear scans, loop-invariant work, sorting misuse, recursion/DP, pass fusion, early exit, adversarial inputs, incremental updates, lookup tables, string matching, container choice, unbounded queues, hash tables, compact layouts, dead work, redundant layers, duplicate request work, deferrable work, early filtering, exception cost, observability overhead |
| Memory & allocation | [`MEMORY-AND-ALLOCATION.md`](skills/performance-audit/MEMORY-AND-ALLOCATION.md) | Hot-path allocations, pooling/arenas, defensive copies, zero-copy views, leaks, accidental retention, object layout, GC pressure, string encoding, streaming vs buffering, lazy vs eager, allocators, mmap, copy-on-write, peak memory |
| CPU & hardware sympathy | [`CPU-AND-HARDWARE.md`](skills/performance-audit/CPU-AND-HARDWARE.md) | Cache locality, false sharing, branch prediction, SIMD/vectorisation, dynamic dispatch/inlining, bounds checks & division/modulo, hot/cold separation, release compiler flags (LTO/PGO), NUMA/affinity |
| Concurrency & locking | [`CONCURRENCY-AND-LOCKING.md`](skills/performance-audit/CONCURRENCY-AND-LOCKING.md) | Lock contention & critical sections, sharding/rwlocks, atomics, shared-nothing, thread counts & context switches, event-loop blocking, sequential awaits, unbounded fan-out, parallelisation, task granularity, thundering herds, busy-waiting, contended counters, convoys/priority inversion, timers |
| I/O & kernel boundary | [`IO-AND-KERNEL.md`](skills/performance-audit/IO-AND-KERNEL.md) | Syscall frequency, buffering/flushing, vectored/batched I/O, `sendfile`/`splice`, epoll/kqueue/io_uring, `fsync` policy, filesystem patterns, sync I/O on request paths, page faults, clock/random/env calls, logging cost, shelling out, DNS resolution |
| Network & protocol | [`NETWORK-AND-PROTOCOL.md`](skills/performance-audit/NETWORK-AND-PROTOCOL.md) | Chatty round trips, connection pooling, Nagle/small packets, payload size & compression, serialisation cost, streaming/wire backpressure, request coalescing, timeouts/retries/backoff, hedging, HTTP caching/ETags, TLS resumption, head-of-line blocking, push vs poll, geographic placement |
| Caching | [`CACHING.md`](skills/performance-audit/CACHING.md) | Missing caches/memoisation, stampede prevention, size bounds & eviction, invalidation/staleness, negative caching, synchronised expiry/hot keys, key design/hit ratio, cache tiers, warm-up, negative-ROI caches, write strategies |
| Database & storage | [`DATABASE-AND-STORAGE.md`](skills/performance-audit/DATABASE-AND-STORAGE.md) | N+1 queries, index design, query plans (`EXPLAIN`), over-fetching & keyset pagination, write batching/prepared statements, transaction scope/isolation, pool sizing, data model & storage engine fit, OLTP vs OLAP, materialised views, partitioning/skew, read replicas, stored encoding, bloat/lifecycle, pushing work to DB, `COUNT(*)` |
| Distributed systems & data flow | [`DISTRIBUTED-SYSTEMS.md`](skills/performance-audit/DISTRIBUTED-SYSTEMS.md) | Backpressure & bounded queues, load shedding, batching vs latency, idempotency/dedup cost, consistency level, coordination avoidance, fan-out on write vs read, queue consumption, CDC/outbox vs dual writes, service granularity, circuit breakers/bulkheads, scaling behaviour |
| Language, runtime & LLM calls | [`RUNTIME-AND-LANGUAGE.md`](skills/performance-audit/RUNTIME-AND-LANGUAGE.md) | JS/TS on V8, effect/FP abstractions, Rust, edge/serverless (Workers & Durable Objects), Go/JVM/Python runtimes, browser rendering & layout thrash, LLM prompt-cache stability, context pruning & parallel tool calls |
| Start-up, build & footprint | [`STARTUP-BUILD-AND-FOOTPRINT.md`](skills/performance-audit/STARTUP-BUILD-AND-FOOTPRINT.md) | Cold-start work, binary/bundle size, per-call re-initialisation of regexes/validators/clients, dependency weight |
| Framework defaults | [`FRAMEWORK-DEFAULTS.md`](skills/performance-audit/FRAMEWORK-DEFAULTS.md) | Performance-sensitive defaults for Cargo, Cloudflare Workers, Next.js, Vite, webpack, Node/TypeScript, Prisma, Django, FastAPI/Flask, Rails, Spring Boot/JVM, Go (`net/http` & `database/sql`), SQLAlchemy, Express/Fastify, Redis/Valkey, PostgreSQL, nginx, Envoy, Kubernetes, and Docker |

## How it works

### Scanning a codebase

`run-audit.cjs` runs the whole scan with one command, and resumes when it is interrupted. `status.cjs` says how far it is and what it knows about a file.

1. **Plan.** The most important files that can be read in the time limit (`--minutes`, 60 by default) are split into units of about 12. A file ranks high when it changes often, many files use it, it loops, or your performance profile calls it hot. Each packet gets the checks that fit its code: a Rust worker gets locking checks, an API with an ORM gets database checks.
2. **Review.** One read-only agent reads each unit completely.
3. **Second check.** Fresh agents try to disprove every finding: `confirmed`, `multiplier`, `refuted`, `negligible` or `unclear`.
4. **Cross-unit passes.** They answer what a unit could not decide, follow requests from end to end, and find problems that multiply each other. Without a time limit they also compare entry points with their peers, and look for more places like past fixes and confirmed findings.
5. **Report.** One ranked `FINAL-REPORT.md`, with every detail in `final.json`.

The saved `baseline.json` feeds both **diff review** (PRs only report regressions introduced, reopened, or amplified by the change) and **incremental audits** (`--baseline --stale-only` re-reviews only units whose files changed).

### Applying fixes safely

Apply mode runs **only when you explicitly ask for edits**:

1. **Plan** (`plan-apply.cjs`). The confirmed findings that fit into the time are divided over about six agents, the most severe first. No two agents share a file. `--exclude` leaves out files that someone else is working on.
2. **Fix.** All agents edit at the same time. They only read and edit, so your machine stays free.
3. **Build, test and measure once** (`run-bench.cjs`). It alternates the old and the new version and says whether the gain is real. When something breaks, `snapshot.cjs` takes back one batch, and nobody else's work in the checkout is touched.
4. **Report** (`record-apply.cjs`). A script decides from the samples, not from what the agent says: the gain must be above noise (p < 0.01 and at least 2%), nothing measured may get worse, and real tests must pass. `APPLY-REPORT.md` has a one-line undo for each batch.

For isolated runs (especially deep profiling or Apply-mode benchmarks), see [`containers/README.md`](containers/README.md).

## Install

Requires **Node.js 18+** and **git**. All scripts use Node built-ins only — no `npm install` step.

```bash
git clone https://github.com/chrischabot/performance-audit-skill.git ~/Projects/performance-audit-skill
```

Copy `skills/performance-audit` into your coding agent's skills directory (with links resolved so edits never mix versions mid-run):

| Harness | Skills directory |
|---------|------------------|
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.codex/skills/` (or `~/.agents/skills/`) |
| OpenCode | `~/.config/opencode/skills/` |
| Antigravity (`agy`) | `~/.gemini/config/skills/` |
| GitHub Copilot | `~/.copilot/skills/` (or `.github/skills/` per repo) |
| Pi / oh-my-pi (`omp`) | `~/.omp/agent/skills/` |

```bash
SKILLS=~/.claude/skills   # pick your harness directory from the table above
mkdir -p "$SKILLS"
rm -rf "${SKILLS:?}/performance-audit" && cp -rL ~/Projects/performance-audit-skill/skills/performance-audit "$SKILLS/performance-audit"
ls "$SKILLS/performance-audit/SKILL.md"
```

Or with the Skills CLI:

```bash
npx skills add https://github.com/chrischabot/performance-audit-skill --skill performance-audit
```

## Usage

Ask your coding agent directly:

```text
performance audit this codebase
```

```text
performance review of this branch against main
```

```text
write a PERFORMANCE-PROFILE.md file for this repository
```

```text
scan this codebase for performance bottlenecks and fix the most important ones. You have two hours
```

### Running the scripts directly

```bash
SKILL=~/Projects/performance-audit-skill/skills/performance-audit
OUT=~/perf-audits/my-project

# What fits into an hour, and what everything would cost
node "$SKILL/advise.cjs" --repo .

# Audit for an hour, and look how far it is
node "$SKILL/run-audit.cjs" --repo . --out "$OUT" --harness claude --model <model> --minutes 60 --yes
node "$SKILL/status.cjs" --out "$OUT"

# Plan an hour of fixes for six agents
node "$SKILL/apply/plan-apply.cjs" --findings "$OUT/final.json" --repo . --out "$OUT/apply" --minutes 60 --parallel 6
```

### Working on the skill itself

The skill has no dependencies. The tools that check it do, and need Node.js 22.12 or later:

```bash
npm ci
sh scripts/ready.sh
```

`node scripts/verify-app.cjs --out /tmp/journey` runs every workflow on a small sample repository and leaves the reports there, which is also the quickest way to see what the skill produces. [`docs/feature-map.md`](docs/feature-map.md) lists what is covered and how, and [`evals/`](evals/README.md) measures how well the review prompts find planted bottlenecks.

## License

MIT — see [LICENSE](LICENSE).
