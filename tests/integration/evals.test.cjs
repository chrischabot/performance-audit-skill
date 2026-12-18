"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const RUN = path.join(__dirname, "../../evals/run.cjs");

describe("evals", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "evals-"));
  after(() => fs.rmSync(out, { recursive: true, force: true }));
  const run = (command) =>
    spawnSync(
      process.execPath,
      [RUN, command, "--out", out, "--case", "clean-service", ...(command === "grade" ? ["--model", "test"] : [])],
      {
        encoding: "utf8",
      },
    );

  it("counts a finding against the clean service, so that the case can fail", () => {
    assert.equal(run("prepare").status, 0);
    const reply = path.join(out, "clean-service/replies/u001.txt");
    fs.writeFileSync(reply, JSON.stringify({ findings: [] }));
    assert.match(run("grade").stdout, /0 decoy\(s\) flagged/);
    const wrong = {
      ...{ title: "Lock contention", severity: "medium", confidence: "medium", catalogue_id: "6.1", category: "lock" },
      ...{ file: "src/lib.rs", line: 30, evidence: "e", expected_gain: "g", risk: "r" },
    };
    fs.writeFileSync(reply, JSON.stringify({ findings: [wrong] }));
    assert.match(run("grade").stdout, /1 decoy\(s\) flagged/);
  });
});
