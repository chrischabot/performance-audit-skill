# Phase 2: Coverage-Led Hunting (Deep 14-Lane Six-Phase Audit)

Use this file only for a **deep six-phase audit**. In Phase 2, the parent dispatches isolated hunters against planned lanes in `coverage-ledger.json`, updates the ledger after each wave, and runs an independent coverage critic to catch missed hot paths, skipped lanes, or thin evidence.

## Wave execution order (Amdahl priority)

Run hunting waves roughly in expected leverage order:
1. **Wave 1 (Measurement & Tier 1):** Part 1 (`MEASUREMENT-AND-METHOD.md` — confirm workloads, baseline commands, and existing regression guards), Part 14 (Simplification & Doing Less), Part 2 (Algorithmic Complexity), Part 3 (Data Structure Selection), and Part 11 (Distributed Systems & Data Flow).
2. **Wave 2 (Tier 2 — Multiples):** Part 10 (Database & Storage), Part 8 (Network & Protocol), Part 9 (Caching), Part 7 (I/O & Kernel Boundary).
3. **Wave 3 (Tier 3 — Large percentages):** Part 4 (Memory & Allocation), Part 6 (Concurrency & Locking), Part 12 (Runtime & Language-Specific, including LLM/agent calls), Part 13 (Start-up, Build & Footprint).
4. **Wave 4 (Tier 4 — Hot-proven micro only):** Part 5 (CPU & Hardware Sympathy) — assign ONLY to subsystems proven CPU-bound or hot in Wave 1–3 / profiling.

## Hunter prompt contract

Each hunter receives:
- Its assigned `coverage_id`, `starting_paths`, `performance_lane`, and the exact catalogue blocks for that lane.
- `architecture.md` excerpt for its subsystem and `PERFORMANCE-PROFILE.md` (if present).
- `DATA_RULE` and `SECRET_RULE` from [prompt-parts.md](prompt-parts.md) (marker `=== AUDIT DATA ===`).
- Read-only access to the target checkout (plus a dedicated `<output-dir>/agents/<agent-id>/scratch/` directory ONLY if local offline benchmarking/profiling is explicitly enabled and safe).

Each hunter returns structured JSON containing:
- `coverage_id`, `reviewed_paths`, `status` (`covered` | `candidate` | `blocked`), `local_checks` (if any benchmark/profile ran), `unresolved` (exact missing scale/schema/runtime facts), and `candidates` — each candidate recording all five required catalogue fields:
  - **Where:** `file`, `line`, `function`
  - **What:** `catalogue_id` (`Part.Entry`), `category`, `impact_tier`, `title`
  - **Evidence:** `path`, `evidence` (measurement or input-scale + call-frequency reasoning)
  - **Expected gain:** `expected_gain` (estimate + confirming benchmark/profile)
  - **Risk:** `risk` (what could break + complexity added)
  - Plus `fix` and a stable `fingerprint` (`<catalogue_id>:<file>:<symbol>`).

## Coverage critic pass

After each wave (and before Phase 3 validation), run one fresh read-only **coverage critic** agent that inspects `architecture.md`, `coverage-ledger.json`, and the wave's reviewed paths (never the target source via mutation). The critic flags:
- Hot paths or entry points listed in `architecture.md` with no `reviewed_paths` coverage.
- Lanes marked `covered` despite reading only a small fraction of their `starting_paths`.
- High-leverage lanes skipped without a valid `not_applicable` reason (e.g. a repo with Prisma/SQL queries where `part-10-database` was never run).
- Cross-lane leads handed off by one hunter (e.g. an outer loop in Part 2 calling an allocating DB helper in Part 4/10) that lack a follow-up unit.

The parent updates `coverage-ledger.json` and runs `validate-coverage-ledger.cjs` after every wave and every critic pass.
