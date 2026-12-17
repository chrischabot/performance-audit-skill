"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const planApply = require("./plan-apply.cjs");
const recordApply = require("./record-apply.cjs");

describe("apply pipeline: plan-apply and record-apply", () => {
  it("ranks by Amdahl impact tier, excludes Tier 4 and dismissed findings by default, and enforces Part 1 measurement on record", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-out-"));
    try {
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "app", scripts: { test: "node --test", bench: "node bench.js" } }));
      fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
      fs.writeFileSync(path.join(repo, "b.js"), "export const b = 2;\n");
      fs.writeFileSync(path.join(repo, "c.js"), "export const c = 3;\n");

      const finalJson = path.join(out, "final.json");
      fs.writeFileSync(finalJson, JSON.stringify({
        findings: [
          {
            id: "P-1111111111", title: "Hot-loop allocation", severity: "high", confidence: "high",
            catalogue_id: "4.1", category: "hot-alloc", impact_tier: "tier-3-large-percent",
            file: "c.js", line: 1, evidence: "allocates per iter", expected_gain: "20%", risk: "low",
            check: { verdict: "confirmed", severity: "high" },
          },
          {
            id: "P-2222222222", title: "N+1 database query", severity: "high", confidence: "high",
            catalogue_id: "10.1", category: "n-plus-one", impact_tier: "tier-2-multiple",
            file: "b.js", line: 1, evidence: "query per row", expected_gain: "10x", risk: "low",
            check: { verdict: "confirmed", severity: "high" },
          },
          {
            id: "P-3333333333", title: "Accidentally quadratic array includes", severity: "medium", confidence: "high",
            catalogue_id: "2.2", category: "quadratic", impact_tier: "tier-1-order-of-magnitude",
            file: "a.js", line: 1, evidence: "O(n^2) scan", expected_gain: "50x", risk: "low",
            check: { verdict: "confirmed", severity: "medium" },
          },
          {
            id: "P-4444444444", title: "Branch misprediction micro-opt", severity: "medium", confidence: "high",
            catalogue_id: "5.3", category: "branch-prediction", impact_tier: "tier-4-hot-proven-micro",
            file: "a.js", line: 1, evidence: "branch in loop", expected_gain: "3%", risk: "readability",
            check: { verdict: "confirmed", severity: "medium" },
          },
          {
            id: "P-5555555555", title: "Refuted claim", severity: "critical", confidence: "high",
            catalogue_id: "2.1", category: "loop", impact_tier: "tier-1-order-of-magnitude",
            file: "a.js", line: 1, evidence: "false", expected_gain: "none", risk: "none",
            check: { verdict: "refuted", severity: "critical" },
          },
        ],
      }));

      const applyDir = path.join(out, "apply");
      const planned = planApply.build(planApply.parseArgs(["--findings", finalJson, "--repo", repo, "--out", applyDir]));
      assert.equal(planned.exit, 0);
      // Should have 3 batches strictly ordered Tier 1 (a.js) -> Tier 2 (b.js) -> Tier 3 (c.js), skipping Tier 4 and refuted!
      assert.equal(planned.plan.batches.length, 3);
      assert.equal(planned.plan.batches[0].file, "a.js");
      assert.equal(planned.plan.batches[0].top_tier, "tier-1-order-of-magnitude");
      assert.equal(planned.plan.batches[1].file, "b.js");
      assert.equal(planned.plan.batches[1].top_tier, "tier-2-multiple");
      assert.equal(planned.plan.batches[2].file, "c.js");
      assert.equal(planned.plan.batches[2].top_tier, "tier-3-large-percent");
      assert.equal(planned.plan.skipped.length, 2);

      // Opt-in --include-tier4 includes P-4444444444 in a.js batch
      const applyDir4 = path.join(out, "apply-t4");
      const planned4 = planApply.build(planApply.parseArgs(["--findings", finalJson, "--repo", repo, "--out", applyDir4, "--include-tier4"]));
      assert.equal(planned4.plan.summary.eligible, 4);

      // Record valid results: a001 kept with measurements + guard, a002 reverted, a003 deferred
      const resDir = path.join(applyDir, "results");
      fs.writeFileSync(path.join(resDir, "a001.json"), JSON.stringify({
        batch_id: "a001",
        finding_ids: ["P-3333333333"],
        catalogue_ids: ["2.2"],
        status: "kept",
        files_modified: ["a.js"],
        baseline: { command: "node bench.js", metric: "p99 ms", value: "410 ms (+/- 8 ms)", input_scale: "50k items" },
        after: { command: "node bench.js", metric: "p99 ms", value: "11 ms (+/- 1 ms)", delta: "37.2x faster (-97.3%)" },
        correctness: { commands: ["node --test"], passed: true, notes: "All 42 unit tests pass" },
        regression_guard: { added: true, location: "test/perf.test.js", description: "Asserts linear scaling on 50k items" },
        reason: "Huge measured speedup with trivial Set conversion",
        risk_check: "Verified duplicate handling matches Array.includes",
      }));
      fs.writeFileSync(path.join(resDir, "a002.json"), JSON.stringify({
        batch_id: "a002",
        finding_ids: ["P-2222222222"],
        catalogue_ids: ["10.1"],
        status: "reverted",
        files_modified: [],
        correctness: { commands: ["node --test"], passed: true },
        reason: "No measurable gain on local sqlite fixture; reverted cleanly",
      }));
      fs.writeFileSync(path.join(resDir, "a003.json"), JSON.stringify({
        batch_id: "a003",
        finding_ids: ["P-1111111111"],
        catalogue_ids: ["4.1"],
        status: "deferred",
        files_modified: [],
        correctness: { commands: [], passed: true },
        reason: "Needs owner decision on API buffer ownership change",
      }));

      const rec = recordApply.record(recordApply.parseArgs([
        "--plan", path.join(applyDir, "apply-plan.json"), "--results", resDir, "--out", applyDir,
      ]));
      assert.equal(rec.exit, 0);
      assert.equal(rec.log.summary.kept, 1);
      assert.equal(rec.log.summary.reverted, 1);
      assert.equal(rec.log.summary.deferred, 1);
      assert.equal(rec.log.summary.guards_added, 1);
      assert.match(fs.readFileSync(path.join(applyDir, "APPLY-REPORT.md"), "utf8"), /37\.2x faster/);

      // Reject a `kept` batch that skipped baseline/after measurements (enforcing Part 1!)
      fs.writeFileSync(path.join(resDir, "a001.json"), JSON.stringify({
        batch_id: "a001",
        finding_ids: ["P-3333333333"],
        catalogue_ids: ["2.2"],
        status: "kept",
        files_modified: ["a.js"],
        correctness: { commands: ["node --test"], passed: true },
        reason: "Looks faster by eye",
      }));
      const badRec = recordApply.record(recordApply.parseArgs([
        "--plan", path.join(applyDir, "apply-plan.json"), "--results", resDir, "--out", applyDir,
      ]));
      assert.equal(badRec.exit, recordApply.EXIT_GAPS);
      assert.ok(badRec.log.gaps.some((g) => /baseline.*after/i.test(g)));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
