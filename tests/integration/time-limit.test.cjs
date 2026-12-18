"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { byImportance } = require("../../skills/performance-audit/lib/file-importance.cjs");

const ROOT = path.join(__dirname, "../..");
const SKILL = path.join(ROOT, "skills/performance-audit");
const STUB = `"${process.execPath}" "${path.join(ROOT, "tests/fixtures/stub-reviewer.cjs")}" {prompt_file}`;

describe("an audit keeps to its time", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "time-limit-")));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.cpSync(path.join(ROOT, "evals/cases/shop-api/repo"), repo, { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args]);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "import");
  const run = (script, ...args) =>
    spawnSync(process.execPath, [path.join(SKILL, script), ...args], { encoding: "utf8" });
  const agent = ["--harness", "command", "--command", STUB, "--parallel", "1"];
  const audit = (out, ...more) =>
    run("run-audit.cjs", "--repo", repo, "--out", out, "--max-files", "2", ...agent, ...more);
  const read = (...file) => fs.readFileSync(path.join(...file), "utf8");
  const filesOf = (out) => JSON.parse(read(out, "plan/plan.json")).units.flatMap((u) => u.files);

  it("reads the most important files that fit, says what it left out, and reads the rest in the next run", () => {
    const [first, second] = [path.join(dir, "one"), path.join(dir, "two")];
    const ask = audit(first);
    assert.equal(ask.status, 4, ask.stderr);
    assert.match(ask.stdout, /3 unit reviewers[\s\S]*after 60 minutes[\s\S]*less important files do not fit/);
    const done = audit(first, "--yes");
    assert.equal(done.status, 3, done.stderr);
    assert.match(read(first, "FINAL-REPORT.md"), /file\(s\) did not fit into the time limit/);
    assert.ok(!fs.existsSync(path.join(first, "variants")), "the passes that find little do not run");

    const next = audit(second, "--baseline", path.join(first, "baseline.json"), "--minutes", "0", "--yes");
    assert.notEqual(next.status, 2, next.stderr);
    const reviewed = JSON.parse(read(second, "plan/plan.json")).units.filter((u) => u.packet);
    const again = reviewed.flatMap((u) => u.files).filter((f) => filesOf(first).includes(f));
    const all = new Set([...filesOf(first), ...reviewed.flatMap((u) => u.files)]);
    assert.ok(all.has("src/orders.js") && all.has("src/pricing.js") && all.size >= 9, [...all].join());
    // A unit is read whole when one of its files is new.
    assert.ok(again.length < filesOf(first).length, again.join());
  });

  it("starts no agent when the time is up, and reports the prompts without a reply", () => {
    const packets = path.join(dir, "packets");
    fs.mkdirSync(packets);
    fs.writeFileSync(path.join(packets, "u001.md"), "=== X ===\n");
    const args = ["--packets", packets, "--replies", path.join(dir, "r"), "--repo", repo, "--marker", "=== X ==="];
    const res = run("delegate/run-agents.cjs", ...agent, ...args, "--yes", "--until", "1");
    assert.equal(res.status, 3);
    assert.match(res.stdout + res.stderr, /0 of 1 prompts have a reply; not started, the time was up: u001/);
  });

  it("ranks a file that changes often, is used widely and loops above one that does not", () => {
    const file = (name, text) => ({ path: name, bytes: text.length, text });
    const files = [
      file("a/quiet.js", "const x = 1;"),
      file("a/engine.js", "for (;;) { for (;;) {} }"),
      file("a/user1.js", 'require("./engine");'),
      file("a/user2.js", 'require("./engine");'),
    ];
    const order = (hot) => byImportance(repo, files, hot).map((f) => f.path);
    assert.equal(order([])[0], "a/engine.js");
    for (const text of ["1", "2", "3", "4", "5", "6", "7", "8", "9"]) {
      fs.mkdirSync(path.join(repo, "a"), { recursive: true });
      fs.writeFileSync(path.join(repo, "a/quiet.js"), text);
      git("add", "-A");
      git("commit", "-qm", text);
    }
    assert.equal(order([])[0], "a/quiet.js");
    assert.equal(order([/^a\/engine/])[1], "a/engine.js");
  });
});
