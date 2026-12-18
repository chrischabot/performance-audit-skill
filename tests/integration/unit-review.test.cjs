"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe } = require("node:test");
const { execFileSync } = require("node:child_process");
const { it } = require("node:test");
const crossUnit = require("../../skills/performance-audit/unit-review/cross-unit.cjs");
const finalReport = require("../../skills/performance-audit/unit-review/final-report.cjs");
const merger = require("../../skills/performance-audit/unit-review/merge-units.cjs");
const planner = require("../../skills/performance-audit/unit-review/plan-units.cjs");
const repoEvidence = require("../../skills/performance-audit/unit-review/repo-evidence.cjs");

function git(repo, args) {
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
}

function runCli(scriptAbs, args) {
  try {
    const stdout = execFileSync(process.execPath, [scriptAbs, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    return { status: e.status, stdout: e.stdout || "", stderr: e.stderr || "" };
  }
}

describe("full unit-review, advise, cross-unit, and final-report pipeline", () => {
  it("runs advise -> plan -> merge -> second-check -> cross-unit/hotpath/entry/history/variants -> final-report + combined baseline", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-unit-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-unit-out-"));
    const out2 = fs.mkdtempSync(path.join(os.tmpdir(), "perf-unit-out2-"));
    try {
      git(repo, ["init", "-b", "main"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Test"]);

      fs.mkdirSync(path.join(repo, "src/api"), { recursive: true });
      fs.mkdirSync(path.join(repo, "src/db"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({
          name: "demo",
          scripts: { test: "node --test", bench: "node bench.js" },
          devDependencies: { vitest: "^2.0.0" },
        }),
      );
      fs.writeFileSync(
        path.join(repo, "PERFORMANCE-PROFILE.md"),
        [
          "# Performance profile: demo",
          "## Budgets and SLOs",
          "- B1 API p99 latency must stay under 100 ms for 10,000 rows.",
          "## Hot paths",
          "### HP1 Orders",
          "- paths: `src/api/**`, `src/db/**`",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(repo, "src/api/orders.ts"),
        [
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
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(repo, "src/db/items.ts"),
        [
          "export async function loadItems(id: string) {",
          "  const re = new RegExp('^item-' + id);",
          "  return db.query('SELECT * FROM items WHERE id = $1', [id]).filter((x) => re.test(x.name));",
          "}",
          "",
        ].join("\n"),
      );
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "initial commit"]);

      // Second commit with a perf-fix message for --history lens
      fs.appendFileSync(path.join(repo, "src/db/items.ts"), "// cached index helper\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "perf: optimized allocating query loop in user summary"]);

      // 1. Advise (via CLI subprocess too!)
      const advCli = runCli(path.join(__dirname, "../../skills/performance-audit/unit-review/../advise.cjs"), [
        "--repo",
        repo,
        "--request",
        "apply",
        "--json",
      ]);
      assert.equal(advCli.status, 0, advCli.stderr);
      const advice = JSON.parse(advCli.stdout);
      assert.ok(advice.units >= 1);
      assert.equal(advice.profile, "PERFORMANCE-PROFILE.md");
      assert.equal(advice.history_seeds, 1);
      assert.ok(advice.stated_invariants >= 1);
      assert.ok(advice.steps.some((s) => /Compounding chain pass/.test(s.name)));
      assert.ok(advice.steps.some((s) => /Apply mode/.test(s.name)));

      // 2. Plan via CLI
      const planDir = path.join(out, "plan");
      const planCli = runCli(path.join(__dirname, "../../skills/performance-audit/unit-review/plan-units.cjs"), [
        "--repo",
        repo,
        "--out",
        planDir,
      ]);
      assert.equal(planCli.status, 0, planCli.stderr);
      const plan = JSON.parse(fs.readFileSync(path.join(planDir, "plan.json"), "utf8"));
      assert.ok(plan.units.length >= 1);
      const u0Text = fs.readFileSync(path.join(planDir, plan.units[0].packet), "utf8");
      assert.match(u0Text, /=== END OF REVIEW DATA ===/);

      // 3. Unit results
      const resultsDir = path.join(out, "results");
      fs.mkdirSync(resultsDir, { recursive: true });
      for (const u of plan.units) {
        const hasOrders = u.files.includes("src/api/orders.ts");
        const reply = hasOrders
          ? {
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
              open: [
                {
                  file: "src/api/orders.ts",
                  line: 2,
                  claim: "Unbounded ids array",
                  decides: "whether route caps ids length",
                  look: "src/api/orders.ts",
                },
              ],
              notes: "Checked orders unit.",
            }
          : { findings: [], leads: [], open: [], notes: "Clean." };
        fs.writeFileSync(path.join(resultsDir, `${u.id}.json`), JSON.stringify(reply));
      }

      // 4. Merge + default --check-severity low via CLI
      const reportDir = path.join(out, "report");
      const checkDir = path.join(out, "check-packets");
      const m1Cli = runCli(path.join(__dirname, "../../skills/performance-audit/unit-review/merge-units.cjs"), [
        "--plan",
        path.join(planDir, "plan.json"),
        "--results",
        resultsDir,
        "--out",
        reportDir,
        "--repo",
        repo,
        "--sarif",
        path.join(reportDir, "audit.sarif"),
        "--check-packets",
        checkDir,
      ]);
      assert.equal(m1Cli.status, 0, m1Cli.stderr);
      const m1Data = JSON.parse(fs.readFileSync(path.join(reportDir, "findings.json"), "utf8"));
      assert.equal(m1Data.findings.length, 3);
      const chkText = fs.readFileSync(path.join(checkDir, "check-001.md"), "utf8");
      assert.match(chkText, /=== END OF FINDINGS TO CHECK ===/);

      const verdictsDir = path.join(out, "check-results");
      fs.mkdirSync(verdictsDir, { recursive: true });
      const verdicts = m1Data.findings.map((f) => ({
        id: f.id,
        hotness: "hot request path",
        scale_bound: "up to 10,000 items",
        existing_mitigation: "none",
        dominant_cost: f.catalogue_id === "13.3" ? "minor" : "major",
        fix_risk: "low",
        verdict: f.catalogue_id === "13.3" ? "multiplier" : "confirmed",
        severity: f.severity,
        impact_tier: f.impact_tier,
        ...(f.catalogue_id === "13.3"
          ? { would_need: "called inside getOrders loop", would_give: "10k regex compiles per request" }
          : {}),
        reason: "Verified directly in source",
        evidence: `${f.file}:${f.line}`,
      }));
      fs.writeFileSync(path.join(verdictsDir, "check-001.json"), JSON.stringify({ verdicts }));

      const m2 = merger.merge(
        merger.parseArgs([
          "--plan",
          path.join(planDir, "plan.json"),
          "--results",
          resultsDir,
          "--out",
          reportDir,
          "--repo",
          repo,
          "--verdicts",
          verdictsDir,
        ]),
      );
      assert.equal(m2.exit, 0);
      assert.equal(m2.data.summary.second_check.confirmed, 2);
      assert.equal(m2.data.summary.second_check.multiplier, 1);

      // 5. Cross-unit Round 1 + Variants (merged) -> clean exit 0 on final-report!
      const xPkts = path.join(out, "cross-unit");
      const x1 = crossUnit.writePackets(
        crossUnit.parseArgs([
          "--report",
          path.join(reportDir, "findings.json"),
          "--plan",
          path.join(planDir, "plan.json"),
          "--out",
          xPkts,
          "--repo",
          repo,
        ]),
      );
      assert.equal(x1.kind, "round1");
      assert.equal(x1.packets, 1);

      const xReplies = path.join(out, "cross-unit-replies");
      fs.mkdirSync(xReplies, { recursive: true });
      fs.writeFileSync(
        path.join(xReplies, "x001.json"),
        JSON.stringify({
          resolutions: [
            {
              id: "L-001",
              verdict: "unresolved",
              reason: "Schema lives outside repo",
              evidence: "src/db/items.ts:3",
              decides: "Check index on items(id) with EXPLAIN",
            },
            { id: "O-001", verdict: "no-defect", reason: "Capped upstream", evidence: "src/api/orders.ts:2" },
          ],
          groups: [
            {
              ids: [m1Data.findings[0].id, m1Data.findings[1].id],
              root_cause: "Unbounded getOrders request path",
              severity: "high",
            },
          ],
          findings: [],
        }),
      );
      const xMerged = crossUnit.mergeReplies(
        crossUnit.parseArgs([
          "--report",
          path.join(reportDir, "findings.json"),
          "--packets",
          xPkts,
          "--replies",
          xReplies,
          "--out",
          path.join(reportDir, "cross-unit"),
          "--repo",
          repo,
        ]),
      );
      assert.equal(xMerged.exit, 0);
      assert.equal(xMerged.data.summary.unresolved, 1);

      // Variants pass (including a new cross-unit X- finding that MUST appear in combined $OUT/baseline.json!)
      const vPkts = path.join(out, "variants");
      const vRes = crossUnit.writePackets(
        crossUnit.parseArgs([
          "--report",
          path.join(reportDir, "findings.json"),
          "--plan",
          path.join(planDir, "plan.json"),
          "--out",
          vPkts,
          "--repo",
          repo,
          "--variants",
        ]),
      );
      assert.equal(vRes.packets, 2);
      const vReplies = path.join(out, "variants-replies");
      fs.mkdirSync(vReplies, { recursive: true });
      fs.writeFileSync(
        path.join(vReplies, "v001.json"),
        JSON.stringify({
          findings: [
            {
              title: "SELECT * over-fetching in loadItems",
              severity: "medium",
              confidence: "high",
              catalogue_id: "10.4",
              category: "over-fetching",
              file: "src/db/items.ts",
              line: 3,
              function: "loadItems",
              path: "src/db/items.ts:3",
              evidence: "fetches all columns when only name is filtered",
              expected_gain: "2x less DB wire traffic; verify with EXPLAIN",
              risk: "low; verify callers only read name",
              fix: "select explicit columns",
              profile_conflict: "Overrides Not wanted note",
              sources: [m1Data.findings[0].id],
            },
          ],
        }),
      );
      fs.writeFileSync(path.join(vReplies, "v002.json"), JSON.stringify({ findings: [] }));
      const vCheck = path.join(out, "variants-check");
      crossUnit.mergeReplies(
        crossUnit.parseArgs([
          "--report",
          path.join(reportDir, "findings.json"),
          "--packets",
          vPkts,
          "--replies",
          vReplies,
          "--out",
          path.join(reportDir, "variants"),
          "--repo",
          repo,
          "--check-packets",
          vCheck,
        ]),
      );
      const vMergedData = JSON.parse(fs.readFileSync(path.join(reportDir, "variants", "cross-unit.json"), "utf8"));
      const vId = vMergedData.findings[0].id;
      assert.match(vId, /^X-[0-9a-f]{10}$/);
      const vVerdicts = path.join(out, "variants-verdicts");
      fs.mkdirSync(vVerdicts, { recursive: true });
      fs.writeFileSync(
        path.join(vVerdicts, "check-001.json"),
        JSON.stringify({
          verdicts: [
            {
              id: vId,
              verdict: "confirmed",
              severity: "medium",
              reason: "Verified SELECT *",
              evidence: "src/db/items.ts:3",
            },
          ],
        }),
      );
      crossUnit.mergeReplies(
        crossUnit.parseArgs([
          "--report",
          path.join(reportDir, "findings.json"),
          "--packets",
          vPkts,
          "--replies",
          vReplies,
          "--out",
          path.join(reportDir, "variants"),
          "--repo",
          repo,
          "--verdicts",
          vVerdicts,
        ]),
      );

      // 6. Final report via CLI
      const finCli = runCli(path.join(__dirname, "../../skills/performance-audit/unit-review/final-report.cjs"), [
        "--out",
        out,
        "--repo",
        repo,
      ]);
      assert.equal(finCli.status, 0, finCli.stderr);
      const finalData = JSON.parse(fs.readFileSync(path.join(out, "final.json"), "utf8"));
      assert.equal(finalData.findings.length, 3); // 2 unit + 1 variant X-
      assert.equal(finalData.multipliers.length, 1);
      assert.equal(finalData.facts.length, 1);
      assert.equal(finalData.groups.length, 1);
      assert.ok(finalData.findings.some((f) => f.id === vId && f.profile_conflict && Array.isArray(f.sources)));

      // Combined $OUT/baseline.json has file blobs + BOTH P- and X- findings!
      const combinedBase = JSON.parse(fs.readFileSync(path.join(out, "baseline.json"), "utf8"));
      assert.ok(combinedBase.files["src/api/orders.ts"]);
      assert.ok(combinedBase.findings.some((f) => f.id.startsWith("P-")));
      assert.ok(combinedBase.findings.some((f) => f.id === vId));

      // No broken relative markdown links in FINAL-REPORT.md and no visible "Catalogue" label
      const finalMd = fs.readFileSync(path.join(out, "FINAL-REPORT.md"), "utf8");
      assert.doesNotMatch(finalMd, /\[MEASUREMENT-AND-METHOD\.md\]\(/);
      assert.doesNotMatch(finalMd, /\[APPLY-OPTIMIZATIONS\.md\]\(/);
      assert.doesNotMatch(finalMd, /Catalogue `/);

      // Repeated run merge (--also) preserves groups and counts
      fs.cpSync(path.join(out, "report"), path.join(out2, "report"), { recursive: true });
      const fin2 = finalReport.build(finalReport.parseArgs(["--out", out, "--also", out2, "--repo", repo]));
      assert.equal(fin2.data.multi, true);
      assert.equal(fin2.data.found_by.all_runs, 3);
      assert.equal(fin2.data.groups.length, 1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
      fs.rmSync(out2, { recursive: true, force: true });
    }
  });

  it("handles incremental audits: preserves !exclude, 0 vs 1 changed file, auto-loads baseline_path, clears stale check on refresh", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-inc-repo-"));
    const out1 = fs.mkdtempSync(path.join(os.tmpdir(), "perf-inc-out1-"));
    const out2 = fs.mkdtempSync(path.join(os.tmpdir(), "perf-inc-out2-"));
    try {
      fs.mkdirSync(path.join(repo, "src/keep"), { recursive: true });
      fs.mkdirSync(path.join(repo, "src/skipme"), { recursive: true });
      fs.mkdirSync(path.join(repo, "src/other"), { recursive: true });
      fs.writeFileSync(path.join(repo, "src/keep/a.js"), "export function a() { return 1; }\n");
      fs.writeFileSync(path.join(repo, "src/other/b.js"), "export function b() { return 2; }\n");
      fs.writeFileSync(path.join(repo, "src/skipme/c.js"), "export function c() { return 3; }\n");

      const plan1 = planner.build(
        planner.parseArgs([
          "--repo",
          repo,
          "--out",
          path.join(out1, "plan"),
          "--exclude",
          "src/skipme",
          "--max-files",
          "1",
        ]),
      );
      assert.ok(!plan1.units.some((u) => u.files.some((f) => f.includes("skipme"))));
      assert.ok(plan1.scope.includes("!src/skipme"));

      const res1 = path.join(out1, "results");
      fs.mkdirSync(res1, { recursive: true });
      for (const u of plan1.units) {
        const hasA = u.files.includes("src/keep/a.js");
        fs.writeFileSync(
          path.join(res1, `${u.id}.json`),
          JSON.stringify({
            findings: hasA
              ? [
                  {
                    title: "Quadratic scan in a",
                    severity: "high",
                    confidence: "high",
                    catalogue_id: "2.2",
                    category: "quadratic",
                    file: "src/keep/a.js",
                    line: 1,
                    evidence: "loop",
                    expected_gain: "10x",
                    risk: "low",
                  },
                ]
              : [],
          }),
        );
      }
      const m1 = merger.merge(
        merger.parseArgs([
          "--plan",
          path.join(out1, "plan/plan.json"),
          "--results",
          res1,
          "--out",
          path.join(out1, "report"),
          "--repo",
          repo,
        ]),
      );
      const fId = m1.data.findings[0].id;
      const vDir = path.join(out1, "verdicts");
      fs.mkdirSync(vDir, { recursive: true });
      fs.writeFileSync(
        path.join(vDir, "check-001.json"),
        JSON.stringify({
          verdicts: [{ id: fId, verdict: "confirmed", severity: "high", reason: "ok", evidence: "src/keep/a.js:1" }],
        }),
      );
      merger.merge(
        merger.parseArgs([
          "--plan",
          path.join(out1, "plan/plan.json"),
          "--results",
          res1,
          "--out",
          path.join(out1, "report"),
          "--repo",
          repo,
          "--verdicts",
          vDir,
        ]),
      );

      const basePath = path.join(out1, "report/baseline.json");

      // 0 changed files -> exit 10 AND !src/skipme preserved!
      const incZero = runCli(path.join(__dirname, "../../skills/performance-audit/unit-review/plan-units.cjs"), [
        "--repo",
        repo,
        "--out",
        path.join(out2, "plan0"),
        "--baseline",
        basePath,
        "--stale-only",
        "--max-files",
        "1",
      ]);
      assert.equal(incZero.status, planner.EXIT_NOTHING_TO_REVIEW);
      const p0 = JSON.parse(fs.readFileSync(path.join(out2, "plan0/plan.json"), "utf8"));
      assert.ok(p0.scope.includes("!src/skipme"), "!exclude must be preserved from baseline.scope");
      assert.equal(p0.baseline_path, path.resolve(basePath));

      // 1 changed file -> only 1 stale packet written, other unit carried, merge auto-loads baseline_path!
      fs.writeFileSync(path.join(repo, "src/other/b.js"), "export function b() { return 200; }\n");
      const plan2 = planner.build(
        planner.parseArgs([
          "--repo",
          repo,
          "--out",
          path.join(out2, "plan1"),
          "--baseline",
          basePath,
          "--stale-only",
          "--max-files",
          "1",
        ]),
      );
      assert.equal(plan2.summary.packets_written, 1);
      assert.ok(!plan2.units.some((u) => u.files.some((f) => f.includes("skipme"))));

      const staleUnit = plan2.units.find((u) => u.packet);
      const res2 = path.join(out2, "results1");
      fs.mkdirSync(res2, { recursive: true });
      fs.writeFileSync(path.join(res2, `${staleUnit.id}.json`), JSON.stringify({ findings: [] }));

      // Merge WITHOUT passing --baseline explicitly -> auto-loads from plan.baseline_path and carries a.js finding!
      const mergedAuto = merger.merge(
        merger.parseArgs([
          "--plan",
          path.join(out2, "plan1/plan.json"),
          "--results",
          res2,
          "--out",
          path.join(out2, "report1"),
          "--repo",
          repo,
        ]),
      );
      assert.equal(mergedAuto.exit, 0);
      assert.equal(mergedAuto.data.summary.units.carried, 1);
      assert.equal(mergedAuto.data.findings.length, 1);
      assert.equal(mergedAuto.data.findings[0].id, fId);

      // If plan has carried units and baseline_path is missing/deleted, merge-units MUST throw a clear error!
      const badPlanPath = path.join(out2, "bad-plan.json");
      fs.writeFileSync(badPlanPath, JSON.stringify({ ...plan2, baseline_path: path.join(out2, "gone.json") }));
      assert.throws(
        () =>
          merger.merge(
            merger.parseArgs(["--plan", badPlanPath, "--results", res2, "--out", path.join(out2, "report-bad")]),
          ),
        /pass --baseline/i,
      );

      // Fresh review replacing a carried twin MUST clear stale `check`!
      const refreshRes = path.join(out2, "results-refresh");
      fs.mkdirSync(refreshRes, { recursive: true });
      fs.writeFileSync(
        path.join(refreshRes, `${staleUnit.id}.json`),
        JSON.stringify({
          findings: [
            {
              title: "Quadratic scan in a",
              severity: "critical",
              confidence: "high",
              catalogue_id: "2.2",
              category: "quadratic",
              file: "src/keep/a.js",
              line: 1,
              evidence: "updated evidence",
              expected_gain: "50x",
              risk: "low",
            },
          ],
        }),
      );
      const refreshed = merger.merge(
        merger.parseArgs([
          "--plan",
          path.join(out2, "plan1/plan.json"),
          "--results",
          refreshRes,
          "--out",
          path.join(out2, "report-ref"),
          "--repo",
          repo,
        ]),
      );
      assert.equal(refreshed.data.findings[0].severity, "critical");
      assert.equal(refreshed.data.findings[0].check, undefined);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out1, { recursive: true, force: true });
      fs.rmSync(out2, { recursive: true, force: true });
    }
  });

  it("preserves chains sharing component file:line, separates C-1 resolutions across passes, validates args, enforces --max-bytes, and reports all gaps", () => {
    // 1. CLI arg validation & improved PERF_COMMIT_RE
    assert.throws(
      () => crossUnit.parseArgs(["--report", "r.json", "--out", "o", "--max-items", "0"]),
      /positive integer/,
    );
    assert.throws(
      () => crossUnit.parseArgs(["--report", "r.json", "--out", "o", "--variant-severity", "bogus"]),
      /--variant-severity/,
    );
    assert.throws(
      () => crossUnit.parseArgs(["--report", "r.json", "--out", "o", "--check-severity", "bogus"]),
      /--check-severity/,
    );
    assert.equal(repoEvidence.PERF_COMMIT_RE.test("fix: optimized hot loop allocating buffers"), true);
    assert.equal(repoEvidence.PERF_COMMIT_RE.test("db: add missing index on orders"), true);
    assert.equal(repoEvidence.PERF_COMMIT_RE.test("docs: update index.html title"), false);

    // 2. Chains survival + cross-pass C-1 separation + round2 superseding round1 + --max-bytes batching + gap detection
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-xedge-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-xedge-out-"));
    try {
      fs.writeFileSync(path.join(repo, "loop.js"), "for (const x of items) { work(x); }\n");
      const planDir = path.join(out, "plan");
      const reportDir = path.join(out, "report");
      fs.mkdirSync(planDir, { recursive: true });
      fs.mkdirSync(reportDir, { recursive: true });

      const m1 = {
        id: "P-aaaaaaaaaa",
        title: "Outer loop without limit",
        severity: "medium",
        confidence: "high",
        catalogue_id: "2.1",
        category: "loop",
        file: "loop.js",
        line: 1,
        evidence: "outer loop",
        expected_gain: "2x",
        risk: "low",
        check: { verdict: "multiplier", would_need: "inner work", would_give: "O(n^2)" },
      };
      const m2 = {
        id: "P-bbbbbbbbbb",
        title: "Inner regex compile",
        severity: "medium",
        confidence: "high",
        catalogue_id: "13.3",
        category: "regex",
        file: "loop.js",
        line: 1,
        evidence: "inner compile",
        expected_gain: "2x",
        risk: "low",
        check: { verdict: "multiplier", would_need: "outer loop", would_give: "100k compiles" },
      };
      const reportPath = path.join(reportDir, "findings.json");
      fs.writeFileSync(
        reportPath,
        JSON.stringify({
          commit: "abc123",
          scope: [],
          summary: { units: { total: 1, reviewed: 1, carried: 0, missing: 0 }, findings: 2, rejected_findings: 1 },
          findings: [m1, m2],
          leads: [
            { file: "loop.js", line: 1, question: "A".repeat(300), from: "u001" },
            { file: "loop.js", line: 1, question: "B".repeat(300), from: "u001" },
          ],
          open: [],
          notes: [],
        }),
      );
      const planPath = path.join(planDir, "plan.json");
      fs.writeFileSync(
        planPath,
        JSON.stringify({ units: [{ id: "u001", files: ["loop.js"], blobs: { "loop.js": "deadbeef" } }] }),
      );

      // --max-bytes splits the 2 leads into 2 separate packets!
      const r1Pkts = path.join(out, "r1");
      const r1Wrote = crossUnit.writePackets(
        crossUnit.parseArgs([
          "--report",
          reportPath,
          "--plan",
          planPath,
          "--out",
          r1Pkts,
          "--repo",
          repo,
          "--max-bytes",
          "350",
        ]),
      );
      assert.equal(r1Wrote.packets, 2);

      // Round 1 emits C-1 unresolved + L-001 unresolved; hotpath ALSO emits C-1 unresolved; Round 2 resolves L-001!
      const r1Rep = path.join(out, "r1-rep");
      fs.mkdirSync(r1Rep, { recursive: true });
      fs.writeFileSync(
        path.join(r1Rep, "x001.json"),
        JSON.stringify({
          resolutions: [
            {
              id: "C-1",
              verdict: "unresolved",
              claim: "r1 claim",
              reason: "r1",
              evidence: "loop.js:1",
              decides: "r1 fact",
            },
            {
              id: "L-001",
              verdict: "unresolved",
              claim: "l1 claim",
              reason: "l1",
              evidence: "loop.js:1",
              decides: "l1 fact",
            },
          ],
          findings: [{ title: "broken missing fields" }], // rejected finding -> counted in summary.rejected_findings!
        }),
      );
      fs.writeFileSync(path.join(r1Rep, "x002.json"), JSON.stringify({ resolutions: [], findings: [] }));
      const r1Merged = crossUnit.mergeReplies(
        crossUnit.parseArgs([
          "--report",
          reportPath,
          "--packets",
          r1Pkts,
          "--replies",
          r1Rep,
          "--out",
          path.join(reportDir, "r1"),
          "--repo",
          repo,
        ]),
      );
      assert.equal(r1Merged.data.summary.rejected_findings, 1);

      // Round 2 resolves L-001 as no-defect (must remove L-001 from final facts!)
      const r2Pkts = path.join(out, "r2");
      crossUnit.writePackets(
        crossUnit.parseArgs([
          "--report",
          reportPath,
          "--plan",
          planPath,
          "--out",
          r2Pkts,
          "--repo",
          repo,
          "--unresolved",
          path.join(reportDir, "r1/cross-unit.json"),
        ]),
      );
      const r2Rep = path.join(out, "r2-rep");
      fs.mkdirSync(r2Rep, { recursive: true });
      fs.writeFileSync(
        path.join(r2Rep, "x001.json"),
        JSON.stringify({
          resolutions: [
            { id: "L-001", verdict: "no-defect", reason: "bounded in sibling repo", evidence: "loop.js:1" },
          ],
          findings: [],
        }),
      );
      crossUnit.mergeReplies(
        crossUnit.parseArgs([
          "--report",
          reportPath,
          "--packets",
          r2Pkts,
          "--replies",
          r2Rep,
          "--out",
          path.join(reportDir, "r2"),
          "--repo",
          repo,
        ]),
      );

      // Hotpath pass ALSO emits id "C-1" unresolved -> must NOT overwrite Round 1's C-1!
      const hpPkts = path.join(out, "hp");
      fs.mkdirSync(hpPkts, { recursive: true });
      fs.writeFileSync(
        path.join(hpPkts, "items.json"),
        JSON.stringify({ kind: "hotpath", packets: ["f001.md"], flows: 25, flows_dropped: 3 }),
      );
      const hpRep = path.join(out, "hp-rep");
      fs.mkdirSync(hpRep, { recursive: true });
      fs.writeFileSync(
        path.join(hpRep, "f001.json"),
        JSON.stringify({
          resolutions: [
            {
              id: "C-1",
              verdict: "unresolved",
              claim: "hp claim",
              reason: "hp",
              evidence: "loop.js:1",
              decides: "hp fact",
            },
          ],
          findings: [],
        }),
      );
      crossUnit.mergeReplies(
        crossUnit.parseArgs([
          "--report",
          reportPath,
          "--packets",
          hpPkts,
          "--replies",
          hpRep,
          "--out",
          path.join(reportDir, "hp"),
          "--repo",
          repo,
        ]),
      );

      // Chains pass emits a compounding chain on loop.js:1 (SAME file:line as m1/m2!) -> MUST SURVIVE merge & final-report!
      const chPkts = path.join(out, "chains");
      const chWrote = crossUnit.writePackets(
        crossUnit.parseArgs(["--report", reportPath, "--plan", planPath, "--out", chPkts, "--repo", repo, "--chains"]),
      );
      assert.equal(chWrote.packets, 1);
      const chRep = path.join(out, "chains-rep");
      fs.mkdirSync(chRep, { recursive: true });
      fs.writeFileSync(
        path.join(chRep, "c001.json"),
        JSON.stringify({
          findings: [
            {
              title: "Compounding loop x regex compile chain",
              severity: "high",
              confidence: "high",
              catalogue_id: "2.1",
              category: "compounding-chain",
              file: "loop.js",
              line: 1,
              evidence: "m1 calls m2 per iteration",
              expected_gain: "50x faster",
              risk: "low",
              sources: ["P-aaaaaaaaaa", "P-bbbbbbbbbb"],
            },
          ],
        }),
      );
      const chMerged = crossUnit.mergeReplies(
        crossUnit.parseArgs([
          "--report",
          reportPath,
          "--packets",
          chPkts,
          "--replies",
          chRep,
          "--out",
          path.join(reportDir, "chains"),
          "--repo",
          repo,
        ]),
      );
      assert.equal(
        chMerged.data.findings.length,
        1,
        "Chain finding sharing file:line with multipliers must survive mergeReplies",
      );
      assert.equal(chMerged.data.findings[0].chain, true);

      // Final report: preserves chain finding, preserves BOTH C-1 facts (r1 + hotpath), removes resolved L-001, and flags rejected findings + dropped flows!
      const fin = finalReport.build(finalReport.parseArgs(["--out", out, "--repo", repo]));
      assert.equal(fin.exit, finalReport.EXIT_GAPS);
      assert.equal(fin.data.findings.length, 1);
      assert.equal(fin.data.findings[0].chain, true);
      assert.equal(
        fin.data.facts.length,
        2,
        "Both round1 C-1 and hotpath C-1 must survive while round2-resolved L-001 is removed",
      );
      assert.ok(fin.data.gaps.some((g) => /unit review: 1 raw finding/.test(g)));
      assert.ok(fin.data.gaps.some((g) => /round1: 1 raw finding/.test(g)));
      assert.ok(fin.data.gaps.some((g) => /3 flow\(s\) dropped/.test(g)));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
