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
    const elsewhere = { ...finding("other/z.js"), id: "elsewhere", ...check("confirmed") };
    const cases = {
      unclear: { confidence: "high", ...check("unclear") },
      conditional: { confidence: "high", ...check("confirmed"), holds_if: "the table is large" },
      inferred: { confidence: "medium" },
      settled: { confidence: "medium", ...check("confirmed") },
      read: { confidence: "high" },
      dismissed: { confidence: "low", ...check("refuted") },
    };
    const findings = Object.entries(cases).map(([id, more]) => ({ ...finding("a.js"), id, ...more }));
    fs.writeFileSync(
      report,
      JSON.stringify({ summary: { units: {} }, findings: [...findings, elsewhere], leads: [], open: [], notes: [] }),
    );
    const out = path.join(dir, "round1");
    crossUnit.writePackets(crossUnit.parseArgs(["--report", report, "--out", out]));
    const packet = fs.readFileSync(path.join(out, "x001.md"), "utf8");
    const items = JSON.parse(/## Items of this packet[^\n]*\n```json\n([\s\S]*?)\n```/.exec(packet)[1]);
    assert.deepEqual(
      items.map((i) => i.id),
      ["unclear", "conditional", "inferred"],
    );
    assert.doesNotMatch(packet, /`elsewhere`/, "findings of other files stay out of the packet");
    assert.match(packet, /1 finding\(s\) in other files are listed in `index\.txt`/);
    assert.match(fs.readFileSync(path.join(out, "index.txt"), "utf8"), /`other\/z\.js`\n- `elsewhere`/);
    assert.deepEqual(items[0].second_check, { verdict: "unclear", reason: "is unclear" });
    assert.match(packet, /`settled` line 1, high, confirmed,/, "the index names each verdict");
  });

  it("reviews only the hot paths when asked, says so, and stops only for links that leave the repository", () => {
    const file = path.join(dir, "profile.md");
    fs.writeFileSync(
      file,
      "# Profile\n## Hot paths\n### HP1 Loader\n- paths: `a.js`\n### HP2 Other\n- paths: `zz/**`\n",
    );
    fs.writeFileSync(path.join(repo, "cold.js"), "export const cold = 1;\n");
    const out = path.join(dir, "hot");
    const args = ["--repo", repo, "--out", out, "--profile", file, "--hot-only"];
    // The repository has a link to a file inside it: no decision is needed.
    const plan = planner.build(planner.parseArgs(args));
    assert.deepEqual(
      plan.units.flatMap((u) => u.files),
      ["a.js"],
    );
    assert.equal(plan.checkout.cold, 1);
    const packet = fs.readFileSync(path.join(out, "packets/u001.md"), "utf8");
    assert.match(packet, /### HP1 Loader/);
    assert.match(packet, /left out here: HP2 Other/);
    fs.writeFileSync(file, "# Profile without paths\n");
    assert.throws(() => planner.build(planner.parseArgs(args)), /names no `paths:`/);

    fs.symlinkSync(os.tmpdir(), path.join(repo, "outside"));
    execFileSync("git", ["-C", repo, "add", "outside"]);
    assert.throws(() => planner.build(planner.parseArgs(args.slice(0, 4))), /1 tracked symbolic links that leave it/);
    execFileSync("git", ["-C", repo, "rm", "-qf", "outside"]);
    fs.rmSync(path.join(repo, "cold.js"));
  });

  it("gives the second check a profile that is outside the repository", () => {
    const file = path.join(dir, "outside-profile.md");
    fs.writeFileSync(file, "# Profile\n## Not wanted\n- N1 no caches\n");
    const { out } = audit("fifth", { findings: [finding("a.js")] }, ["--profile", file]);
    const merged = ["--plan", path.join(out, "plan/plan.json"), "--results", path.join(out, "unit")];
    const checks = path.join(out, "checks");
    merger.merge(merger.parseArgs([...merged, "--out", path.join(out, "report"), "--check-packets", checks]));
    assert.match(fs.readFileSync(path.join(checks, "check-001.md"), "utf8"), /N1 no caches/);
  });

  it("gives the first findings a full entry and every other one a line", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      ...finding("a.js"),
      title: `Problem number${i} word${i}`,
      function: `f${i}`,
    }));
    const lines = Array.from({ length: 60 * 20 }, (_, i) => `// ${i}`).join("\n");
    fs.writeFileSync(path.join(repo, "a.js"), lines);
    const res = audit("many", { findings: many.map((f, i) => ({ ...f, line: i * 20 + 1 })) });
    fs.writeFileSync(path.join(repo, "a.js"), "export const a = 1;\n");
    for (const text of [res.unit, res.final]) {
      assert.equal(text.match(/^- \*\*Evidence:/gm).length, 50);
      assert.equal(new Set(text.match(/number\d+/g)).size, 60, "no finding is left out");
    }
    assert.match(res.final, /\| `\.` \| 60 \| 60 \|/);
  });
});
