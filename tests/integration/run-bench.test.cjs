"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const APPLY = path.join(__dirname, "../../skills/performance-audit/apply");

describe("run-bench.cjs", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-bench-")));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plan = path.join(dir, "apply-plan.json");
  fs.writeFileSync(plan, "{}");
  // Prints a count, a time that depends on it, and a result. It also logs its name, which shows the order of the runs.
  const program = path.join(dir, "program.cjs");
  fs.writeFileSync(
    program,
    `const [name, count, result] = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(path.join(dir, "order.txt"))}, name);
console.log("queries=" + count + " result=" + result);`,
  );
  const command = (name, count, result = "ok") => `"${process.execPath}" "${program}" ${name} ${count} ${result}`;
  const bench = (batch, ...args) =>
    spawnSync(
      process.execPath,
      [path.join(APPLY, "run-bench.cjs"), "--plan", plan, "--batch", batch, "--repo", dir, ...args],
      {
        encoding: "utf8",
      },
    );
  const saved = (batch) => JSON.parse(fs.readFileSync(path.join(dir, "results", `${batch}.bench.json`), "utf8"));
  const queries = ["--metric", "queries=/queries=(\\d+)/"];

  it("alternates the versions, turns the order round, and reports a win with its samples", () => {
    const runs = ["--runs", "5", "--warmup", "0", "--same-output", "/result=\\w+/"];
    fs.rmSync(path.join(dir, "order.txt"), { force: true });
    const res = bench("a001", "--before", command("B", 100), "--after", command("A", 3), ...queries, ...runs);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /queries: 100 -> 3 \(-97\.0%, p=0\.0040\) from 5 and 5 runs: improved/);
    assert.equal(fs.readFileSync(path.join(dir, "order.txt"), "utf8"), "BAABBAABBA");
    const file = saved("a001");
    assert.deepEqual(file.measurement.before, [100, 100, 100, 100, 100]);
    assert.equal(file.alternated, true);
    assert.equal(file.checked_output, "result=ok");
  });

  it("refuses noise, a side effect that got worse, and versions that disagree", () => {
    const short = ["--runs", "5", "--warmup", "0"];
    const same = bench("a002", "--before", command("B", 7), "--after", command("A", 7), ...queries, ...short);
    assert.equal(same.status, 3);
    assert.match(same.stdout, /noise[\s\S]*no clear change here/);
    const swapped = ["--metric", "result=/result=(\\d+)/"];
    const worse = bench(
      "a002",
      "--before",
      command("B", 9, 10),
      "--after",
      command("A", 1, 20),
      ...queries,
      ...swapped,
      ...short,
    );
    assert.equal(worse.status, 3);
    assert.match(worse.stdout, /side effect result: 10 -> 20 .*may be WORSE/);
    const other = ["--same-output", "/result=\\w+/"];
    const wrong = bench(
      "a002",
      "--before",
      command("B", 9, "x"),
      "--after",
      command("A", 1, "y"),
      ...queries,
      ...other,
      ...short,
    );
    assert.equal(wrong.status, 4);
    assert.match(wrong.stderr, /result=x \| result=y/);
    assert.equal(fs.existsSync(path.join(dir, "results/a002.bench.json")), false, "nothing to record");
  });

  it("says when a version does not agree with itself, and when noise can hide a gain", () => {
    const random = `"${process.execPath}" -e "console.log('queries=1 result=r' + process.hrtime.bigint())"`;
    const args = ["--runs", "5", "--warmup", "0"];
    const both = ["--before", random, "--after", random];
    const res = bench("a005", ...both, ...queries, ...args, "--same-output", "/result=\\w+/");
    assert.equal(res.status, 2);
    assert.match(res.stderr, /the "before" version alone gives another result in each run/);

    // The old version prints 100 to 105 and the new one 97 to 102, so they overlap.
    const count = path.join(dir, "count.cjs");
    fs.writeFileSync(
      count,
      `const fs = require("node:fs"); const file = ${JSON.stringify(dir)} + "/" + process.argv[2];
const n = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
fs.writeFileSync(file, String(n + 1)); console.log("queries=" + (Number(process.argv[3]) + n));`,
    );
    const drift = (name, from) => `"${process.execPath}" "${count}" ${name} ${from}`;
    const close = bench(
      "a006",
      "--before",
      drift("old", 100),
      "--after",
      drift("new", 97),
      ...queries,
      "--runs",
      "6",
      "--warmup",
      "0",
    );
    assert.equal(close.status, 3, close.stdout);
    assert.match(close.stdout, /noise\n.*can be a real gain that noise hides/);
  });

  it("keeps one side until the other is measured, and measures CPU time and memory itself", () => {
    const busy = `"${process.execPath}" -e "const a=[];for(let i=0;i<COUNT;i++)a.push(String(i));if(!a.length)throw 1"`;
    const args = ["--metric", "cpu", "--metric", "rss", "--runs", "5", "--warmup", "0"];
    assert.equal(bench("a003", "--before", busy.replace("COUNT", "6e6"), ...args).status, 0);
    const res = bench("a003", "--after", busy.replace("COUNT", "10"), ...args);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const { measurement, side_effects: side, alternated } = saved("a003");
    assert.equal(alternated, false);
    assert.equal(measurement.before.length, 5);
    assert.ok(measurement.before[0] > 2 * measurement.after[0], JSON.stringify(measurement));
    assert.ok(side[0].before[0] > 100 && side[0].after[0] < side[0].before[0], JSON.stringify(side));
  });

  it("stops when a command fails or prints no number", () => {
    const failed = bench("a004", "--before", "exit 7", "--after", "true", ...queries);
    assert.equal(failed.status, 2);
    assert.match(failed.stderr, /exit status 7/);
    assert.match(bench("a004", "--before", "true", "--after", "true", ...queries).stderr, /has no number/);
    assert.match(bench("a004", ...queries).stderr, /give --before, --after, or both/);
  });
});
