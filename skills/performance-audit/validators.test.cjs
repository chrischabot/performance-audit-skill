"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { validateFindings } = require("./validate-findings.cjs");
const { validateLedger } = require("./validate-coverage-ledger.cjs");

describe("six-phase validators", () => {
  it("validates confirmed, needs_validation, and rejected findings and catches schema errors", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-val-"));
    try {
      fs.writeFileSync(path.join(dir, "app.js"), "line1\nline2\nline3\nline4\nline5\n");
      const valid = [
        {
          id: "PF-001",
          fingerprint: "2.2:app.js:matchUsers",
          status: "confirmed",
          measurement_status: "measured",
          measurement: "50k users: 420ms -> 8ms (52x faster)",
          title: "Quadratic Array.includes inside user matching loop",
          catalogue_id: "2.2",
          category: "accidentally-quadratic",
          impact_tier: "tier-1-order-of-magnitude",
          severity: "high",
          file: "app.js",
          line: 3,
          function: "matchUsers",
          path: "app.js:1 -> app.js:3",
          evidence: "calls array.includes inside O(n) loop over up to 50k users",
          expected_gain: "10x-100x speedup, confirmed by matchUsers benchmark",
          risk: "minimal; Set allocates O(n) memory",
          fix: "convert allowList to a Set before the loop",
          coverage_id: "cov-001",
          trace: [{ file: "app.js", line: 3, note: "inner includes scan" }],
        },
        {
          id: "PF-002",
          fingerprint: "10.2:app.js:queryOrders",
          status: "needs_validation",
          title: "Possible missing composite index on orders",
          catalogue_id: "10.2",
          category: "missing-index",
          severity: null,
          file: "app.js",
          line: 4,
          function: "queryOrders",
          evidence: "filters by tenant_id and created_at without visible index in repo",
          expected_gain: "5x-50x faster query, confirm with EXPLAIN (ANALYZE, BUFFERS)",
          risk: "minor write overhead for extra index",
          missing_fact: "production schema lives in external migration repo",
          validation_plan: "run EXPLAIN (ANALYZE, BUFFERS) on orders query in staging",
          coverage_id: "cov-002",
          trace: [{ file: "app.js", line: 4, note: "query call site" }],
        },
        {
          id: "PF-003",
          fingerprint: "5.3:app.js:init",
          status: "rejected",
          title: "Branch check in one-time init",
          catalogue_id: "5.3",
          category: "branch-prediction",
          severity: null,
          file: "app.js",
          line: 1,
          rejection_reason: "runs once at startup; negligible under Amdahl's law",
          evidence: "app.js:1",
          coverage_id: "cov-001",
        },
      ];
      assert.deepEqual(validateFindings(valid, { repo: dir }), []);

      // Catch bad catalogue_id, missing measurement when measured, severity on needs_validation, out-of-bounds line
      const broken = [
        { ...valid[0], catalogue_id: "99.9", measurement: "", line: 99 },
        { ...valid[1], severity: "medium" },
      ];
      const errs = validateFindings(broken, { repo: dir });
      assert.ok(errs.some((e) => /catalogue_id/.test(e)));
      assert.ok(errs.some((e) => /measurement/.test(e)));
      assert.ok(errs.some((e) => /exceeds/.test(e)));
      assert.ok(errs.some((e) => /must be null/.test(e)));

      // Validate coverage ledger linked to findings
      const ledger = {
        units: [
          {
            coverage_id: "cov-001",
            surface: "api",
            workload_boundary: "request",
            subsystem: "users",
            performance_lane: "part-02-algorithms",
            starting_paths: ["app.js"],
            reviewed_paths: ["app.js"],
            status: "candidate",
            agent_id: "hunter-1",
            result_fingerprints: ["2.2:app.js:matchUsers", "5.3:app.js:init"],
          },
          {
            coverage_id: "cov-002",
            surface: "db",
            workload_boundary: "query",
            subsystem: "orders",
            performance_lane: "part-10-database",
            starting_paths: ["app.js"],
            reviewed_paths: ["app.js"],
            status: "candidate",
            agent_id: "hunter-2",
            result_fingerprints: ["10.2:app.js:queryOrders"],
          },
        ],
      };
      assert.deepEqual(validateLedger(ledger, { repo: dir, findings: valid, parent: "parent-0" }), []);

      const badLedger = {
        units: [{ ...ledger.units[0], performance_lane: "invalid-lane", agent_id: "parent-0" }],
      };
      const lErrs = validateLedger(badLedger, { repo: dir, findings: valid, parent: "parent-0" });
      assert.ok(lErrs.some((e) => /invalid lane/.test(e)));
      assert.ok(lErrs.some((e) => /parent agent/.test(e)));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
