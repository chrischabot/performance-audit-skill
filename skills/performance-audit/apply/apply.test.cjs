"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const planApply = require("./plan-apply.cjs");
const recordApply = require("./record-apply.cjs");
const snapshot = require("./snapshot.cjs");

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function runCli(script, args) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(__dirname, script), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    return { status: e.status, stdout: e.stdout || "", stderr: e.stderr || "" };
  }
}

describe("apply pipeline: plan-apply, snapshot, and record-apply", () => {
  it("enforces clean git tree, matching commit, confirmation gate, critical-first ranking, multi-file root-cause groups, 5.8 exemption, and holds_if deferral", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-out-"));
    try {
      git(repo, ["init", "-b", "main"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Test"]);
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "app", scripts: { test: "node --test", bench: "node bench.js" } }));
      fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
      fs.writeFileSync(path.join(repo, "b.js"), "export const b = 2;\n");
      fs.writeFileSync(path.join(repo, "c.js"), "export const c = 3;\n");
      fs.writeFileSync(path.join(repo, "d.js"), "export const d = 4;\n");
      fs.writeFileSync(path.join(repo, "Cargo.toml"), "[package]\nname = \"x\"\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "initial"]);
      const headSha = git(repo, ["rev-parse", "HEAD"]).trim();

      // 1. All-unchecked findings MUST be skipped unless --include-unchecked is passed (catches C7!)
      const uncheckedJson = path.join(out, "unchecked.json");
      fs.writeFileSync(uncheckedJson, JSON.stringify({
        commit: headSha,
        findings: [{
          id: "P-0000000001", title: "Unchecked quadratic", severity: "high", confidence: "high",
          catalogue_id: "2.2", category: "quadratic", impact_tier: "tier-1-order-of-magnitude",
          file: "a.js", line: 1, evidence: "O(n^2)", expected_gain: "10x", risk: "low",
        }],
      }));
      const uncheckedPlan = planApply.build(planApply.parseArgs(["--findings", uncheckedJson, "--repo", repo, "--out", path.join(out, "u1")]));
      assert.equal(uncheckedPlan.exit, planApply.EXIT_NOTHING_TO_APPLY);
      assert.match(uncheckedPlan.plan.skipped[0].reason, /unchecked/i);

      const optedInPlan = planApply.build(planApply.parseArgs(["--findings", uncheckedJson, "--repo", repo, "--out", path.join(out, "u2"), "--include-unchecked"]));
      assert.equal(optedInPlan.exit, 0);
      assert.equal(optedInPlan.plan.batches.length, 1);

      // 2. Dirty working tree & stale audited commit MUST be refused unless --allow-dirty / --allow-stale
      fs.appendFileSync(path.join(repo, "a.js"), "// dirty\n");
      assert.throws(() => planApply.build(planApply.parseArgs(["--findings", uncheckedJson, "--repo", repo, "--out", path.join(out, "d1"), "--include-unchecked"])), /uncommitted change/i);
      const dirtyAllowed = planApply.build(planApply.parseArgs(["--findings", uncheckedJson, "--repo", repo, "--out", path.join(out, "d2"), "--include-unchecked", "--allow-dirty"]));
      assert.equal(dirtyAllowed.exit, 0);
      git(repo, ["checkout", "--", "a.js"]);

      const staleJson = path.join(out, "stale.json");
      fs.writeFileSync(staleJson, JSON.stringify({ commit: "0000000000000000000000000000000000000000", findings: JSON.parse(fs.readFileSync(uncheckedJson, "utf8")).findings }));
      assert.throws(() => planApply.build(planApply.parseArgs(["--findings", staleJson, "--repo", repo, "--out", path.join(out, "s1"), "--include-unchecked"])), /differs from repository HEAD/i);
      const staleAllowed = planApply.build(planApply.parseArgs(["--findings", staleJson, "--repo", repo, "--out", path.join(out, "s2"), "--include-unchecked", "--allow-stale"]));
      assert.equal(staleAllowed.exit, 0);

      // 3. Full priority + grouping + exemptions test:
      // - P-crit: critical Tier 3 event-loop blocking on c.js -> MUST rank #1 (before medium Tier 1!)
      // - P-grp1 + P-grp2: multi-file root-cause group across a.js & b.js (Tier 1) -> single multi-file batch #2
      // - P-58: Check 5.8 (Compiler/build config) on Cargo.toml -> MUST be included by default (exempt from Part 5 micro exclusion!)
      // - P-53: Check 5.3 (Branch micro-opt) even if impact_tier forged as tier-2 -> MUST be excluded by catalogue_id!
      // - P-cond: finding with holds_if -> deferred by default unless --include-conditional
      // - P-overflow: extra finding exceeding --max-batches -> MUST appear in skipped[]!
      const fullJson = path.join(out, "final.json");
      fs.writeFileSync(fullJson, JSON.stringify({
        commit: headSha,
        groups: [{ ids: ["P-grp1", "P-grp2"], root_cause: "Shared unbounded fan-out helper", severity: "high" }],
        findings: [
          {
            id: "P-crit", title: "Sync fs blocking event loop", severity: "critical", confidence: "high",
            catalogue_id: "6.6", category: "event-loop-blocking", impact_tier: "tier-3-large-percent",
            file: "c.js", line: 1, evidence: "blocks all concurrent requests", expected_gain: "eliminates p99 stall", risk: "low",
            check: { verdict: "confirmed", severity: "critical" },
          },
          {
            id: "P-grp1", title: "Fan-out caller A", severity: "high", confidence: "high",
            catalogue_id: "2.2", category: "quadratic", impact_tier: "tier-1-order-of-magnitude",
            file: "a.js", line: 1, evidence: "calls slow helper in loop", expected_gain: "20x", risk: "low",
            check: { verdict: "confirmed", severity: "high" },
          },
          {
            id: "P-grp2", title: "Fan-out caller B", severity: "high", confidence: "high",
            catalogue_id: "2.2", category: "quadratic", impact_tier: "tier-1-order-of-magnitude",
            file: "b.js", line: 1, evidence: "same root cause", expected_gain: "20x", risk: "low",
            check: { verdict: "confirmed", severity: "high" },
          },
          {
            id: "P-58", title: "Missing release LTO in Cargo.toml", severity: "medium", confidence: "high",
            catalogue_id: "5.8", category: "compiler-config", impact_tier: "tier-4-hot-proven-micro",
            file: "Cargo.toml", line: 1, evidence: "lto defaults to false", expected_gain: "15% faster binary", risk: "longer release build",
            check: { verdict: "confirmed", severity: "medium" },
          },
          {
            id: "P-53", title: "Forged-tier branch micro-opt", severity: "high", confidence: "high",
            catalogue_id: "5.3", category: "branch-prediction", impact_tier: "tier-2-multiple",
            file: "a.js", line: 1, evidence: "branch in loop", expected_gain: "2%", risk: "readability",
            check: { verdict: "confirmed", severity: "high" },
          },
          {
            id: "P-cond", title: "Missing index on external table", severity: "high", confidence: "medium",
            catalogue_id: "10.2", category: "missing-index", impact_tier: "tier-2-multiple",
            file: "d.js", line: 1, evidence: "query filter", expected_gain: "10x", risk: "write overhead",
            holds_if: "production table lacks composite index on (tenant_id, created_at)",
            check: { verdict: "confirmed", severity: "high" },
          },
          {
            id: "P-extra", title: "Tier 3 allocation on d.js", severity: "medium", confidence: "medium",
            catalogue_id: "4.1", category: "hot-alloc", impact_tier: "tier-3-large-percent",
            file: "d.js", line: 1, evidence: "alloc in loop", expected_gain: "15%", risk: "low",
            check: { verdict: "confirmed", severity: "medium" },
          },
        ],
      }));

      const applyDir = path.join(out, "apply");
      const plannedCli = runCli("plan-apply.cjs", ["--findings", fullJson, "--repo", repo, "--out", applyDir, "--max-batches", "3"]);
      assert.equal(plannedCli.status, 0, plannedCli.stderr);
      const plan = JSON.parse(fs.readFileSync(path.join(applyDir, "apply-plan.json"), "utf8"));
      assert.equal(plan.batches.length, 3);
      // Batch 1: critical Tier 3 hazard FIRST!
      assert.deepEqual(plan.batches[0].finding_ids, ["P-crit"]);
      // Batch 2: multi-file root-cause group across a.js & b.js!
      assert.deepEqual(plan.batches[1].finding_ids, ["P-grp1", "P-grp2"]);
      assert.deepEqual(plan.batches[1].files, ["a.js", "b.js"]);
      // Batch 3: 5.8 exempted from Part 5 exclusion!
      assert.deepEqual(plan.batches[2].finding_ids, ["P-58"]);
      // Skipped must account for P-53 (Part 5 micro), P-cond (holds_if), AND P-extra (over --max-batches)!
      assert.ok(plan.skipped.some((s) => s.id === "P-53" && /Part 5/.test(s.reason)));
      assert.ok(plan.skipped.some((s) => s.id === "P-cond" && /holds_if/.test(s.reason)));
      assert.ok(plan.skipped.some((s) => s.id === "P-extra" && /--max-batches/.test(s.reason)));
      assert.equal(plan.summary.planned_findings + plan.summary.skipped, plan.summary.total_input);

      // Verify --include-conditional includes P-cond
      const condPlan = planApply.build(planApply.parseArgs(["--findings", fullJson, "--repo", repo, "--out", path.join(out, "apply-cond"), "--include-conditional"]));
      assert.ok(condPlan.plan.batches.some((b) => b.finding_ids.includes("P-cond")));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("safely snapshots and restores shared files across batches (preserving earlier kept edits) and enforces strict record-apply validation", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-snap-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-snap-out-"));
    try {
      git(repo, ["init", "-b", "main"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Test"]);
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 0;\n");
      fs.writeFileSync(path.join(repo, "other.js"), "export const o = 0;\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "initial"]);

      // Two batches touching the SAME file `shared.js` (different tiers -> separate batches!)
      const finalJson = path.join(out, "final.json");
      fs.writeFileSync(finalJson, JSON.stringify({
        findings: [
          {
            id: "P-1111111111", title: "O(n^2) scan", severity: "high", confidence: "high",
            catalogue_id: "2.2", category: "quadratic", impact_tier: "tier-1-order-of-magnitude",
            file: "shared.js", line: 1, evidence: "quadratic", expected_gain: "50x", risk: "low",
            check: { verdict: "confirmed", severity: "high" },
          },
          {
            id: "P-2222222222", title: "Unbounded cache leak", severity: "high", confidence: "high",
            catalogue_id: "9.3", category: "unbounded-cache", impact_tier: "tier-2-multiple",
            file: "shared.js", line: 1, evidence: "grows forever", expected_gain: "bounds RSS", risk: "eviction",
            check: { verdict: "confirmed", severity: "high" },
          },
        ],
      }));

      const applyDir = path.join(out, "apply");
      const planned = planApply.build(planApply.parseArgs(["--findings", finalJson, "--repo", repo, "--out", applyDir]));
      assert.equal(planned.exit, 0);
      // Same file with different tiers MUST NOT mix into one batch!
      assert.equal(planned.plan.batches.length, 2);
      const planPath = path.join(applyDir, "apply-plan.json");

      // Batch a001: save snapshot -> apply fix to shared.js -> save patch (kept!)
      assert.equal(runCli("snapshot.cjs", ["--plan", planPath, "--batch", "a001", "--repo", repo, "--action", "save"]).status, 0);
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 1; // batch a001 kept win\n");
      assert.equal(runCli("snapshot.cjs", ["--plan", planPath, "--batch", "a001", "--repo", repo, "--action", "patch"]).status, 0);

      // Batch a002 on the SAME file: save snapshot -> edit shared.js + create scratch untracked file -> revert via snapshot restore!
      assert.equal(runCli("snapshot.cjs", ["--plan", planPath, "--batch", "a002", "--repo", repo, "--action", "save"]).status, 0);
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 999; // broken batch a002\n");
      fs.writeFileSync(path.join(repo, "scratch.bench.js"), "// temporary scratch\n");
      assert.equal(runCli("snapshot.cjs", ["--plan", planPath, "--batch", "a002", "--repo", repo, "--action", "restore"]).status, 0);

      // CRITICAL CHECK (C6): shared.js MUST still contain batch a001's kept win, and scratch.bench.js MUST be deleted!
      assert.equal(fs.readFileSync(path.join(repo, "shared.js"), "utf8"), "export const v = 1; // batch a001 kept win\n");
      assert.equal(fs.existsSync(path.join(repo, "scratch.bench.js")), false);

      // Record valid results: a001 kept (benchmark with numeric + direction + pipe in metric), a002 kept via hazard-test
      const resDir = path.join(applyDir, "results");
      fs.writeFileSync(path.join(resDir, "a001.json"), JSON.stringify({
        plan_id: planned.plan.plan_id,
        batch_id: "a001",
        finding_ids: ["P-1111111111"],
        catalogue_ids: ["2.2"],
        status: "kept",
        proof: "benchmark",
        files_modified: ["shared.js"],
        baseline: { command: "node bench.js", metric: "p99 | ms", value: "410 ms", numeric: 410, input_scale: "50k items" },
        after: { command: "node bench.js", metric: "p99 | ms", value: "11 ms", numeric: 11, direction: "lower_is_better", delta: "37.2x faster" },
        correctness: { commands: ["node --test"], passed: true },
        regression_guard: { added: true, location: "test/perf.test.js", description: "linear scaling test" },
        reason: "37x measured speedup",
      }));
      fs.writeFileSync(path.join(resDir, "a002.json"), JSON.stringify({
        plan_id: planned.plan.plan_id,
        batch_id: "a002",
        finding_ids: ["P-2222222222"],
        catalogue_ids: ["9.3"],
        status: "kept",
        proof: "hazard-test",
        files_modified: ["shared.js"],
        hazard_proof: { command: "node test/leak.test.js", before_result: "RSS grew unbounded to 512MB", after_result: "RSS capped at 32MB via LRU" },
        correctness: { commands: ["node --test"], passed: true },
        regression_guard: { added: true, location: "test/leak.test.js", description: "LRU cap assertion" },
        reason: "Closed unbounded cache OOM hazard",
      }));

      const okCli = runCli("record-apply.cjs", ["--plan", planPath, "--results", resDir, "--out", applyDir, "--repo", repo]);
      assert.equal(okCli.status, 0, okCli.stderr);
      const reportMd = fs.readFileSync(path.join(applyDir, "APPLY-REPORT.md"), "utf8");
      assert.match(reportMd, /p99 \\\| ms/); // pipe escaped in Markdown table!
      assert.match(reportMd, /hazard-test/);
      assert.doesNotMatch(reportMd, /\| Catalogue \|/);

      // Rejections in validateBatchResult:
      const baseValid = JSON.parse(fs.readFileSync(path.join(resDir, "a001.json"), "utf8"));
      const expected0 = planned.plan.batches[0];
      const ctx = { plan: planned.plan, repo, planPath };

      // a) Wrong finding_ids
      assert.ok(recordApply.validateBatchResult({ ...baseValid, finding_ids: ["P-WRONG"] }, expected0, ctx).errors.some((e) => /finding_ids/.test(e)));
      // b) Wrong plan_id
      assert.ok(recordApply.validateBatchResult({ ...baseValid, plan_id: "deadbeef0000" }, expected0, ctx).errors.some((e) => /plan_id/.test(e)));
      // c) Regressed numeric delta (410 -> 450 with lower_is_better)
      assert.ok(recordApply.validateBatchResult({ ...baseValid, after: { ...baseValid.after, numeric: 450 } }, expected0, ctx).errors.some((e) => /did not improve/.test(e)));
      // d) Mismatched benchmark command
      assert.ok(recordApply.validateBatchResult({ ...baseValid, after: { ...baseValid.after, command: "node other-bench.js" } }, expected0, ctx).errors.some((e) => /must match/.test(e)));
      // e) No-op correctness command ("true")
      assert.ok(recordApply.validateBatchResult({ ...baseValid, correctness: { commands: ["true"], passed: true } }, expected0, ctx).errors.some((e) => /no-op/.test(e)));
      // f) Out-of-scope source file modified
      assert.ok(recordApply.validateBatchResult({ ...baseValid, files_modified: ["other.js"] }, expected0, ctx).errors.some((e) => /outside planned targets/.test(e)));
      // g) Unchanged file on disk (revert shared.js back to original bytes so hash matches pre_hashes!)
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 0;\n");
      fs.rmSync(path.join(applyDir, "snapshots", "a001", "post-batch.json"), { force: true });
      assert.ok(recordApply.validateBatchResult(baseValid, expected0, ctx).errors.some((e) => /no disk changes/.test(e)));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
