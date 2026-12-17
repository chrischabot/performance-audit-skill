# performance-audit-skill

A coding-agent skill for **performance and efficiency auditing and measured optimisation**, built on the modular architecture of [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) and powered by the **14-part, 164-entry Performance and Efficiency Audit Catalogue**.

It scans a whole codebase by category and domain, reviews pull requests and branches for performance regressions against an audit baseline, and — when asked — plans, benchmarks, applies, verifies, and protects optimisations one isolated batch at a time.

## Two governing principles

1. **Reading code produces candidates; only measurement produces findings.** Part 1 (Measurement and Method) comes before any optimisation. Read-only scans produce source-grounded, skeptic-verified candidates; Apply mode measures a reproducible baseline before editing and re-measures after editing, reverting anything that fails tests or falls inside measurement noise.
2. **Order work by expected leverage (Amdahl's law).**
   - **Tier 1 (Orders of magnitude):** simplification and doing less (Part 14), algorithmic complexity (Part 2), data structure selection (Part 3), and distributed coordination avoidance (Part 11).
   - **Tier 2 (Multiples):** database and storage (Part 10), network and protocol (Part 8), caching (Part 9), and I/O and the kernel boundary (Part 7).
   - **Tier 3 (Large percentages):** memory and allocation (Part 4), concurrency and locking (Part 6), runtime- and language-specific concerns including LLM/agent calls (Part 12), and start-up, build, and footprint (Part 13).
   - **Tier 4 (Small percentages, hot-proven only):** CPU and hardware sympathy (Part 5) — excluded from Apply mode by default unless profiling proves the loop is hot.

Every finding records all five catalogue fields:
- **Where:** `file`, `line`, and enclosing `function`
- **What:** exact `catalogue_id` (`1.1`–`14.8`), `category`, and `impact_tier`
- **Evidence:** hot call `path` and measurement or input-size/call-frequency reasoning
- **Expected gain:** estimated win AND the exact benchmark, profile, `EXPLAIN`, or size check that confirms it
- **Risk:** what could break and what complexity the fix adds

## Catalogue structure (14 parts, 164 entries)

Just like Cloudflare's `security-audit-skill`, rules are organised into universal core classes (always included in every review packet) plus **10 signal-selected domain companion files** that `perf-classes.cjs` dynamically injects per unit or diff based on code tokens and file paths (within a tight byte budget), alongside matching `FRAMEWORK-DEFAULTS.md` entries:

| Part | File | Entries | How it loads |
|------|------|---------|--------------|
| Part 1: Measurement and Method | [`MEASUREMENT-AND-METHOD.md`](skills/performance-audit/MEASUREMENT-AND-METHOD.md) | `1.1`–`1.13` (13) | Governing baseline, profiling, and Apply-mode playbook |
| Part 2: Algorithmic Complexity | [`PERFORMANCE-CLASSES.md`](skills/performance-audit/PERFORMANCE-CLASSES.md) | `2.1`–`2.14` (14) | Universal core (`ORDINARY`) + signal-gated `More to check` |
| Part 3: Data Structure Selection | [`PERFORMANCE-CLASSES.md`](skills/performance-audit/PERFORMANCE-CLASSES.md) | `3.1`–`3.12` (12) | Universal core (`ORDINARY`) + signal-gated `More to check` |
| Part 4: Memory and Allocation | [`MEMORY-AND-ALLOCATION.md`](skills/performance-audit/MEMORY-AND-ALLOCATION.md) | `4.1`–`4.15` (15) | Auto-selected companion (`perf-classes.cjs`) |
| Part 5: CPU and Hardware Sympathy | [`CPU-AND-HARDWARE.md`](skills/performance-audit/CPU-AND-HARDWARE.md) | `5.1`–`5.9` (9) | Auto-selected companion (hot-proven CPU / release config) |
| Part 6: Concurrency and Locking | [`CONCURRENCY-AND-LOCKING.md`](skills/performance-audit/CONCURRENCY-AND-LOCKING.md) | `6.1`–`6.15` (15) | Auto-selected companion |
| Part 7: I/O and the Kernel Boundary | [`IO-AND-KERNEL.md`](skills/performance-audit/IO-AND-KERNEL.md) | `7.1`–`7.13` (13) | Auto-selected companion |
| Part 8: Network and Protocol | [`NETWORK-AND-PROTOCOL.md`](skills/performance-audit/NETWORK-AND-PROTOCOL.md) | `8.1`–`8.14` (14) | Auto-selected companion |
| Part 9: Caching | [`CACHING.md`](skills/performance-audit/CACHING.md) | `9.1`–`9.11` (11) | Auto-selected companion |
| Part 10: Database and Storage | [`DATABASE-AND-STORAGE.md`](skills/performance-audit/DATABASE-AND-STORAGE.md) | `10.1`–`10.17` (17) | Auto-selected companion |
| Part 11: Distributed Systems and Data Flow | [`DISTRIBUTED-SYSTEMS.md`](skills/performance-audit/DISTRIBUTED-SYSTEMS.md) | `11.1`–`11.12` (12) | Auto-selected companion |
| Part 12: Runtime- and Language-Specific | [`RUNTIME-AND-LANGUAGE.md`](skills/performance-audit/RUNTIME-AND-LANGUAGE.md) | `12.1`–`12.7` (7) | Auto-selected by language/runtime section (V8, Effect/FP, Rust, Workers/DO, Go/JVM/Python, Browser rendering, LLM/agent calls) |
| Part 13: Start-up, Build and Footprint | [`STARTUP-BUILD-AND-FOOTPRINT.md`](skills/performance-audit/STARTUP-BUILD-AND-FOOTPRINT.md) | `13.1`–`13.4` (4) | Auto-selected companion |
| Part 14: Simplification and Doing Less | [`PERFORMANCE-CLASSES.md`](skills/performance-audit/PERFORMANCE-CLASSES.md) | `14.1`–`14.8` (8) | Universal core (`ORDINARY`) + signal-gated `More to check` |

## Workflows

| Mode | Guide | What it does |
|------|-------|--------------|
| **Guidance mode** | [`SKILL.md`](skills/performance-audit/SKILL.md) | Targeted performance advice, profiling plans, or single-module bottleneck analysis without writing audit artifacts. |
| **Performance profile draft** | [`PERFORMANCE-PROFILE.md`](skills/performance-audit/PERFORMANCE-PROFILE.md) | Drafts `PERFORMANCE-PROFILE.md` (Part 1.1: workloads, input scales, SLOs/budgets, hot paths, benchmark commands). |
| **Diff review mode** | [`DIFF-REVIEW.md`](skills/performance-audit/DIFF-REVIEW.md) | Reviews one PR, branch, or uncommitted diff (`introduced` / `reopened` / `amplified`) with optional second check and CI gate (Markdown, SARIF, Code Quality, annotations). |
| **Full audit (Unit review)** | [`UNIT-REVIEW.md`](skills/performance-audit/UNIT-REVIEW.md) | Read-only parallel unit scan -> merge + `baseline.json` -> independent second-check skeptic -> cross-unit, hot-path flow, entry-point/query-surface, history lens, variant search, and compounding chain passes -> `FINAL-REPORT.md` & `final.json`. |
| **Deep 14-lane six-phase audit** | [`RECONNAISSANCE.md`](skills/performance-audit/RECONNAISSANCE.md), [`HUNTING.md`](skills/performance-audit/HUNTING.md), [`VALIDATION-AND-REPORTING.md`](skills/performance-audit/VALIDATION-AND-REPORTING.md) | Assigns Parts 1–14 as deterministic lanes in `coverage-ledger.json` with coverage critics, local benchmark validation, and schema-validated `findings.json`. |
| **Apply mode (Scan & Apply)** | [`APPLY-OPTIMIZATIONS.md`](skills/performance-audit/APPLY-OPTIMIZATIONS.md) | Plans Amdahl-ranked, file-isolated optimisation batches (`apply/plan-apply.cjs`), enforces Part 1 baselines, applies minimal fixes one batch at a time, verifies tests + differential benchmarks, reverts non-wins, adds Part 1.13 regression guards, and validates `apply-log.json` + `APPLY-REPORT.md` (`apply/record-apply.cjs`). |

## Install

Requires **Node.js 18+** and **git**. All scripts use Node built-ins only — zero `npm install` dependencies.

Clone the repository:

```bash
git clone https://github.com/chrischabot/performance-audit-skill.git ~/Projects/performance-audit-skill
```

Copy `skills/performance-audit` into your coding agent's skills directory (copy with links resolved so a live edit never mixes versions mid-audit):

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

Or install via the Skills CLI:

```bash
npx skills add https://github.com/chrischabot/performance-audit-skill --skill performance-audit
```

## Usage examples

Ask your coding agent:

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
scan this codebase for performance bottlenecks and apply the top confirmed Tier 1 and Tier 2 wins with before/after benchmarks and regression guards
```

## Running the skill scripts directly

```bash
SKILL=~/Projects/performance-audit-skill/skills/performance-audit
OUT=~/perf-audits/my-project

# 1. Advise: inspect repo, Part 1 tooling, domain signals, and estimate cost
node "$SKILL/advise.cjs" --repo .

# 2. Plan unit packets
node "$SKILL/unit-review/plan-units.cjs" --repo . --out "$OUT/plan"

# 3. Run read-only reviewers (via subagents or delegate/run-agents.cjs), then merge + second check
node "$SKILL/unit-review/merge-units.cjs" --plan "$OUT/plan/plan.json" --results "$OUT/results" --out "$OUT/report" --repo . --sarif "$OUT/report/audit.sarif"

# 4. Cross-unit passes + Final report
node "$SKILL/unit-review/final-report.cjs" --out "$OUT" --repo .

# 5. Apply mode: plan Amdahl-ranked batches, execute sequentially with Part 1 baselines, validate report
node "$SKILL/apply/plan-apply.cjs" --findings "$OUT/final.json" --repo . --out "$OUT/apply"
node "$SKILL/apply/record-apply.cjs" --plan "$OUT/apply/apply-plan.json" --results "$OUT/apply/results" --out "$OUT/apply" --repo .
```

## Testing

All scripts and catalogue invariants are covered by zero-dependency tests:

```bash
./scripts/test
```

## Attribution and license

- Skill harness, signal-driven companion class architecture, unit-review planner/merge/cross-unit/final-report pipeline, diff-review gate, safe file/git helpers, and multi-harness delegation adapted from [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) under the MIT License (Copyright © 2025–2026 Cloudflare, Inc.).
- Performance & Efficiency Audit Catalogue integration, 14-part / 164-entry signal-classified rule files, `PERFORMANCE-PROFILE.md`, hot-path/query-surface/multiplier passes, framework performance defaults, and measured Apply mode pipeline by Chris Chabot (Copyright © 2026 Chris Chabot).

Licensed under the [MIT License](LICENSE).
