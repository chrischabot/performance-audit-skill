# Phases 3–6: Validation, Structured Output, and Reporting (Deep Six-Phase Audit)

Use this file only for a **deep six-phase audit**.

## Phase 3: Candidate validation

Consolidate duplicate candidates across lanes by `fingerprint` and `sameDefect`, then send every unique candidate to a **fresh verifier** (never the hunter that found it).

For each candidate, the verifier checks:
1. **Source truth:** Does the cited `file:line`, function, loop, query, lock, or allocation actually exist and behave as claimed?
2. **Existing mitigations:** Does a caller, middleware, index, cache, pool, batch loader, or framework default already prevent the bottleneck?
3. **Scale & Amdahl significance:** Does the input size grow with real production data, and does the operation run frequently enough (or carry unbounded OOM/starvation risk) to matter?
4. **Measurement (when safe local execution is available):** Run the smallest reproducible local benchmark, profiler, query-plan explainer (`EXPLAIN`), or bundle analyser against realistic local fixtures to measure the bottleneck directly. If execution is unavailable or production scale/schema lives outside the repo, do **not** guess — record `needs_validation` with the exact missing fact and safe measurement command.

### Distinct verdicts

- **`confirmed`**: Complete source trace AND (a) bounded local measurement confirms the bottleneck, OR (b) unmistakable structural/complexity/resource defect proven in source with verified production-scale reachability (explicitly tagged `measurement_status: "measured" | "source_verified"`). Receives `severity` (`critical | high | medium | low | informational`) and `impact_tier`.
- **`needs_validation`**: Source-grounded bottleneck hypothesis blocked on a missing runtime measurement, external schema/index, or production scale fact. Has **no `severity`** (`severity: null`), and MUST state `missing_fact` and `validation_plan`.
- **`rejected`**: Disproved candidate (already mitigated, cold/tiny constant input, unreachable, or false premise). Records `rejection_reason` and `evidence`.

## Phase 4: Structured output and schema validation

The parent writes all records to `<output-dir>/findings.json` (top-level JSON array conforming to [report-schema.json](report-schema.json)) and validates BOTH files:

```bash
node "$SKILL_DIR/validate-findings.cjs" --repo "$TARGET" "$OUT/findings.json"
node "$SKILL_DIR/validate-coverage-ledger.cjs" "$OUT/coverage-ledger.json" --repo "$TARGET" --findings "$OUT/findings.json" --skill "$SKILL_DIR"
```

Both validators must exit `0` before Phase 5.

## Phase 5: Independent record verification

Give each `confirmed` record in `findings.json` to a fresh read-only verifier to check that every cited `file:line`, `catalogue_id`, `evidence`, `expected_gain`, `risk`, and `severity` agrees strictly with the current source and any recorded measurement artifacts. Re-run `validate-findings.cjs` after any correction.

## Phase 6: Target-neutral reporting

Derive three Markdown artifacts strictly from the verified `findings.json` and `coverage-ledger.json` (never letting prose and JSON disagree):

1. **`REPORT.md`**: Executive summary, workload & measurement status, coverage across Parts 1–14, ranked table of `confirmed` findings grouped by `impact_tier` and `severity`, count of `needs_validation` and `rejected` records, and recommended next step (Apply mode batch order).
2. **`FINDINGS-DETAIL.md`**: Full five-field catalogue record (`Where`, `What`, `Evidence`, `Expected gain`, `Risk`) plus `Fix`, measurement data, and verification notes for each `confirmed` finding.
3. **`NEEDS-VALIDATION.md`**: Each `needs_validation` candidate with its exact `missing_fact` and concrete `validation_plan` (benchmark, profiler, or `EXPLAIN` command).

Record `run_status: "completed"` in `run-metadata.json` only after all Phase 6 artifacts exist and both validators pass.
