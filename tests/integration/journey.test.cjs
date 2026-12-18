"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { journey } = require("../../scripts/verify-app.cjs");

const GOLDENS = path.join(__dirname, "../goldens");
/** The reports a user reads. Run with UPDATE_GOLDENS=1 after an intended change, and read the diff. */
const REPORTS = {
  "advice.txt": "advice.txt",
  "unit-report.md": "audit/report/report.md",
  "final-report.md": "audit/FINAL-REPORT.md",
  "diff-comment.md": "diff/comment.md",
  "status.txt": "status.txt",
  "apply-instructions.md": "apply/INSTRUCTIONS.md",
  "apply-packet-a001.md": "apply/packets/a001.md",
  "apply-report.md": "apply/APPLY-REPORT.md",
};

describe("the whole skill on one repository", () => {
  const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "journey-")));
  after(() => fs.rmSync(out, { recursive: true, force: true }));

  it("audits, blocks a bad change, keeps a measured fix and reverts a failed one", () => {
    const steps = journey(out);
    const planId = JSON.parse(fs.readFileSync(path.join(out, "apply/apply-plan.json"), "utf8")).plan_id;
    const stable = (text) =>
      text
        .replaceAll(out, "<out>")
        .replaceAll(planId, "<plan-id>")
        .replace(/\b[0-9a-f]{40}\b/g, "<commit>")
        .replaceAll(process.execPath, "<node>")
        .replace(/[\d.]+ ms \|/g, "<time> ms |")
        .replace(/dedupe [\d.]+ -> [\d.]+ ms \(-9\d\.\d%, p=[\d.]+\)/, "dedupe <before> -> <after> ms (<change>)")
        .replace(/-9\d\.\d%/g, "<change>");
    for (const [golden, artifact] of Object.entries(REPORTS)) {
      const actual = stable(fs.readFileSync(path.join(out, artifact), "utf8"));
      const file = path.join(GOLDENS, golden);
      if (process.env.UPDATE_GOLDENS) {
        fs.mkdirSync(GOLDENS, { recursive: true });
        fs.writeFileSync(file, actual);
      }
      assert.equal(actual, fs.readFileSync(file, "utf8"), golden);
    }
    assert.equal(steps.length, 15);
  });
});
