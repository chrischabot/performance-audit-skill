"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const adviseMod = require("../advise.cjs");
const planner = require("./plan-units.cjs");
const merger = require("./merge-units.cjs");
const crossUnit = require("./cross-unit.cjs");
const finalReport = require("./final-report.cjs");

function git(repo, args) {
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
}

describe("full unit-review, advise, cross-unit, and final-report pipeline", () => {
  it("runs advise -> plan -> merge -> second-check -> cross-unit/hotpath/entry/history/variants/chains -> final-report", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-unit-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-unit-out-"));
    const out2 = fs.mkdtempSync(path.join(os.tmpdir(), "perf-unit-out2-"));
    try {
      git(repo, ["init", "-b", "main"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Test"]);

      fs.mkdirSync(path.join(repo, "src/api"), { recursive: true });
      fs.mkdirSync(path.join(repo, "src/db"), { recursive: true });
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node --test", bench: "node bench.js" }, devDependencies: { vitest: "^2.0.0" } }));
      fs.writeFileSync(path.join(repo, "PERFORMANCE-PROFILE.md"), [
        "# Performance profile: demo",
        "## Budgets and SLOs",
        "- B1 API p99 latency must stay under 100 ms for 10,000 rows.",
        "## Hot paths",
        "### HP1 Orders",
        "- paths: `src/api/**`, `src/db/**`",
      ].join("\n"));
      fs.writeFileSync(path.join(repo, "src/api/orders.ts"), [
        "import { loadItems } from '../db/items';",
        "export async function getOrders(router, ids: string[], allowed: string[]) {",
        "  const matched = ids.filter((id) => allowed.includes(id));",
        "  const out = [];",
        "  for (const id of matched) {",
        "    out.push(await loadItems(id));",
        "  }",
        "  return out;",
        "}",
        "",
      ].join("\n"));
      fs.writeFileSync(path.join(repo, "src/db/items.ts"), [
        "export async function loadItems(id: string) {",
        "  const re = new RegExp('^item-' + id);",
        "  return db.query('SELECT * FROM items WHERE id = $1', [id]).filter((x) => re.test(x.name));",
        "}",
        "",
      ].join("\n"));
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "initial commit"]);

      // Second commit with a perf-fix message for --history lens
      fs.appendFileSync(path.join(repo, "src/db/items.ts"), "// cached index helper\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "perf: fix N+1 query in user summary latency"]);

      // 1. Advise
      const advice = adviseMod.advise(adviseMod.parseArgs(["--repo", repo, "--request", "apply"]));
      assert.ok(advice.units >= 1);
      assert.equal(advice.profile, "PERFORMANCE-PROFILE.md");
      assert.equal(advice.history_seeds, 1);
      assert.ok(advice.stated_invariants >= 1);
      assert.ok(advice.steps.some((s) => /Apply mode/.test(s.name)));

      // 2. Plan
      const planDir = path.join(out, "plan");
      const plan = planner.build(planner.parseArgs(["--repo", repo, "--out", planDir]));
      assert.ok(plan.units.length >= 1);
      const u0 = plan.units[0];
      assert.ok(fs.existsSync(path.join(planDir, u0.packet)));

      // 3. Unit results (cover all units in plan)
      const resultsDir = path.join(out, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      for (const u of plan.units) {
        const hasOrders = u.files.includes("src/api/orders.ts");
        const reply = hasOrders ? {
          findings: [
            {
              title: "Quadratic Array.includes inside filter over ids",
              severity: "high",
              confidence: "high",
              catalogue_id: "2.2",
              category: "accidentally-quadratic",
              file: "src/api/orders.ts",
              line: 3,
              function: "getOrders",
              path: "src/api/orders.ts:2 -> src/api/orders.ts:3",
              evidence: "calls allowed.includes(id) inside ids.filter; O(n*m) for up to 10k rows",
              expected_gain: "10x-100x faster matching; confirm with node bench.js",
              risk: "negligible; Set uses O(m) memory",
              fix: "const allowedSet = new Set(allowed); ids.filter(id => allowedSet.has(id))",
            },
            {
              title: "Sequential await inside loop calling loadItems",
              severity: "high",
              confidence: "medium",
              catalogue_id: "6.7",
              category: "sequential-awaits",
              file: "src/api/orders.ts",
              line: 6,
              function: "getOrders",
              path: "src/api/orders.ts:5 -> src/api/orders.ts:6",
              evidence: "awaits loadItems sequentially per matched id",
              expected_gain: "5x-20x lower latency via batching or bounded concurrency",
              risk: "must bound concurrency or use single IN query to protect DB pool",
              fix: "batch loadItems with single IN query",
            },
            {
              title: "Per-call RegExp construction in loadItems",
              severity: "medium",
              confidence: "high",
              catalogue_id: "13.3",
              category: "repeated-init",
              file: "src/db/items.ts",
              line: 2,
              function: "loadItems",
              path: "src/db/items.ts:2",
              evidence: "constructs RegExp on every call",
              expected_gain: "20% lower CPU in inner loop; confirm with CPU profile",
              risk: "low; startsWith avoids regex entirely",
              fix: "use x.name.startsWith('item-' + id)",
            },
          ],
          leads: [{ file: "src/db/items.ts", line: 3, question: "Check if SELECT * on items is indexed on id" }],
          open: [{ file: "src/api/orders.ts", line: 2, claim: "Unbounded ids array", decides: "whether route caps ids length", look: "src/api/orders.ts" }],
          notes: "Checked orders unit.",
        } : { findings: [], leads: [], open: [], notes: "Clean." };
        fs.writeFileSync(path.join(resultsDir, `${u.id}.json`), JSON.stringify(reply));
      }

      // 4. Merge + second check
      const reportDir = path.join(out, "report");
      const checkDir = path.join(out, "check-packets");
      const m1 = merger.merge(merger.parseArgs([
        "--plan", path.join(planDir, "plan.json"), "--results", resultsDir,
        "--out", reportDir, "--repo", repo, "--sarif", path.join(reportDir, "audit.sarif"),
        "--check-packets", checkDir, "--check-severity", "low",
      ]));
      assert.equal(m1.exit, 0);
      assert.equal(m1.data.findings.length, 3);
      assert.equal(m1.checkPacketsWritten, 1);

      // Apply verdicts: 1 confirmed, 1 multiplier, 1 confirmed
      const verdictsDir = path.join(out, "check-results");
      fs.mkdirSync(verdictsDir, { recursive: true });
      const verdicts = m1.data.findings.map((f) => ({
        id: f.id,
        hotness: "hot request path",
        scale_bound: "up to 10,000 items",
        existing_mitigation: "none",
        dominant_cost: f.catalogue_id === "13.3" ? "minor" : "major",
        fix_risk: "low",
        verdict: f.catalogue_id === "13.3" ? "multiplier" : "confirmed",
        severity: f.severity,
        impact_tier: f.impact_tier,
        ...(f.catalogue_id === "13.3" ? { would_need: "called inside getOrders loop", would_give: "10k regex compiles per request" } : {}),
        reason: "Verified directly in source",
        evidence: `${f.file}:${f.line}`,
      }));
      fs.writeFileSync(path.join(verdictsDir, "check-001.json"), JSON.stringify({ verdicts }));

      const m2 = merger.merge(merger.parseArgs([
        "--plan", path.join(planDir, "plan.json"), "--results", resultsDir,
        "--out", reportDir, "--repo", repo, "--verdicts", verdictsDir, "--check-severity", "low",
      ]));
      assert.equal(m2.exit, 0);
      assert.equal(m2.data.summary.second_check.confirmed, 2);
      assert.equal(m2.data.summary.second_check.multiplier, 1);

      // Incremental audit (--baseline --stale-only) writes 0 packets when files unchanged
      const incDir = path.join(out, "plan-inc");
      const incPlan = planner.build(planner.parseArgs([
        "--repo", repo, "--out", incDir, "--baseline", path.join(reportDir, "baseline.json"), "--stale-only",
      ]));
      assert.equal(incPlan.summary.packets_written, 0);

      // Second-pass ranking
      const sp = adviseMod.advise(adviseMod.parseArgs([
        "--repo", repo, "--second-pass", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
      ]));
      assert.equal(sp.mode, "second-pass");
      assert.ok(sp.ranked.length >= 1);

      // 5. Cross-unit Round 1 + Hot-path + Entry + History + Variants + Chains
      const xPkts = path.join(out, "cross-unit");
      const x1 = crossUnit.writePackets(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
        "--out", xPkts, "--repo", repo,
      ]));
      assert.equal(x1.kind, "round1");
      assert.equal(x1.packets, 1);

      const xReplies = path.join(out, "cross-unit-replies");
      fs.mkdirSync(xReplies, { recursive: true });
      fs.writeFileSync(path.join(xReplies, "x001.json"), JSON.stringify({
        resolutions: [
          { id: "L-001", verdict: "unresolved", reason: "Schema lives outside repo", evidence: "src/db/items.ts:3", decides: "Check index on items(id) with EXPLAIN" },
          { id: "O-001", verdict: "no-defect", reason: "Capped upstream", evidence: "src/api/orders.ts:2" },
        ],
        groups: [],
        findings: [],
      }));
      const xMerged = crossUnit.mergeReplies(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--packets", xPkts,
        "--replies", xReplies, "--out", path.join(reportDir, "cross-unit"), "--repo", repo,
      ]));
      assert.equal(xMerged.exit, 0);
      assert.equal(xMerged.data.summary.unresolved, 1);

      // History lens
      const hRes = crossUnit.writePackets(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
        "--out", path.join(out, "history"), "--repo", repo, "--history",
      ]));
      assert.equal(hRes.packets, 1);

      // Variants
      const vRes = crossUnit.writePackets(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
        "--out", path.join(out, "variants"), "--repo", repo, "--variants",
      ]));
      assert.equal(vRes.packets, 2);

      // Hot-path inventory & flows
      const hpInv = crossUnit.writePackets(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
        "--out", path.join(out, "hotpath-map"), "--repo", repo, "--hotpath-inventory",
      ]));
      assert.equal(hpInv.packets, 1);
      const hpInvReply = path.join(out, "h000-reply.json");
      fs.writeFileSync(hpInvReply, JSON.stringify({ flows: [{ name: "get-orders", kind: "request", entry: "src/api/orders.ts:2", files: ["src/api/orders.ts", "src/db/items.ts"], resources: ["db:items"], summary: "Hot order listing" }] }));
      const hpFlows = crossUnit.writePackets(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
        "--out", path.join(out, "hotpath"), "--repo", repo, "--hotpath-flows", hpInvReply,
      ]));
      assert.equal(hpFlows.packets, 1);

      // Entry-point inventory & peer outlier grouping
      const epInv = crossUnit.writePackets(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
        "--out", path.join(out, "entry-map"), "--repo", repo, "--entry-inventory",
      ]));
      assert.equal(epInv.packets, 1);
      const epReplies = path.join(out, "entry-map-replies");
      fs.mkdirSync(epReplies, { recursive: true });
      fs.writeFileSync(path.join(epReplies, "e001.json"), JSON.stringify({
        entries: [
          { id: "GET /orders", kind: "http-list", file: "src/api/orders.ts", line: 2, function: "getOrders", safeguards: [], cost_flags: ["unbounded-query"] },
          { id: "GET /users", kind: "http-list", file: "src/api/orders.ts", line: 2, function: "listUsers", safeguards: ["bounded-limit"], cost_flags: [] },
        ],
      }));
      const epGroups = crossUnit.writePackets(crossUnit.parseArgs([
        "--report", path.join(reportDir, "findings.json"), "--plan", path.join(planDir, "plan.json"),
        "--out", path.join(out, "entry"), "--repo", repo, "--entry-groups", epReplies,
      ]));
      assert.equal(epGroups.packets, 1);

      // 6. Final report (single run + --also repeated run)
      const fin = finalReport.build(finalReport.parseArgs(["--out", out, "--repo", repo]));
      assert.equal(fin.exit, 0);
      assert.equal(fin.data.findings.length, 2);
      assert.equal(fin.data.multipliers.length, 1);
      assert.equal(fin.data.facts.length, 1);
      assert.ok(fs.existsSync(path.join(out, "FINAL-REPORT.md")));
      assert.ok(fs.existsSync(path.join(out, "final.json")));

      // Repeated run merge (--also)
      fs.cpSync(path.join(out, "report"), path.join(out2, "report"), { recursive: true });
      const fin2 = finalReport.build(finalReport.parseArgs(["--out", out, "--also", out2, "--repo", repo]));
      assert.equal(fin2.data.multi, true);
      assert.equal(fin2.data.found_by.all_runs, 2);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
      fs.rmSync(out2, { recursive: true, force: true });
    }
  });
});
