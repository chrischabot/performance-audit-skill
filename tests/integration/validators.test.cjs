"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe } = require("node:test");
const { execFileSync } = require("node:child_process");
const { it } = require("node:test");
const { VALID_LANES } = require("../../skills/performance-audit/validate-coverage-ledger.cjs");
const { validateFindings } = require("../../skills/performance-audit/validate-findings.cjs");
const { validateLedger } = require("../../skills/performance-audit/validate-coverage-ledger.cjs");

const SKILL_DIR = path.join(__dirname, "../../skills/performance-audit");
const SCRIPTS = path.join(__dirname, "../../skills/performance-audit");

function runCli(script, args) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(SCRIPTS, script), ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    return { status: e.status, stdout: e.stdout || "", stderr: e.stderr || "" };
  }
}

describe("six-phase validators", () => {
  it("validates confirmed, needs_validation, and rejected findings, bracketed route fingerprints, and symlink escapes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-val-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "perf-val-out-"));
    try {
      fs.mkdirSync(path.join(dir, "app/blog"), { recursive: true });
      fs.writeFileSync(path.join(dir, "app.js"), "line1\nline2\nline3\nline4\nline5\n");
      fs.writeFileSync(path.join(dir, "app/blog/[...slug].tsx"), "export default function Page() { return null; }\n");
      fs.writeFileSync(path.join(outside, "secret.js"), "const x = 1;\n");
      fs.symlinkSync(path.join(outside, "secret.js"), path.join(dir, "escape.js"));

      const valid = [
        {
          id: "PF-001",
          fingerprint: "2.2:app/blog/[...slug].tsx:matchUsers",
          status: "confirmed",
          measurement_status: "measured",
          measurement: "50k users: 420ms -> 8ms (52x faster)",
          title: "Quadratic Array.includes inside user matching loop",
          catalogue_id: "2.2",
          category: "accidentally-quadratic",
          impact_tier: "tier-1-order-of-magnitude",
          severity: "high",
          file: "app/blog/[...slug].tsx",
          line: 1,
          function: "matchUsers",
          path: "app/blog/[...slug].tsx:1",
          evidence: "calls array.includes inside O(n) loop over up to 50k users",
          expected_gain: "10x-100x speedup, confirmed by matchUsers benchmark",
          risk: "minimal; Set allocates O(n) memory",
          fix: "convert allowList to a Set before the loop",
          coverage_id: "cov-001",
          trace: [{ file: "app/blog/[...slug].tsx", line: 1, note: "inner includes scan" }],
        },
        {
          id: "PF-002",
          fingerprint: "10.2:routes/(tabs)/{id}:queryOrders",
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

      // Catch bad catalogue_id (13.17), missing measurement, severity on needs_validation, out-of-bounds line, symlink escape
      const broken = [
        { ...valid[0], catalogue_id: "13.17", measurement: "", line: 99 },
        { ...valid[1], severity: "medium" },
        { ...valid[2], id: "PF-004", fingerprint: "5.3:escape.js:x", file: "escape.js", line: 1 },
      ];
      const errs = validateFindings(broken, { repo: dir });
      assert.ok(errs.some((e) => /catalogue_id/.test(e)));
      assert.ok(errs.some((e) => /measurement/.test(e)));
      assert.ok(errs.some((e) => /exceeds/.test(e)));
      assert.ok(errs.some((e) => /must be null/.test(e)));
      assert.ok(errs.some((e) => /escape\.js/.test(e)));

      // Validate coverage ledger linked to findings, including --final checks
      const allLaneUnits = [...VALID_LANES].map((lane, i) => {
        if (lane === "part-02-algorithms") {
          return {
            coverage_id: "cov-001",
            surface: "api",
            workload_boundary: "request",
            subsystem: "users",
            performance_lane: lane,
            starting_paths: ["app/blog/[...slug].tsx"],
            reviewed_paths: ["app/blog/[...slug].tsx"],
            status: "candidate",
            agent_id: "hunter-1",
            result_fingerprints: ["2.2:app/blog/[...slug].tsx:matchUsers", "5.3:app.js:init"],
          };
        }
        if (lane === "part-10-database") {
          return {
            coverage_id: "cov-002",
            surface: "db",
            workload_boundary: "query",
            subsystem: "orders",
            performance_lane: lane,
            starting_paths: ["app.js"],
            reviewed_paths: ["app.js"],
            status: "candidate",
            agent_id: "hunter-2",
            result_fingerprints: ["10.2:routes/(tabs)/{id}:queryOrders"],
          };
        }
        return {
          coverage_id: `cov-na-${i}`,
          surface: "core",
          workload_boundary: "request",
          subsystem: "app",
          performance_lane: lane,
          starting_paths: ["app.js"],
          reviewed_paths: [],
          status: "not_applicable",
          not_applicable_reason: `No ${lane} surface in minimal fixture`,
          result_fingerprints: [],
        };
      });

      const finalLedger = { units: allLaneUnits };
      assert.deepEqual(
        validateLedger(finalLedger, { repo: dir, findings: valid, parent: "parent-0", final: true }),
        [],
      );

      // --final rejects planned, missing not_applicable_reason, missing lanes, non-array findings
      const incompleteLedger = {
        units: [
          { ...allLaneUnits[0], status: "planned" },
          { ...allLaneUnits[2], not_applicable_reason: "" },
        ],
      };
      const finErrs = validateLedger(incompleteLedger, { repo: dir, findings: { not: "array" }, final: true });
      assert.ok(finErrs.some((e) => /not allowed in a --final/.test(e)));
      assert.ok(finErrs.some((e) => /not_applicable_reason/.test(e)));
      assert.ok(finErrs.some((e) => /missing performance_lane/.test(e)));
      assert.ok(finErrs.some((e) => /expected a top-level JSON array/.test(e)));

      // CLI subprocess round-trip for both validators
      const fFile = path.join(outside, "findings.json");
      const lFile = path.join(outside, "ledger.json");
      fs.writeFileSync(fFile, JSON.stringify(valid));
      fs.writeFileSync(lFile, JSON.stringify(finalLedger));
      assert.equal(runCli("validate-findings.cjs", ["--repo", dir, fFile]).status, 0);
      assert.equal(
        runCli("validate-coverage-ledger.cjs", [lFile, "--repo", dir, "--findings", fFile, "--final"]).status,
        0,
      );
      // Invalid --skill flag rejected cleanly
      assert.equal(runCli("validate-coverage-ledger.cjs", [lFile, "--skill", SKILL_DIR]).status, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
