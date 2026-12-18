#!/usr/bin/env node
"use strict";

/**
 * Measures the review prompts on small repositories with planted bottlenecks. See evals/README.md.
 *
 *   node evals/run.cjs prepare --out <dir>     write the review packets of every case; starts no agent
 *   node evals/run.cjs run --out <dir> --harness <name> --model <id> [--launcher <cmd>] [--yes]
 *                                              prepare, start one read-only agent per packet, then grade
 *   node evals/run.cjs grade --out <dir> --model <id> [--save]
 *                                              grade the replies in <dir>/<case>/replies against evals/baseline.json
 */

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { cliMain, readArgs } = require("../skills/performance-audit/lib/cli.cjs");
const merger = require("../skills/performance-audit/unit-review/merge-units.cjs");
const planner = require("../skills/performance-audit/unit-review/plan-units.cjs");
const { grade, summarise } = require("./grade.cjs");

const CASES = path.join(__dirname, "cases");
const BASELINE = path.join(__dirname, "baseline.json");
const RUN_AGENTS = path.join(__dirname, "../skills/performance-audit/delegate/run-agents.cjs");
const EXIT_WORSE = 1;
const EXIT_NOT_APPROVED = 4;

const COMMANDS = /** @type {const} */ (["prepare", "run", "grade"]);

/** @param {string[]} argv */
function parseArgs([command = "", ...rest]) {
  const name = COMMANDS.find((c) => c === command);
  if (!name) throw new Error(`the first argument is one of ${COMMANDS.join(", ")}`);
  const args = readArgs(rest, {
    values: ["--out", "--harness", "--model", "--launcher", "--effort"],
    lists: ["--case"],
    flags: ["--yes", "--save"],
  });
  const all = fs.readdirSync(CASES).sort();
  const unknown = args.list("--case").find((c) => !all.includes(c));
  if (unknown) throw new Error(`--case: one of ${all.join(", ")}`);
  return {
    command: name,
    out: path.resolve(args.required("--out")),
    cases: args.list("--case").length ? args.list("--case") : all,
    harness: name === "run" ? args.required("--harness") : null,
    model: name === "prepare" ? null : args.required("--model"),
    launcher: args.value("--launcher"),
    effort: args.value("--effort"),
    yes: args.flag("--yes"),
    save: args.flag("--save"),
  };
}

/** @typedef {ReturnType<typeof parseArgs>} Options */

/** @param {Options} opts */
function prepare(opts) {
  for (const name of opts.cases) {
    const dir = path.join(opts.out, name);
    const repo = path.join(dir, "repo");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(path.join(CASES, name, "repo"), repo, { recursive: true });
    // A real checkout, so the reviewer sees what it would see in a user's repository.
    for (const args of [
      ["init", "-q"],
      ["add", "-A"],
      ["-c", "user.name=eval", "-c", "user.email=eval@example.test", "commit", "-qm", "import"],
    ])
      execFileSync("git", ["-C", repo, ...args]);
    fs.mkdirSync(path.join(dir, "replies"));
    const plan = planner.build(planner.parseArgs(["--repo", repo, "--out", path.join(dir, "plan")]));
    process.stdout.write(`${name}: ${plan.summary.packets_written} packet(s) in ${path.join(dir, "plan/packets")}\n`);
  }
}

/** @param {Options} opts */
function runAgents(opts) {
  for (const name of opts.cases) {
    const dir = path.join(opts.out, name);
    const args = ["--harness", opts.harness ?? "", "--model", opts.model ?? "", "--marker", planner.DATA_MARKER];
    args.push("--packets", path.join(dir, "plan/packets"), "--replies", path.join(dir, "replies"));
    args.push("--repo", path.join(dir, "repo"));
    if (opts.launcher) args.push("--launcher", opts.launcher);
    if (opts.effort) args.push("--effort", opts.effort);
    const { status } = spawnSync(process.execPath, [RUN_AGENTS, ...args, "--yes"], { stdio: "inherit" });
    if (status !== 0) process.stderr.write(`eval: ${name}: run-agents ended with status ${status}\n`);
  }
}

/** @param {Options} opts */
function gradeAll(opts) {
  const grades = opts.cases.map((name) => {
    const dir = path.join(opts.out, name);
    const argv = ["--plan", path.join(dir, "plan/plan.json"), "--results", path.join(dir, "replies")];
    const merged = merger.merge(
      merger.parseArgs([...argv, "--out", path.join(dir, "report"), "--repo", path.join(dir, "repo")]),
    );
    if (merged.exit !== 0)
      throw new Error(`${name}: ${merged.data.missing_units.map((m) => `${m.unit}: ${m.error}`).join("; ")}`);
    return grade(
      name,
      JSON.parse(fs.readFileSync(path.join(CASES, name, "expected.json"), "utf8")),
      merged.data.findings,
    );
  });
  const total = summarise(grades);
  for (const g of grades) {
    process.stdout.write(`${g.case}: found ${g.found.length} of ${g.found.length + g.missed.length}\n`);
    for (const m of g.missed) process.stdout.write(`  missed: ${m}\n`);
    for (const d of g.decoys_flagged) process.stdout.write(`  decoy flagged: ${d}\n`);
    for (const u of g.unexpected) process.stdout.write(`  not planted: ${u}\n`);
  }
  process.stdout.write(
    `recall ${(total.recall * 100).toFixed(0)}% (${total.found} of ${total.planted}), ${total.decoys_flagged} decoy(s) flagged, ${total.unexpected} other material finding(s)\n`,
  );
  /** @type {Record<string, ReturnType<typeof summarise>>} */
  const baseline = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, "utf8")) : {};
  const before = baseline[opts.model ?? ""];
  if (opts.save) {
    const next = Object.fromEntries(Object.entries({ ...baseline, [opts.model ?? ""]: total }).sort());
    fs.writeFileSync(BASELINE, `${JSON.stringify(next, null, 2)}\n`);
    return 0;
  }
  if (!before) return 0;
  const worse =
    total.recall < before.recall ||
    total.decoys_flagged > before.decoys_flagged ||
    total.unexpected > before.unexpected;
  process.stdout.write(
    `baseline for ${opts.model}: recall ${(before.recall * 100).toFixed(0)}%, ${before.decoys_flagged} decoy(s) flagged, ${before.unexpected} other: ${worse ? "WORSE" : "no regression"}\n`,
  );
  return worse ? EXIT_WORSE : 0;
}

const main = cliMain({
  name: "eval",
  usage:
    "Usage: node evals/run.cjs prepare --out <dir> [--case <name>]...\n       node evals/run.cjs run --out <dir> --harness <name> --model <id> [--launcher <cmd>] [--effort <level>] [--case <name>]... [--save] --yes\n       node evals/run.cjs grade --out <dir> --model <id> [--case <name>]... [--save]",
  parse: parseArgs,
  run(opts) {
    if (opts.command === "grade") return gradeAll(opts);
    prepare(opts);
    if (opts.command === "prepare") return 0;
    if (!opts.yes) {
      process.stdout.write(
        `eval would start about ${opts.cases.length} agents with ${opts.model}. Run it again with --yes to approve.\n`,
      );
      return EXIT_NOT_APPROVED;
    }
    runAgents(opts);
    return gradeAll(opts);
  },
});

module.exports = { main };

if (require.main === module) process.exit(main());
