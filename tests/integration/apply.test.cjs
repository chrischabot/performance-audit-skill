"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe } = require("node:test");
const { execFileSync } = require("node:child_process");
const { it } = require("node:test");
const planApply = require("../../skills/performance-audit/apply/plan-apply.cjs");

const SCRIPTS = path.join(__dirname, "../../skills/performance-audit/apply");

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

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

describe("apply pipeline: plan-apply, snapshot, and record-apply", () => {
  it("enforces clean git tree, matching commit, confirmation gate, critical-first ranking, multi-file root-cause groups, 5.8 exemption, and holds_if deferral", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-out-"));
    try {
      git(repo, ["init", "-b", "main"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Test"]);
      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({ name: "app", scripts: { test: "node --test", bench: "node bench.js" } }),
      );
      fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
      fs.writeFileSync(path.join(repo, "b.js"), "export const b = 2;\n");
      fs.writeFileSync(path.join(repo, "c.js"), "export const c = 3;\n");
      fs.writeFileSync(path.join(repo, "d.js"), "export const d = 4;\n");
      fs.writeFileSync(path.join(repo, "Cargo.toml"), '[package]\nname = "x"\n');
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "initial"]);
      const headSha = git(repo, ["rev-parse", "HEAD"]).trim();

      // 1. All-unchecked findings MUST be skipped unless --include-unchecked is passed (catches C7!)
      const uncheckedJson = path.join(out, "unchecked.json");
      fs.writeFileSync(
        uncheckedJson,
        JSON.stringify({
          commit: headSha,
          findings: [
            {
              id: "P-0000000001",
              title: "Unchecked quadratic",
              severity: "high",
              confidence: "high",
              catalogue_id: "2.2",
              category: "quadratic",
              impact_tier: "tier-1-order-of-magnitude",
              file: "a.js",
              line: 1,
              evidence: "O(n^2)",
              expected_gain: "10x",
              risk: "low",
            },
          ],
        }),
      );
      const uncheckedPlan = planApply.build(
        planApply.parseArgs(["--findings", uncheckedJson, "--repo", repo, "--out", path.join(out, "u1")]),
      );
      assert.equal(uncheckedPlan.exit, 10);
      assert.match(uncheckedPlan.plan.skipped[0].reason, /unchecked/i);

      const optedInPlan = planApply.build(
        planApply.parseArgs([
          "--findings",
          uncheckedJson,
          "--repo",
          repo,
          "--out",
          path.join(out, "u2"),
          "--include-unchecked",
        ]),
      );
      assert.equal(optedInPlan.exit, 0);
      assert.equal(optedInPlan.plan.batches.length, 1);

      // 2. Dirty working tree & stale audited commit MUST be refused unless --allow-dirty / --allow-stale
      fs.appendFileSync(path.join(repo, "a.js"), "// dirty\n");
      assert.throws(
        () =>
          planApply.build(
            planApply.parseArgs([
              "--findings",
              uncheckedJson,
              "--repo",
              repo,
              "--out",
              path.join(out, "d1"),
              "--include-unchecked",
            ]),
          ),
        /uncommitted change/i,
      );
      const dirtyAllowed = planApply.build(
        planApply.parseArgs([
          "--findings",
          uncheckedJson,
          "--repo",
          repo,
          "--out",
          path.join(out, "d2"),
          "--include-unchecked",
          "--allow-dirty",
        ]),
      );
      assert.equal(dirtyAllowed.exit, 0);
      git(repo, ["checkout", "--", "a.js"]);

      const staleJson = path.join(out, "stale.json");
      fs.writeFileSync(
        staleJson,
        JSON.stringify({
          commit: "0000000000000000000000000000000000000000",
          findings: JSON.parse(fs.readFileSync(uncheckedJson, "utf8")).findings,
        }),
      );
      assert.throws(
        () =>
          planApply.build(
            planApply.parseArgs([
              "--findings",
              staleJson,
              "--repo",
              repo,
              "--out",
              path.join(out, "s1"),
              "--include-unchecked",
            ]),
          ),
        /differs from repository HEAD/i,
      );
      const staleAllowed = planApply.build(
        planApply.parseArgs([
          "--findings",
          staleJson,
          "--repo",
          repo,
          "--out",
          path.join(out, "s2"),
          "--include-unchecked",
          "--allow-stale",
        ]),
      );
      assert.equal(staleAllowed.exit, 0);

      // 3. Full priority + grouping + exemptions test:
      // - P-crit: critical Tier 3 event-loop blocking on c.js -> MUST rank #1 (before medium Tier 1!)
      // - P-grp1 + P-grp2: multi-file root-cause group across a.js & b.js (Tier 1) -> single multi-file batch #2
      // - P-58: Check 5.8 (Compiler/build config) on Cargo.toml -> MUST be included by default (exempt from Part 5 micro exclusion!)
      // - P-53: Check 5.3 (Branch micro-opt) even if impact_tier forged as tier-2 -> MUST be excluded by catalogue_id!
      // - P-cond: finding with holds_if -> deferred by default unless --include-conditional
      // - P-overflow: extra finding that does not fit into the time -> MUST appear in skipped[]!
      const fullJson = path.join(out, "final.json");
      fs.writeFileSync(
        fullJson,
        JSON.stringify({
          commit: headSha,
          groups: [{ ids: ["P-grp1", "P-grp2"], root_cause: "Shared unbounded fan-out helper", severity: "high" }],
          findings: [
            {
              id: "P-crit",
              title: "Sync fs blocking event loop",
              severity: "critical",
              confidence: "high",
              catalogue_id: "6.6",
              category: "event-loop-blocking",
              impact_tier: "tier-3-large-percent",
              file: "c.js",
              line: 1,
              evidence: "blocks all concurrent requests",
              expected_gain: "eliminates p99 stall",
              risk: "low",
              check: { verdict: "confirmed", severity: "critical" },
            },
            {
              id: "P-grp1",
              title: "Fan-out caller A",
              severity: "high",
              confidence: "high",
              catalogue_id: "2.2",
              category: "quadratic",
              impact_tier: "tier-1-order-of-magnitude",
              file: "a.js",
              line: 1,
              evidence: "calls slow helper in loop",
              expected_gain: "20x",
              risk: "low",
              check: { verdict: "confirmed", severity: "high" },
            },
            {
              id: "P-grp2",
              title: "Fan-out caller B",
              severity: "high",
              confidence: "high",
              catalogue_id: "2.2",
              category: "quadratic",
              impact_tier: "tier-1-order-of-magnitude",
              file: "b.js",
              line: 1,
              evidence: "same root cause",
              expected_gain: "20x",
              risk: "low",
              check: { verdict: "confirmed", severity: "high" },
            },
            {
              id: "P-58",
              title: "Missing release LTO in Cargo.toml",
              severity: "medium",
              confidence: "high",
              catalogue_id: "5.8",
              category: "compiler-config",
              impact_tier: "tier-4-hot-proven-micro",
              file: "Cargo.toml",
              line: 1,
              evidence: "lto defaults to false",
              expected_gain: "15% faster binary",
              risk: "longer release build",
              check: { verdict: "confirmed", severity: "medium" },
            },
            {
              id: "P-53",
              title: "Forged-tier branch micro-opt",
              severity: "high",
              confidence: "high",
              catalogue_id: "5.3",
              category: "branch-prediction",
              impact_tier: "tier-2-multiple",
              file: "a.js",
              line: 1,
              evidence: "branch in loop",
              expected_gain: "2%",
              risk: "readability",
              check: { verdict: "confirmed", severity: "high" },
            },
            {
              id: "P-cond",
              title: "Missing index on external table",
              severity: "high",
              confidence: "medium",
              catalogue_id: "10.2",
              category: "missing-index",
              impact_tier: "tier-2-multiple",
              file: "d.js",
              line: 1,
              evidence: "query filter",
              expected_gain: "10x",
              risk: "write overhead",
              holds_if: "production table lacks composite index on (tenant_id, created_at)",
              check: { verdict: "confirmed", severity: "high" },
            },
            {
              id: "P-extra",
              title: "Tier 3 allocation on d.js",
              severity: "medium",
              confidence: "medium",
              catalogue_id: "4.1",
              category: "hot-alloc",
              impact_tier: "tier-3-large-percent",
              file: "d.js",
              line: 1,
              evidence: "alloc in loop",
              expected_gain: "15%",
              risk: "low",
              check: { verdict: "confirmed", severity: "medium" },
            },
          ],
        }),
      );

      const applyDir = path.join(out, "apply");
      const plannedCli = runCli("plan-apply.cjs", [
        "--findings",
        fullJson,
        "--repo",
        repo,
        "--out",
        applyDir,
        "--min-severity",
        "medium",
        "--minutes",
        "6",
        "--parallel",
        "2",
      ]);
      assert.equal(plannedCli.status, 0, plannedCli.stderr);
      const plan = JSON.parse(fs.readFileSync(path.join(applyDir, "apply-plan.json"), "utf8"));
      // Six minutes leave room for two findings for each of the two agents. The critical one comes first, and the
      // compiler setting (5.8) is not left out with the rest of Part 5.
      assert.equal(plan.batches.length, 2);
      assert.deepEqual(plan.batches[0].finding_ids, ["P-crit", "P-58"]);
      // Batch 2: multi-file root-cause group across a.js & b.js!
      assert.deepEqual(plan.batches[1].finding_ids, ["P-grp1", "P-grp2"]);
      assert.deepEqual(plan.batches[1].files, ["a.js", "b.js"]);
      // Skipped must account for P-53 (Part 5 micro), P-cond (holds_if), AND P-extra (no time)!
      assert.ok(plan.skipped.some((s) => s.id === "P-53" && /Part 5/.test(s.reason)));
      assert.ok(plan.skipped.some((s) => s.id === "P-cond" && /holds_if/.test(s.reason)));
      assert.ok(plan.skipped.some((s) => s.id === "P-extra" && /does not fit into --minutes 6/.test(s.reason)));
      assert.equal(plan.summary.planned_findings + plan.summary.skipped, plan.summary.total_input);

      // Verify --include-conditional includes P-cond
      const condPlan = planApply.build(
        planApply.parseArgs([
          "--findings",
          fullJson,
          "--repo",
          repo,
          "--out",
          path.join(out, "apply-cond"),
          "--include-conditional",
        ]),
      );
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
      fs.writeFileSync(
        finalJson,
        JSON.stringify({
          findings: [
            {
              id: "P-1111111111",
              title: "O(n^2) scan",
              severity: "high",
              confidence: "high",
              catalogue_id: "2.2",
              category: "quadratic",
              impact_tier: "tier-1-order-of-magnitude",
              file: "shared.js",
              line: 1,
              evidence: "quadratic",
              expected_gain: "50x",
              risk: "low",
              check: { verdict: "confirmed", severity: "high" },
            },
            {
              id: "P-2222222222",
              title: "Unbounded cache leak",
              severity: "high",
              confidence: "high",
              catalogue_id: "9.3",
              category: "unbounded-cache",
              impact_tier: "tier-2-multiple",
              file: "shared.js",
              line: 1,
              evidence: "grows forever",
              expected_gain: "bounds RSS",
              risk: "eviction",
              check: { verdict: "confirmed", severity: "high" },
            },
          ],
        }),
      );

      const applyDir = path.join(out, "apply");
      const planned = planApply.build(
        planApply.parseArgs(["--findings", finalJson, "--repo", repo, "--out", applyDir]),
      );
      assert.equal(planned.exit, 0);
      // One file has one agent.
      const [both] = planned.plan.batches;
      assert.deepEqual([planned.plan.batches.length, both.finding_ids.length], [1, 2]);
      // A plan of an earlier version: two batches one after the other in the same file, each measured alone.
      const planPath = path.join(applyDir, "apply-plan.json");
      const alone = [
        { ...both, batch_id: "a001", finding_ids: ["P-1111111111"], catalogue_ids: ["2.2"] },
        { ...both, batch_id: "a002", finding_ids: ["P-2222222222"], catalogue_ids: ["9.3"] },
      ];
      fs.writeFileSync(planPath, JSON.stringify({ ...planned.plan, batches: alone }));

      // Batch a001: save snapshot -> apply fix to shared.js -> save patch (kept!)
      assert.equal(
        runCli("snapshot.cjs", ["--plan", planPath, "--batch", "a001", "--repo", repo, "--action", "save"]).status,
        0,
      );
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 1; // batch a001 kept win\n");
      assert.equal(
        runCli("snapshot.cjs", ["--plan", planPath, "--batch", "a001", "--repo", repo, "--action", "patch"]).status,
        0,
      );

      // Batch a002 on the SAME file: save snapshot -> edit shared.js + create scratch untracked file -> revert via snapshot restore!
      assert.equal(
        runCli("snapshot.cjs", ["--plan", planPath, "--batch", "a002", "--repo", repo, "--action", "save"]).status,
        0,
      );
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 999; // broken batch a002\n");
      fs.writeFileSync(path.join(repo, "scratch.bench.js"), "// temporary scratch\n");
      // Another agent works in the same checkout while the batch runs.
      fs.writeFileSync(path.join(repo, "other.js"), "export const o = 1; // not this batch\n");
      fs.writeFileSync(path.join(repo, "new-feature.js"), "// not this batch\n");
      const restore = ["--plan", planPath, "--batch", "a002", "--repo", repo, "--action", "restore"];
      const built = new Date(1000);
      assert.equal(runCli("snapshot.cjs", [...restore, "--extra", "scratch.bench.js"]).status, 0);
      fs.utimesSync(path.join(repo, "shared.js"), built, built);
      assert.equal(runCli("snapshot.cjs", restore).status, 0);
      assert.equal(fs.statSync(path.join(repo, "shared.js")).mtimeMs, 1000, "an unchanged file is not built again");
      assert.match(fs.readFileSync(path.join(repo, "other.js"), "utf8"), /not this batch/);
      assert.ok(fs.existsSync(path.join(repo, "new-feature.js")), "new files of others stay");
      git(repo, ["checkout", "--", "other.js"]);
      fs.rmSync(path.join(repo, "new-feature.js"));

      // CRITICAL CHECK (C6): shared.js MUST still contain batch a001's kept win, and scratch.bench.js MUST be deleted!
      assert.equal(
        fs.readFileSync(path.join(repo, "shared.js"), "utf8"),
        "export const v = 1; // batch a001 kept win\n",
      );
      assert.equal(fs.existsSync(path.join(repo, "scratch.bench.js")), false);

      const resDir = path.join(applyDir, "results");
      const planId = planned.plan.plan_id;
      const kept = {
        plan_id: planId,
        batch_id: "a001",
        finding_ids: ["P-1111111111"],
        catalogue_ids: ["2.2"],
        status: "kept",
        proof: "benchmark",
        files_modified: ["shared.js"],
        measurement: {
          command: "node bench.js",
          metric: "p99 | latency",
          unit: "ms",
          direction: "lower_is_better",
          input_scale: "50k items",
          before: [410, 412, 408, 415, 411],
          after: [11, 11.2, 10.8, 11.1, 10.9],
        },
        side_effects: [
          {
            command: "node bench.js --rss",
            metric: "peak RSS",
            unit: "MB",
            direction: "lower_is_better",
            before: [118, 119, 118, 120, 118],
            after: [119, 118, 120, 119, 118],
          },
        ],
        correctness: { commands: ["node --test"], passed: true },
        regression_guard: { added: true, location: "test/perf.test.js", description: "linear scaling test" },
        reason: "37x measured speedup",
      };
      const reverted = {
        plan_id: planId,
        batch_id: "a002",
        finding_ids: ["P-2222222222"],
        catalogue_ids: ["9.3"],
        status: "reverted",
        reason: "the cap broke eviction order",
      };
      const recordAll = (a001, a002) => {
        fs.writeFileSync(path.join(resDir, "a001.json"), JSON.stringify(a001));
        fs.writeFileSync(path.join(resDir, "a002.json"), JSON.stringify(a002));
        const cli = runCli("record-apply.cjs", [
          "--plan",
          planPath,
          "--results",
          resDir,
          "--out",
          applyDir,
          "--repo",
          repo,
        ]);
        return { ...cli, log: JSON.parse(fs.readFileSync(path.join(applyDir, "apply-log.json"), "utf8")) };
      };

      const ok = recordAll(kept, reverted);
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(ok.log.batches[0].measurement.result.after, 11);
      const report = fs.readFileSync(path.join(applyDir, "APPLY-REPORT.md"), "utf8");
      assert.match(report, /p99 \\\| latency/, "a pipe cannot break the table");
      assert.match(report, /-97\.3%/, "the script computes the change");
      assert.match(report, /git apply -R "[^"]*\/patches\/a001\.patch"/);

      // The recorded patch really undoes the batch.
      git(repo, ["apply", "-R", path.join(applyDir, "patches/a001.patch")]);
      assert.equal(fs.readFileSync(path.join(repo, "shared.js"), "utf8"), "export const v = 0;\n");

      const m = kept.measurement;
      const tens = (from) => Array.from({ length: 10 }, (_, i) => from + i);
      const rejected = [
        ["another finding", { finding_ids: ["P-WRONG"] }, /finding_ids must be exactly/],
        ["another plan", { plan_id: "deadbeef0000" }, /plan_id must be/],
        ["a slower result", { measurement: { ...m, after: [450, 451, 452, 455, 453] } }, /regressed/],
        ["a gain inside noise", { measurement: { ...m, after: [409, 413, 407, 412, 410] } }, /beyond noise/],
        ["a gain too small to matter", { measurement: { ...m, after: [405, 406, 404, 407, 405.5] } }, /beyond noise/],
        ["too few samples", { measurement: { ...m, after: [11] } }, /at least 5/],
        ["a summary in place of samples", { measurement: { ...m, before: "410 ms" } }, /at least 5/],
        ["no measurement", { measurement: undefined }, /measurement is required/],
        ["a fake benchmark", { measurement: { ...m, command: "echo 11" } }, /command/],
        [
          "a side effect that regressed",
          { side_effects: [{ ...kept.side_effects[0], after: [512, 520, 515, 530, 518] }] },
          /side effect "peak RSS" may have regressed/,
        ],
        [
          "a side effect that probably regressed",
          {
            side_effects: [
              { ...kept.side_effects[0], before: [100, 102, 105, 118, 125], after: [115, 138, 145, 150, 160] },
            ],
          },
          /side effect "peak RSS" may have regressed/,
        ],
        [
          "a faster median with a far slower tail",
          { measurement: { ...m, before: tens(100), after: [...tens(50).slice(1), 5000] } },
          /slowest samples got worse: 109 -> 5000/,
        ],
        [
          "a timing that claims to have no noise",
          { measurement: { ...m, deterministic: true, before: [100], after: [50] } },
          /varies between runs/,
        ],
        [
          "a count that hardly moved",
          { measurement: { ...m, metric: "queries", unit: "", deterministic: true, before: [1000], after: [999] } },
          /beyond noise/,
        ],
        ["an empty program", { measurement: { ...m, command: 'node -e ""' } }, /command/],
        [
          "env in front of a no-op",
          { correctness: { commands: ["env CI=1 true"], passed: true } },
          /real test command/,
        ],
        ["a no-op test command", { correctness: { commands: ["true"], passed: true } }, /real test command/],
        ["failed tests", { correctness: { commands: ["node --test"], passed: false } }, /real test command/],
        ["a file outside the batch", { files_modified: ["shared.js", "other.js"] }, /outside the batch/],
        [
          "a file that the patch does not change",
          { files_modified: ["shared.js", "x.test.js"] },
          /does not match the recorded patch/,
        ],
      ];
      for (const [name, change, why] of rejected) {
        const res = recordAll({ ...kept, ...change }, reverted);
        assert.equal(res.status, 3, name);
        assert.equal(res.log.summary.kept, 0, name);
        assert.match(res.log.gaps.join("\n"), why, name);
      }

      // A fix can need a file that the finding did not name. It counts when the patch has it and the result says why.
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 1;\n");
      fs.writeFileSync(path.join(repo, "shared.h.js"), "export const h = 1;\n");
      const again = ["--plan", planPath, "--batch", "a001", "--repo", repo, "--action", "patch", "--extra"];
      assert.equal(runCli("snapshot.cjs", [...again, "shared.h.js"]).status, 0);
      const wider = { ...kept, files_modified: undefined };
      assert.match(recordAll(wider, reverted).log.gaps.join("\n"), /outside the batch.*shared\.h\.js.*other_files/);
      const why = "declares the function that shared.js calls";
      const explained = recordAll({ ...wider, other_files: { "shared.h.js": why } }, reverted);
      assert.equal(explained.status, 0, explained.stderr);
      const wide = fs.readFileSync(path.join(applyDir, "APPLY-REPORT.md"), "utf8");
      assert.match(wide, /\*\*Also changed:\*\* `shared\.h\.js`: declares the function/);
      git(repo, ["apply", "-R", path.join(applyDir, "patches/a001.patch")]);
      assert.equal(fs.existsSync(path.join(repo, "shared.h.js")), false, "the patch undoes the other file too");
      fs.writeFileSync(path.join(repo, "shared.js"), "export const v = 1;\n");
      assert.equal(runCli("snapshot.cjs", again.slice(0, -1)).status, 0);

      // A batch that was restored has no patch, so it cannot be reported as kept.
      const claimed = { ...kept, batch_id: "a002", finding_ids: ["P-2222222222"], catalogue_ids: ["9.3"] };
      assert.match(recordAll(kept, claimed).log.gaps.join("\n"), /a002: no patch was recorded/);

      const hazard = {
        ...kept,
        proof: "hazard-test",
        measurement: undefined,
        hazard_proof: {
          command: "node test/leak.test.js",
          before_result: "RSS grew to 512 MB",
          after_result: "RSS stayed at 32 MB",
        },
      };
      // A quadratic scan is measurable, so a story about before and after is not enough.
      assert.match(recordAll(hazard, reverted).log.gaps.join("\n"), /check 2\.2 is about speed or size/);
      const planJson = JSON.parse(fs.readFileSync(planPath, "utf8"));
      planJson.batches[0].catalogue_ids = ["9.3"];
      fs.writeFileSync(planPath, JSON.stringify(planJson));
      const leak = { ...hazard, catalogue_ids: ["9.3"] };
      assert.equal(recordAll(leak, reverted).status, 0);
      const same = { ...leak.hazard_proof, after_result: leak.hazard_proof.before_result };
      assert.equal(recordAll({ ...leak, hazard_proof: same }, reverted).status, 3);
      planJson.batches[0].catalogue_ids = ["2.2"];
      fs.writeFileSync(planPath, JSON.stringify(planJson));
      const deterministic = { ...m, metric: "queries", unit: "", deterministic: true, before: [101], after: [2] };
      assert.equal(recordAll({ ...kept, measurement: deterministic }, reverted).status, 0);
      assert.equal(recordAll({ ...kept, measurement: { ...deterministic, after: [2, 3] } }, reverted).status, 3);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses a snapshot that an older version saved, instead of restoring nothing and looking done", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-old-"));
    try {
      const planPath = path.join(repo, "out", "apply-plan.json");
      const saved = path.join(repo, "out", "snapshots", "a001", "manifest.json");
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.writeFileSync(planPath, JSON.stringify({ batches: [{ batch_id: "a001", files: ["a.js"] }] }));
      const args = ["--plan", planPath, "--batch", "a001", "--repo", repo, "--action"];
      for (const old of [
        { version: 1, files: {} },
        { version: 2, is_git: false, head: null, has_index: false, files: {} },
      ]) {
        fs.writeFileSync(saved, JSON.stringify(old));
        for (const action of ["restore", "patch"]) {
          const res = runCli("snapshot.cjs", [...args, action]);
          assert.equal(res.status, 2, res.stdout);
          assert.match(res.stderr, /older version of this skill saved batch "a001"/);
        }
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("gives each agent files of its own, with the header of a source file and shared root causes together", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-lanes-"));
    try {
      const names = ["src/Folk.cpp", "include/Folk.h", ...Array.from({ length: 30 }, (_, i) => `src/f${i % 15}.ts`)];
      const findings = names.map((file, i) => ({
        ...{
          id: `P-${i}`,
          title: "t",
          severity: i % 3 ? "medium" : "high",
          confidence: "high",
          catalogue_id: "2.2",
          file,
        },
        ...{ category: "c", line: 1, evidence: "e", expected_gain: "g", risk: "r", check: { verdict: "confirmed" } },
      }));
      const file = path.join(dir, "final.json");
      fs.writeFileSync(file, JSON.stringify({ findings, groups: [{ ids: ["P-2", "P-3"], root_cause: "one helper" }] }));
      const planned = (...more) =>
        planApply.build(
          planApply.parseArgs(["--findings", file, "--repo", dir, "--out", path.join(dir, "o"), ...more]),
        );
      const { plan } = planned("--parallel", "4", "--min-severity", "medium");
      const laneOf = (id) => plan.batches.findIndex((b) => b.finding_ids.includes(id));
      assert.equal(laneOf("P-0"), laneOf("P-1"), "Folk.cpp and Folk.h");
      assert.equal(laneOf("P-2"), laneOf("P-3"), "one root cause");
      const files = plan.batches.flatMap((b) => b.files);
      assert.equal(new Set(files).size, files.length, "no file has two agents");
      assert.deepEqual(plan.batches.map((b) => b.finding_ids.length).sort(), [8, 8, 8, 8]);
      const packet = fs.readFileSync(path.join(dir, "o/packets/a001.md"), "utf8");
      assert.match(packet, /about 36 minutes/);
      // Less time: fewer findings, and the severe ones are the ones that stay.
      const short = planned("--parallel", "2", "--minutes", "6", "--min-severity", "medium").plan;
      assert.equal(short.summary.planned_findings, 4);
      const high = new Set(findings.filter((f) => f.severity === "high").map((f) => f.id));
      assert.ok(short.batches.every((b) => high.has(b.finding_ids[0])));
      assert.equal(planned("--minutes", "0").plan.summary.planned_findings, high.size, "medium only when asked");
      // The next run leaves out what is decided, and takes what there was no time for.
      const log = path.join(dir, "apply-log.json");
      const batches = [
        { status: "kept", finding_ids: ["P-0"] },
        { status: "reverted", finding_ids: ["P-3"] },
        { status: "deferred", finding_ids: ["P-6"] },
      ];
      fs.writeFileSync(log, JSON.stringify({ batches }));
      const next = planned("--minutes", "0", "--done", log).plan;
      const ids = next.batches.flatMap((b) => b.finding_ids);
      assert.deepEqual([ids.includes("P-0"), ids.includes("P-3"), ids.includes("P-6")], [false, false, true]);
      assert.ok(next.skipped.some((s) => s.id === "P-0" && /fixed in an earlier run/.test(s.reason)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts all batches on one shared proof, and none of them when a benchmark is worse", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-together-"));
    try {
      const batch = (batch_id, ids, files) => ({ batch_id, files, finding_ids: ids, catalogue_ids: ["2.2"] });
      const plan = path.join(dir, "apply-plan.json");
      const batches = [batch("a001", ["P-1", "P-2"], ["a.js"]), batch("a002", ["P-3"], ["b.js"])];
      fs.writeFileSync(plan, JSON.stringify({ version: 4, plan_id: "p", batches }));
      const results = path.join(dir, "results");
      fs.mkdirSync(results);
      const write = (name, value) => fs.writeFileSync(path.join(results, `${name}.json`), JSON.stringify(value));
      const bench = (name, before, after) => {
        const measurement = { command: "./bench", metric: "CPU time", unit: "ms", direction: "lower_is_better" };
        write(`${name}.bench`, { batch_id: name, measurement: { ...measurement, before, after }, side_effects: [] });
      };
      const record = () => {
        const run = runCli("record-apply.cjs", ["--plan", plan, "--results", results, "--out", dir]);
        return { ...run, log: JSON.parse(fs.readFileSync(path.join(dir, "apply-log.json"), "utf8")) };
      };
      const slow = [100, 101, 102, 103, 104];
      const fast = slow.map((v) => v / 2);
      write("a001", { fixed: ["P-1"], skipped: { "P-2": "no time" }, files_modified: ["a.js"] });
      write("a002", { fixed: ["P-3"], skipped: {}, files_modified: ["b.js"] });
      write("all", { correctness: { commands: ["npm test"], passed: true } });
      bench("combat", slow, fast);
      bench("save", slow, slow);

      const good = record();
      assert.equal(good.status, 0, good.stderr + good.log.gaps);
      assert.deepEqual([good.log.summary.kept, good.log.summary.findings_fixed], [2, 2]);
      const report = fs.readFileSync(path.join(dir, "APPLY-REPORT.md"), "utf8");
      assert.match(report, /\| combat \| CPU time \| 102 ms \| 51 ms \| -50\.0% \| improved \|/);
      assert.match(report, /How much each batch adds is not known/);
      assert.match(report, /\*\*Not fixed:\*\* P-2: no time/);

      // An Unreal test is a test. A batch without its patch file gets no undo command.
      const snap = path.join(dir, "snapshots/a002");
      fs.mkdirSync(snap, { recursive: true });
      fs.writeFileSync(
        path.join(snap, "post-batch.json"),
        JSON.stringify({ changed_files: ["b.js", "x/FolkTests.cpp"] }),
      );
      write("a002", { fixed: ["P-3"], skipped: {}, files_modified: ["b.js", "x/FolkTests.cpp"] });
      const checked = runCli("record-apply.cjs", ["--plan", plan, "--results", results, "--out", dir, "--repo", dir]);
      assert.match(checked.stdout, /1 kept/);
      const noPatch = fs.readFileSync(path.join(dir, "APPLY-REPORT.md"), "utf8");
      assert.match(noPatch, /a002: its patch file does not exist/);
      assert.doesNotMatch(noPatch, /a002\.patch/);
      write("a002", { fixed: ["P-3"], skipped: {}, files_modified: ["b.js"] });

      const gapsWhen = (change) => {
        change();
        const bad = record();
        assert.equal(bad.status, 3);
        return bad.log.gaps.join("\n");
      };
      assert.match(
        gapsWhen(() => bench("save", fast, slow)),
        /benchmark save: "CPU time" may be worse[\s\S]*a001: .*do not prove/,
      );
      assert.match(
        gapsWhen(() => ["save", "combat"].map((name) => bench(name, slow, slow))),
        /no benchmark .* shows a gain/,
      );
      bench("combat", slow, fast);
      assert.match(
        gapsWhen(() => write("a001", { fixed: ["P-1"], skipped: {}, files_modified: ["a.js"] })),
        /each of P-1, P-2 must be either in fixed or in skipped/,
      );
      write("all", { correctness: { commands: ["npm test"], passed: true }, reverted: { a001: "broke the build" } });
      const back = record();
      assert.equal(back.status, 0, back.log.gaps.join());
      assert.deepEqual([back.log.summary.kept, back.log.summary.reverted], [1, 1]);
      assert.match(
        gapsWhen(() => write("all", { correctness: { commands: ["true"], passed: true } })),
        /real test command/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plans by severity first and leverage second, and treats compiler settings as tier 3", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-order-"));
    try {
      const finding = (id, file, catalogue, severity, check = {}) => ({
        ...{ id, title: id, severity, confidence: "high", catalogue_id: catalogue, category: "c", file, line: 1 },
        ...{ evidence: "e", expected_gain: "g", risk: "r" },
        check: { verdict: "confirmed", severity, reason: "r", evidence: `${file}:1`, ...check },
      });
      const file = path.join(dir, "final.json");
      const micro = { impact_tier: "tier-4-hot-proven-micro" };
      const findings = [
        finding("presize", "a.js", "3.12", "medium"),
        finding("compiler", "Cargo.toml", "5.8", "medium", micro),
        finding("queries", "b.js", "10.1", "high"),
        finding("quadratic", "c.js", "2.2", "high"),
        finding("leak", "d.js", "4.5", "critical"),
      ];
      fs.writeFileSync(file, JSON.stringify({ findings }));
      const { plan } = planApply.build(
        planApply.parseArgs([
          "--min-severity",
          "medium",
          "--findings",
          file,
          "--repo",
          dir,
          "--out",
          path.join(dir, "o"),
        ]),
      );
      assert.deepEqual(
        plan.batches.flatMap((b) => b.finding_ids),
        ["leak", "quadratic", "queries", "presize", "compiler"],
      );
      assert.equal(plan.batches.at(-1).top_tier, "tier-3-large-percent");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves out what others own, puts hot paths first, and marks files that changed since the audit", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-apply-own-"));
    try {
      const repo = path.join(dir, "repo");
      fs.mkdirSync(repo);
      const names = ["area/cold.js", "area/hot.js", "theirs/x.js", "area/HillsA.js"];
      const blobs = {};
      git(repo, ["init", "-q", "-b", "main"]);
      for (const name of names) {
        fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
        fs.writeFileSync(path.join(repo, name), `// ${name}\n`);
        blobs[name] = git(repo, ["hash-object", name]).trim();
      }
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "x"]);
      const findings = names.map((file) => ({
        ...{ id: file, title: file, severity: "high", confidence: "high", catalogue_id: "2.2", category: "c", file },
        ...{ line: 1, evidence: "e", expected_gain: "g", risk: "r", check: { verdict: "confirmed", severity: "high" } },
      }));
      fs.writeFileSync(path.join(dir, "final.json"), JSON.stringify({ commit: "0".repeat(40), findings }));
      fs.writeFileSync(
        path.join(dir, "baseline.json"),
        JSON.stringify({ files: { ...blobs, "area/hot.js": "1".repeat(40) } }),
      );
      fs.writeFileSync(path.join(dir, "profile.md"), "## Hot paths\n### HP1 Hot\n- paths: `area/hot.js`\n");
      const args = ["--findings", path.join(dir, "final.json"), "--repo", repo, "--out", path.join(dir, "o")];
      const more = ["--profile", path.join(dir, "profile.md"), "--exclude", "theirs", "--exclude", "area/Hills*"];
      const { plan } = planApply.build(planApply.parseArgs([...args, ...more]));
      assert.deepEqual(
        plan.batches.map((b) => [b.files[0], b.changed_since_audit]),
        [
          ["area/hot.js", ["area/hot.js"]],
          ["area/cold.js", undefined],
        ],
      );
      assert.deepEqual(plan.skipped.map((s) => s.reason).sort(), [
        "left out with --exclude area/Hills*",
        "left out with --exclude theirs",
      ]);
      assert.match(
        fs.readFileSync(path.join(dir, "o/packets/a001.md"), "utf8"),
        /Changed since the audit: `area\/hot\.js`/,
      );
      // Without the baseline nobody can tell which files changed, so another commit stops the plan.
      fs.rmSync(path.join(dir, "baseline.json"));
      assert.throws(() => planApply.build(planApply.parseArgs(args)), /differs from repository HEAD/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
