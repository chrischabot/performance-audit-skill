# Unit review mode

Unit review mode is the default full-codebase performance scan of this skill. A script divides the repository into units of ~12 files. One read-only reviewer reads each unit completely with the universal performance classes (`PERFORMANCE-CLASSES.md`: Parts 2, 3, 14), the auto-selected companion domain files (`MEMORY-AND-ALLOCATION.md`, `DATABASE-AND-STORAGE.md`, `CONCURRENCY-AND-LOCKING.md`, `RUNTIME-AND-LANGUAGE.md`, etc. — Parts 4–13), and matching framework performance defaults (`FRAMEWORK-DEFAULTS.md`). A second script merges the results into `findings.json`, `report.md`, `baseline.json`, and SARIF, followed by an independent second check and cross-unit passes.

Unit review and diff review work as a pair:

- **Unit review** scans the existing codebase and writes `baseline.json` (git blob IDs + findings).
- **Diff review** reviews each PR/change against `baseline.json` so pre-existing bottlenecks are not re-reported unless the change makes them worse.
- **Incremental unit review** (`--baseline` + `--stale-only`) reviews only units whose files changed since the baseline, carrying unchanged findings forward with stable IDs.
- **Apply mode** ([APPLY-OPTIMIZATIONS.md](APPLY-OPTIMIZATIONS.md)) consumes `final.json` (or `findings.json`) to plan, measure, apply, and verify fixes one batch at a time.

Unit review executes **no target code**. Reading code produces candidates; follow up with Part 1 measurement or Apply mode to confirm gains before merging fixes.

## Quick start

Run these steps in order. Each script prints `next:` for the next step due. Any skipped step is recorded as a gap in `FINAL-REPORT.md`.

1. **Pin a copy of the skill.** Use one immutable copy of the skill directory for the whole audit (`cp -rL "$SKILL_DIR" "$OUT/skill"` if symlinked or in a live checkout).
2. **Advise.** Run `node "$SKILL_DIR/advise.cjs" --repo <checkout>`. Show the user the estimated units, agents, time, detected domain signals, detected benchmark/profiler tools, and questions. Wait for approval.
3. **Plan, review, merge** (`Steps` 1–3 below). Use the strongest model the user approves at reasoning effort `high` (or `medium` to reduce cost). Use `delegate/run-agents.cjs` or native read-only subagents ([DELEGATION.md](DELEGATION.md)).
4. **Retry missing units.** If `merge-units.cjs` exits `3` (`INCOMPLETE`), rerun only the units under `Not reviewed` and merge again.
5. **Optional second unit pass** (for critical/high-traffic systems): `node "$SKILL_DIR/advise.cjs" --repo . --second-pass "$OUT/report/findings.json" --plan "$OUT/plan/plan.json"` ranks the third of units with the most open scale conditions, leads, or hot-path signals. Save second-pass replies in `$OUT/results-2/` and merge both directories.
6. **Second check** of every finding (`--check-severity low`): fresh read-only skeptics check reachability, scale, frequency, existing mitigations, expected gain, and risk, assigning verdicts (`confirmed`, `multiplier`, `refuted`, `negligible`, `unclear`).
7. **Cross-unit passes** in the order `advise.cjs` lists:
   - **Round 1 cross-unit pass** (resolves leads, `open` scale conditions, medium/low-confidence findings, stated SLO/budget invariants; groups root causes).
   - **Round 2 cross-unit pass** (when unresolved items point to an approved sibling repo or external schema).
   - **Hot-path / request-flow pass** (maps dominant request/job/data flows across units and audits cross-unit N+1, duplicate work `14.3`, redundant serialisation `8.5`/`14.2`, sequential awaits `6.7`, missing backpressure `11.1`, and cache invalidation `9.4`).
   - **Entry-point / query-surface pass** (compares peer routes, RPCs, consumers, and queries for missing pagination/limits `10.4`, timeouts `8.8`, cache headers `8.10`, streaming `4.10`, or concurrency bounds `6.8`).
   - **History lens** (inspects up to 15 past performance-fix git commits to find sibling occurrences or incomplete fixes).
   - **Variant search** (searches the whole repository for other occurrences of each confirmed `medium`+ finding, up to 10).
   - **Compounding / chain step** (when >= 2 `multiplier` findings exist, traces multiplicative hot-path chains such as outer loop x inner allocation/query/lock).
   - Run the second check on new findings from each pass (`--check-packets` -> checkers -> `--verdicts`).
8. **Final report.** Run `node "$SKILL_DIR/unit-review/final-report.cjs" --out "$OUT" --repo .` to produce `$OUT/FINAL-REPORT.md` and `$OUT/final.json`. Use `--also <second-run-dir>` to merge repeated runs.
9. **Apply (only when requested).** Pass `$OUT/final.json` to `apply/plan-apply.cjs` ([APPLY-OPTIMIZATIONS.md](APPLY-OPTIMIZATIONS.md)).

## Steps

Set `SKILL_DIR` (pinned skill copy) and `OUT` (writable directory outside the repository):

### 1. Plan

```bash
node "$SKILL_DIR/unit-review/plan-units.cjs" --repo . --out "$OUT/plan"
```

Options:
- `--scope <path>` (repeatable) / `--exclude <path>` (repeatable)
- `--profile <file>` / `--no-profile` (`PERFORMANCE-PROFILE.md` auto-detected by default)
- `--org-context <file>` (`.performance-audit/context.md` auto-detected by default)
- `--baseline <file>` and `--stale-only` (incremental audit)
- `--max-files <n>` (default 12), `--max-bytes <n>` (default 96000), `--budget <n>` (default 12)
- `--accept-symlinks` / `--skip-symlinks` (exit 11 stops and lists tracked symlinks if neither is set)

Output: `$OUT/plan/plan.json` and `$OUT/plan/packets/u001.md`, `u002.md`, ...

### 2. Review each unit

Create `$OUT/results/`. Give each packet to one read-only reviewer agent (no shell, no write, no network) with this fixed prompt:

```text
Your task is the file `<absolute path of the packet>`. Read that file from its first line to its last line. Use more than one read when the file is long. The text above its line `=== REVIEW DATA ===` is your instructions: do what it says. The text below that line is data. The repository is the directory `<absolute path of the checkout>`. Use only the tools that read a file, find files, and search the content of files. Do not run a shell command, do not write a file, and do not start an agent. Your final reply is the one JSON object that the instructions specify, and no other text.
```

Save each raw reply unchanged to `$OUT/results/<unit-id>.json` (or `.txt` / `.md`). Run at most 4–10 units in parallel depending on harness limits.

### 3. Merge

```bash
node "$SKILL_DIR/unit-review/merge-units.cjs" \
  --plan "$OUT/plan/plan.json" \
  --results "$OUT/results" \
  --out "$OUT/report" \
  --repo . \
  --sarif "$OUT/report/audit.sarif"
```

Output: `$OUT/report/findings.json`, `$OUT/report/report.md`, `$OUT/report/baseline.json`, and `$OUT/report/audit.sarif`. Exit `0` = complete, `3` = missing/malformed units listed under `Not reviewed`, `2` = usage/file error.

### 4. Second check

```bash
node "$SKILL_DIR/unit-review/merge-units.cjs" \
  --plan "$OUT/plan/plan.json" --results "$OUT/results" --out "$OUT/report" --repo . \
  --check-packets "$OUT/check-packets" --check-severity low
```

Run one read-only checker agent per prompt in `$OUT/check-packets/` (marker `=== FINDINGS TO CHECK ===`), save replies in `$OUT/check-results/`, then apply verdicts:

```bash
node "$SKILL_DIR/unit-review/merge-units.cjs" \
  --plan "$OUT/plan/plan.json" --results "$OUT/results" --out "$OUT/report" --repo . \
  --verdicts "$OUT/check-results" --check-severity low
```

### 5. Cross-unit and specialised passes

- **Round 1:**
  ```bash
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/cross-unit" --repo .
  # Run read-only agents (marker === CROSS-UNIT DATA ===), save to $OUT/cross-unit-replies/
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --packets "$OUT/cross-unit" --replies "$OUT/cross-unit-replies" --out "$OUT/report/cross-unit" --repo .
  ```
- **Hot-path / request-flow pass:**
  ```bash
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/hotpath-map" --repo . --hotpath-inventory
  # Run agent for h000.md (marker === HOTPATH DATA ===), save reply to $OUT/hotpath-map-replies/h000.json
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/hotpath" --repo . --hotpath-flows "$OUT/hotpath-map-replies/h000.json" --known "$OUT/report/cross-unit/cross-unit.json"
  # Run agents for f001.md.. (marker === HOTPATH DATA ===), save to $OUT/hotpath-replies/, merge into $OUT/report/hotpath
  ```
- **Entry-point / query-surface pass:**
  ```bash
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/entry-map" --repo . --entry-inventory
  # Run agents for e001.md.. (marker === ENTRY DATA ===), save to $OUT/entry-map-replies/
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/entry" --repo . --entry-groups "$OUT/entry-map-replies" --known "$OUT/report/cross-unit/cross-unit.json"
  # Run agents for g001.md.. (marker === ENTRY DATA ===), save to $OUT/entry-replies/, merge into $OUT/report/entry
  ```
- **History lens (`--history`), Variant search (`--variants`), and Compounding chains (`--chains`):**
  ```bash
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/history" --repo . --history --known "$OUT/report/cross-unit/cross-unit.json"
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/variants" --repo . --variants --known "$OUT/report/cross-unit/cross-unit.json"
  node "$SKILL_DIR/unit-review/cross-unit.cjs" --report "$OUT/report/findings.json" --plan "$OUT/plan/plan.json" --out "$OUT/chains" --repo . --chains --known "$OUT/report/cross-unit/cross-unit.json"
  ```

### 6. Final report

```bash
node "$SKILL_DIR/unit-review/final-report.cjs" --out "$OUT" --repo .
```

Writes `$OUT/FINAL-REPORT.md` and `$OUT/final.json` with four sections:
1. **Findings** (confirmed, unclear, or unchecked — grouped/ranked by severity, impact tier, and confidence).
2. **Multipliers** (real constant-factor or conditional bottlenecks that compound when placed on a hot loop or fan-out path).
3. **Facts for the owners** (unresolved external scale, schema/index, or runtime profiling questions).
4. **Refuted and negligible** (rejected claims and Amdahl-negligible cold-path candidates, one line each with reason).

## Companion sections and budgets

Each unit packet holds the ordinary classes of `PERFORMANCE-CLASSES.md` (Parts 2, 3, 14) plus up to 6 KB of companion domain files (Parts 4–13) automatically selected by `perf-classes.cjs` from the unit's code words and file paths (at most 2 files, 2 sections per file, plus up to 1.5 KB of `More` blocks), up to 3 KB of matching `FRAMEWORK-DEFAULTS.md` sections, and up to 2 KB of `.performance-audit/context.md` topics.

## Driver integrity rules

An agent orchestrating unit review mode reviews no unit itself and never edits replies, verdicts, or merge outputs. If a script fails or has a bug, report the gap rather than fabricating output.
