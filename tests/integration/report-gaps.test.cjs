"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crossUnit = require("../../skills/performance-audit/unit-review/cross-unit.cjs");
const finalReport = require("../../skills/performance-audit/unit-review/final-report.cjs");
const merger = require("../../skills/performance-audit/unit-review/merge-units.cjs");
const planner = require("../../skills/performance-audit/unit-review/plan-units.cjs");

const finding = (file) => ({
  ...{ title: `Slow ${file}`, severity: "high", confidence: "high", catalogue_id: "2.2", category: "loop" },
  ...{ file, line: 1, evidence: "e", expected_gain: "g", risk: "r" },
});

describe("reports say what the audit did not cover", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gaps-")));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
  fs.symlinkSync("a.js", path.join(repo, "b.js"));
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "x"],
  ])
    execFileSync("git", ["-C", repo, ...args]);

  const audit = (name, replies, planArgs = []) => {
    const out = path.join(dir, name);
    const plan = planner.build(
      planner.parseArgs(["--repo", repo, "--out", path.join(out, "plan"), "--skip-symlinks", ...planArgs]),
    );
    fs.mkdirSync(path.join(out, "unit"), { recursive: true });
    for (const u of plan.units)
      if (u.packet) fs.writeFileSync(path.join(out, "unit", `${u.id}.txt`), JSON.stringify(replies));
    const args = [
      "--plan",
      path.join(out, "plan/plan.json"),
      "--results",
      path.join(out, "unit"),
      "--out",
      path.join(out, "report"),
    ];
    merger.merge(merger.parseArgs(args));
    const { exit } = finalReport.build(finalReport.parseArgs(["--out", out]));
    const read = (rel) => fs.readFileSync(path.join(out, rel), "utf8");
    return {
      out,
      exit,
      unit: read("report/report.md"),
      final: read("FINAL-REPORT.md"),
      json: JSON.parse(read("final.json")),
    };
  };

  it("names links that were not followed, and does not repeat the findings for each run", () => {
    const res = audit("first", { findings: [finding("a.js")] });
    for (const text of [res.unit, res.final]) assert.match(text, /1 symbolic link\(s\) not followed, so not reviewed/);
    assert.deepEqual(
      Object.keys(res.json.runs[0]).filter((k) => k === "findings" || k === "files"),
      [],
    );
  });

  it("counts findings of a damaged baseline that it cannot carry", () => {
    const { out } = audit("second", { findings: [finding("a.js")] });
    const file = path.join(out, "baseline.json");
    const baseline = JSON.parse(fs.readFileSync(file, "utf8"));
    baseline.findings.push({ ...baseline.findings[0], risk: "" }, null);
    fs.writeFileSync(file, JSON.stringify(baseline));
    const next = audit("third", { findings: [] }, ["--baseline", file, "--stale-only"]);
    assert.equal(next.exit, finalReport.EXIT_GAPS);
    assert.match(next.final, /2 .*baseline/);
    assert.equal(next.json.findings.length, 1);
  });

  it("still marks a location that the merge could not find when the final report has no --repo", () => {
    const { out } = audit("fourth", { findings: [{ ...finding("a.js"), line: 999 }] });
    const merged = ["--plan", path.join(out, "plan/plan.json"), "--results", path.join(out, "unit")];
    merger.merge(merger.parseArgs([...merged, "--out", path.join(out, "report"), "--repo", repo]));
    const { data } = finalReport.build(finalReport.parseArgs(["--out", out]));
    assert.equal(data.findings[0].location_check.status, "bad");
    assert.match(fs.readFileSync(path.join(out, "FINAL-REPORT.md"), "utf8"), /LOCATION UNVERIFIED/);
  });

  it("asks the cross-unit pass about each finding that a fact elsewhere can still change, and no other", () => {
    const check = (verdict) => ({ check: { verdict, reason: `is ${verdict}`, evidence: "a.js:1" } });
    const report = path.join(dir, "round1.json");
    const cases = {
      unclear: { confidence: "high", ...check("unclear") },
      conditional: { confidence: "high", ...check("confirmed"), holds_if: "the table is large" },
      inferred: { confidence: "medium" },
      settled: { confidence: "medium", ...check("confirmed") },
      read: { confidence: "high" },
      dismissed: { confidence: "low", ...check("refuted") },
    };
    const findings = Object.entries(cases).map(([id, more]) => ({ ...finding("a.js"), id, ...more }));
    fs.writeFileSync(report, JSON.stringify({ summary: { units: {} }, findings, leads: [], open: [], notes: [] }));
    const out = path.join(dir, "round1");
    crossUnit.writePackets(crossUnit.parseArgs(["--report", report, "--out", out]));
    const packet = fs.readFileSync(path.join(out, "x001.md"), "utf8");
    const items = JSON.parse(/## Items of this packet[^\n]*\n```json\n([\s\S]*?)\n```/.exec(packet)[1]);
    assert.deepEqual(
      items.map((i) => i.id),
      ["unclear", "conditional", "inferred"],
    );
    assert.deepEqual(items[0].second_check, { verdict: "unclear", reason: "is unclear" });
    assert.match(packet, /`settled` \(high, confirmed,/, "the index names each verdict");
  });
});
