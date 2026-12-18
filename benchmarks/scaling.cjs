#!/usr/bin/env node
"use strict";

/**
 * Checks that the work of the scripts grows in step with their input. It counts how often each block of code runs for
 * a repository and for one four times as large. Counts do not depend on the machine, so this catches a quadratic step
 * that a timing would lose in noise, and it names the line. It does not see time inside a regular expression or git.
 *
 * Usage: node benchmarks/scaling.cjs [--case <name>]...
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const inspector = require("node:inspector");
const os = require("node:os");
const path = require("node:path");
const countBlocks = startCounting();
const { cliMain, readArgs } = require("../skills/performance-audit/lib/cli.cjs");
const builder = require("../skills/performance-audit/diff-review/build-packet.cjs");
const merger = require("../skills/performance-audit/unit-review/merge-units.cjs");
const planner = require("../skills/performance-audit/unit-review/plan-units.cjs");

const GROWTH = 4;
/** Linear work gives 4, sorting about 5, and quadratic work 16. */
const MAX_RATIO = 7;
/** A block that runs less often than this for the large repository costs nothing that a user could notice. */
const MIN_COUNT = 20000;

/** @param {number} seed */
const moduleText = (seed) =>
  Array.from({ length: 60 }, (_, i) => {
    const words = ["query", "cache", "await", "lock", "stream", "buffer", "index", "retry"];
    const word = words[(seed * 7 + i) % words.length];
    return `export async function ${word}Handler${seed}_${i}(rows) { return db.${word}(rows.map((r) => r.id_${(seed + i) % 97})); }`;
  }).join("\n");

/** @param {string} repo @param {number} files */
function makeRepo(repo, files) {
  for (let i = 0; i < files; i += 1) {
    const file = path.join(repo, `src/area${i % 20}/part${i}.ts`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, moduleText(i));
  }
  const git = (/** @type {string[]} */ ...args) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=b", "-c", "user.email=b@example.test", "commit", "-qm", "base");
}

/** @typedef {{ size: number; prepare: (dir: string, size: number) => () => unknown }} Case */

/** @type {Record<string, Case>} */
const CASES = {
  "plan-units": {
    size: 120,
    prepare(dir, size) {
      makeRepo(path.join(dir, "repo"), size);
      return () => planner.build(planner.parseArgs(["--repo", path.join(dir, "repo"), "--out", path.join(dir, "out")]));
    },
  },
  "build-packet": {
    size: 60,
    prepare(dir, size) {
      const repo = path.join(dir, "repo");
      makeRepo(repo, size);
      for (let i = 0; i < size; i += 1)
        fs.appendFileSync(path.join(repo, `src/area${i % 20}/part${i}.ts`), `\n${moduleText(i + 1000)}`);
      const args = ["--repo", repo, "--base", "HEAD", "--head", "WORKTREE", "--max-diff-bytes", "99999999"];
      return () => builder.build(builder.parseArgs(args));
    },
  },
  "merge-units": {
    size: 120,
    prepare(dir, size) {
      const repo = path.join(dir, "repo");
      makeRepo(repo, size);
      const plan = planner.build(
        planner.parseArgs(["--repo", repo, "--out", path.join(dir, "plan"), "--max-files", "4"]),
      );
      fs.mkdirSync(path.join(dir, "replies"));
      for (const unit of plan.units) {
        const findings = unit.files.flatMap((file) =>
          [5, 25, 45].map((line) => ({
            ...{ title: `Slow ${file} ${line}`, severity: "high", confidence: "high", catalogue_id: "2.2" },
            ...{ category: "loop", file, line, evidence: "e", expected_gain: "g", risk: "r" },
          })),
        );
        fs.writeFileSync(path.join(dir, "replies", `${unit.id}.txt`), JSON.stringify({ findings }));
      }
      const args = ["--plan", path.join(dir, "plan/plan.json"), "--results", path.join(dir, "replies")];
      return () => merger.merge(merger.parseArgs([...args, "--out", path.join(dir, "out"), "--repo", repo]));
    },
  },
};

/** @typedef {{ startOffset: number; endOffset: number; count: number }} Range */
/** @typedef {Map<string, { name: string; ranges: Range[] }>} Counts by script and position of the function */

/**
 * Counts how often each block of the skill's code runs. Counting starts before the skill is loaded: V8 does not count
 * code that it compiled earlier.
 */
function startCounting() {
  const session = new inspector.Session();
  session.connect();
  session.post("Profiler.enable");
  session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  /**
   * @param {() => unknown} work
   * @returns {Counts}
   */
  return (work) => {
    /** @type {Counts} */
    const counts = new Map();
    session.post("Profiler.takePreciseCoverage");
    work();
    session.post("Profiler.takePreciseCoverage", (error, coverage) => {
      if (error) throw error;
      for (const script of coverage.result.filter((r) => r.url.includes("/skills/performance-audit/")))
        for (const f of script.functions)
          counts.set(`${script.url}:${f.ranges[0]?.startOffset}`, { name: f.functionName, ranges: f.ranges });
    });
    return counts;
  };
}

/**
 * The blocks that run far more often for the larger input than its size explains.
 * @param {Counts} small
 * @param {Counts} large
 */
function steepBlocks(small, large) {
  return [...large].flatMap(([key, { name, ranges }]) => {
    const before = small.get(key)?.ranges ?? [];
    const worst = ranges
      .map((range) => {
        // V8 leaves a block out when it runs as often as the block around it: use the innermost one that encloses it.
        const around = before.filter((b) => b.startOffset <= range.startOffset && b.endOffset >= range.endOffset);
        const count = around.sort((a, b) => a.endOffset - a.startOffset - (b.endOffset - b.startOffset))[0]?.count ?? 0;
        return { range, count, ratio: range.count / Math.max(count, 1) };
      })
      .filter(({ range, ratio }) => range.count >= MIN_COUNT && ratio > MAX_RATIO)
      .sort((a, b) => b.range.count - a.range.count)[0];
    if (!worst) return [];
    const file = key.slice("file://".length, key.lastIndexOf(":"));
    const line = fs.readFileSync(file, "utf8").slice(0, worst.range.startOffset).split("\n").length;
    return [
      `${path.relative(process.cwd(), file)}:${line} in ${name || "a callback"}: ${worst.count} -> ${worst.range.count} runs (${worst.ratio.toFixed(1)}x)`,
    ];
  });
}

const main = cliMain({
  name: "scaling",
  usage: `Usage: node benchmarks/scaling.cjs [--case ${Object.keys(CASES).join("|")}]...`,
  parse(argv) {
    const wanted = readArgs(argv, { lists: ["--case"] }).list("--case");
    const unknown = wanted.find((c) => !Object.hasOwn(CASES, c));
    if (unknown) throw new Error(`--case: one of ${Object.keys(CASES).join(", ")}`);
    return Object.entries(CASES).filter(([name]) => !wanted.length || wanted.includes(name));
  },
  run(cases) {
    let failed = false;
    for (const [name, { size, prepare }] of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scaling-"));
      try {
        const work = (/** @type {number} */ n) => prepare(path.join(dir, String(n)), n);
        const [small, large] = [work(size), work(size * GROWTH)];
        // The first run fills the caches of check files and git configuration, which later runs do not repeat.
        small();
        const steep = steepBlocks(countBlocks(small), countBlocks(large));
        failed ||= steep.length > 0;
        process.stdout.write(`${steep.length ? "FAIL" : "ok  "} ${name}: ${size} and ${size * GROWTH} files\n`);
        for (const s of steep) process.stdout.write(`     ${s}\n`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    return failed ? 1 : 0;
  },
});

module.exports = { main };

if (require.main === module) process.exit(main());
