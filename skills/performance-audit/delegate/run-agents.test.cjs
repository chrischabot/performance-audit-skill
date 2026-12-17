"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const SCRIPT = path.join(__dirname, "run-agents.cjs");

describe("delegate/run-agents.cjs", () => {
  it("requires --yes approval (exit 4) and saves valid performance-audit replies via --harness command", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-del-"));
    try {
      const repo = path.join(dir, "repo");
      const packets = path.join(dir, "packets");
      const replies = path.join(dir, "replies");
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(packets, { recursive: true });
      fs.writeFileSync(path.join(packets, "u001.md"), "Prompt\n=== REVIEW DATA ===\nfile\n");
      fs.writeFileSync(path.join(packets, "h000.md"), "Prompt\n=== HOTPATH DATA ===\nflows\n");

      const fakeCli = path.join(dir, "fake-agent.sh");
      fs.writeFileSync(fakeCli, "#!/usr/bin/env bash\nif grep -q 'h000.md' \"$1\"; then\n  echo '{\"flows\":[]}'\nelse\n  echo '{\"findings\":[],\"leads\":[],\"open\":[],\"notes\":\"ok\"}'\nfi\n");
      fs.chmodSync(fakeCli, 0o755);

      // Without --yes -> exit 4
      let code = 0;
      try {
        execFileSync(process.execPath, [
          SCRIPT, "--harness", "command", "--command", `${fakeCli} {prompt_file}`,
          "--packets", packets, "--replies", replies, "--repo", repo, "--marker", "=== REVIEW DATA ===",
        ], { encoding: "utf8" });
      } catch (e) { code = e.status; }
      assert.equal(code, 4);

      // With --yes -> exit 0 and both replies saved
      execFileSync(process.execPath, [
        SCRIPT, "--harness", "command", "--command", `${fakeCli} {prompt_file}`,
        "--packets", packets, "--replies", replies, "--repo", repo, "--marker", "=== REVIEW DATA ===",
        "--yes", "--parallel", "2",
      ], { encoding: "utf8" });
      assert.match(fs.readFileSync(path.join(replies, "u001.txt"), "utf8"), /"findings"/);
      assert.match(fs.readFileSync(path.join(replies, "h000.txt"), "utf8"), /"flows"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
