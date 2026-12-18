#!/usr/bin/env node
"use strict";

/**
 * Runs a whole unit-review audit: plan, review, second check, every cross-unit pass with its own second check, and the
 * final report. No step needs a decision, so an agent starts it once and waits.
 *
 * It keeps to a time limit. It reads the most important units first and as many as fit, runs passes side by side, and
 * starts no new agent when the time is up. The report names what was left out.
 *
 * It resumes: run the same command again after a crash or a restart, and only the missing replies are produced. A
 * packet directory appears under its final name only when it is complete, and is never written again, because the
 * replies refer to it.
 *
 * The audit uses the copy of the skill that it makes in <out>/skill, so an edit or an update of the installed skill
 * cannot change the rules in the middle of a run.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { cliMainAsync, readArgs } = require("./lib/cli.cjs");
const targetFiles = require("./lib/target-files.cjs");
const timeBudget = require("./lib/time-budget.cjs");

const EXIT_GAPS = 3;
const EXIT_NOT_APPROVED = 4;
const EXIT_NOTHING_TO_REVIEW = 10;

const PASSES = /** @type {const} */ (["round1", "hotpath", "entry", "history", "variants", "chains"]);
/**
 * The passes of an audit with a time limit. In the first large audit they found 51 of the 120 high findings with about
 * 60 agents. The other three found 2 with 44 agents.
 */
const BEST_PASSES = ["round1", "hotpath", "chains"];
/** Passes of one stage do not need each other, so they run side by side. */
const STAGES = /** @type {const} */ ([["round1", "hotpath", "entry", "history"], ["variants"], ["chains"]]);
/** The parts of the time limit after which no new unit review, and no new pass, starts. */
const REVIEWS_UNTIL = 0.5;
const PASSES_UNTIL = 0.85;
/** The directory names of UNIT-REVIEW.md. */
const DIRS = { round1: "cross-unit", hotpath: "hotpath", entry: "entry" };
const MARKERS = Object.freeze({
  units: "=== REVIEW DATA ===",
  check: "=== FINDINGS TO CHECK ===",
  cross: "=== CROSS-UNIT DATA ===",
  hotpath: "=== HOTPATH DATA ===",
  entry: "=== ENTRY DATA ===",
});

const USAGE = `Usage: node run-audit.cjs --repo <dir> --out <dir> --harness <name> --model <id> [--yes] [--minutes 60]
         [--baseline <file>] [--scope <path>]... [--exclude <path>]... [--profile <file>] [--hot-only] [--accept-symlinks | --skip-symlinks]
         [--max-files 12] [--parallel 8] [--effort <level>] [--timeout <s>] [--launcher <cmd>] [--command <line>] [--pass <name>]...

--minutes: the time limit. It decides how many units are read, the most important ones first. 0 reads everything, which can
take many hours.
--baseline: the baseline.json of an earlier audit. Only files that it does not cover, or that changed, are reviewed.
--pass: ${PASSES.join(", ")} (default: ${BEST_PASSES.join(", ")}; with --minutes 0: all). --harness and the options after --parallel go to delegate/run-agents.cjs.
Without --yes it plans the units, prints what it would start, and exits 4: ask the user first.
Run the same command again to resume. status.cjs --out <dir> shows how far it is.
Exit status: 0 complete, 3 the report has gaps, 10 nothing to review, 11 the user must decide about symbolic links.`;

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: [
      ...["--repo", "--out", "--harness", "--model", "--profile", "--max-files", "--minutes", "--baseline"],
      ...["--parallel", "--effort", "--timeout", "--launcher", "--command"],
    ],
    lists: ["--scope", "--exclude", "--pass"],
    flags: ["--hot-only", "--accept-symlinks", "--skip-symlinks", "--yes"],
  });
  const wanted = args.list("--pass");
  const unknown = wanted.find((p) => !PASSES.some((x) => x === p));
  if (unknown) throw new Error(`--pass: one of ${PASSES.join(", ")}`);
  const model = args.value("--model");
  const harness = args.required("--harness");
  if (!model && harness !== "command") throw new Error("--model is required");
  /** @param {string} name @param {string | null} value */
  const option = (name, value) => (value === null ? [] : [name, value]);
  const minutes = args.integer("--minutes", 60, 0);
  const parallel = args.integer("--parallel", 8);
  const units = timeBudget.unitsThatFit(minutes, parallel);
  const baseline = args.value("--baseline");
  const usual = minutes ? BEST_PASSES : PASSES;
  const opts = {
    repo: path.resolve(args.required("--repo")),
    out: path.resolve(args.required("--out")),
    passes: PASSES.filter((p) => (wanted.length ? wanted : usual).some((x) => x === p)),
    model,
    minutes,
    parallel,
    started: Date.now(),
    planArgs: [
      ...option("--max-units", units === null ? null : String(units)),
      ...(baseline ? ["--baseline", path.resolve(baseline), "--stale-only"] : []),
      ...args.list("--scope").flatMap((s) => ["--scope", s]),
      ...args.list("--exclude").flatMap((s) => ["--exclude", s]),
      ...option("--profile", args.value("--profile")),
      ...option("--max-files", args.value("--max-files")),
      ...(args.flag("--hot-only") ? ["--hot-only"] : []),
      ...targetFiles.linkFlag(args.flag("--accept-symlinks"), args.flag("--skip-symlinks")),
    ],
    agentArgs: [
      ...["--harness", harness],
      ...option("--model", model),
      ...option("--effort", args.value("--effort")),
      ...option("--timeout", args.value("--timeout")),
      ...option("--launcher", args.value("--launcher")),
      ...option("--command", args.value("--command")),
    ],
    yes: args.flag("--yes"),
  };
  return opts;
}

/** @typedef {ReturnType<typeof parseArgs>} Options */

/** Ends the audit with the exit status of the step that failed. */
class StepFailed extends Error {
  /** @param {string} script @param {number} status */
  constructor(script, status) {
    super(`${script} ended with exit status ${status}`);
    this.status = status;
  }
}

/** @param {string} dir */
const packetsIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")).length : 0);

/** @param {Options} opts */
function makeRunner(opts) {
  const at = (/** @type {string[]} */ ...parts) => path.join(opts.out, ...parts);
  const skill = at("skill");
  /**
   * @param {string} script
   * @param {string[]} args
   * @param {number[]} [accepted] exit statuses after which the audit goes on
   */
  const script = async (script, args, accepted = [0]) => {
    const child = spawn(process.execPath, [path.join(skill, script), ...args], { stdio: "inherit" });
    const status = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    if (!accepted.includes(status)) throw new StepFailed(script, status);
    return status;
  };
  /**
   * Writes packets once. `write` gets a temporary directory, which gets its final name when the step succeeded.
   * @param {string} name
   * @param {(dir: string) => Promise<unknown>} write
   */
  const packets = async (name, write) => {
    const dir = at(name);
    if (fs.existsSync(dir)) return dir;
    const partial = `${dir}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    await write(partial);
    fs.mkdirSync(partial, { recursive: true });
    fs.renameSync(partial, dir);
    return dir;
  };
  /**
   * One agent for each packet that has no reply. A prompt without a reply becomes a gap in the report.
   * @param {string} dir
   * @param {string} replies
   * @param {string} marker
   * @param {{ until?: number; share?: number }} [limits] the part of the time limit after which no agent starts, and how
   *   many passes run side by side
   */
  const agents = async (dir, replies, marker, { until = 0, share = 1 } = {}) => {
    if (!packetsIn(dir)) return;
    const args = ["--packets", dir, "--replies", at(replies), "--repo", opts.repo, "--marker", marker];
    args.push("--parallel", String(Math.max(1, Math.floor(opts.parallel / share))));
    if (until && opts.minutes) args.push("--until", String(Math.floor(timeAt(until) / 1000)));
    await script("delegate/run-agents.cjs", [...opts.agentArgs, ...args, "--yes"], [0, EXIT_GAPS]);
  };
  const timeAt = (/** @type {number} */ part) => opts.started + opts.minutes * part * 60_000;
  const late = (/** @type {number} */ part) => opts.minutes > 0 && Date.now() >= timeAt(part);
  return { at, skill, script, packets, agents, late };
}

/** @typedef {ReturnType<typeof makeRunner>} Runner */

/** @param {Runner} run @param {Options} opts */
async function reviewUnits({ at, script, packets, agents }, opts) {
  await agents(at("plan/packets"), "results", MARKERS.units, { until: REVIEWS_UNTIL });
  const merge = [
    ...["--plan", at("plan/plan.json"), "--results", at("results"), "--out", at("report"), "--repo", opts.repo],
    ...["--sarif", at("report/audit.sarif"), ...(opts.model ? ["--model", opts.model] : [])],
  ];
  const checks = await packets("check-packets", (dir) =>
    script("unit-review/merge-units.cjs", [...merge, "--check-packets", dir], [0, EXIT_GAPS]),
  );
  await agents(checks, "check-results", MARKERS.check);
  const verdicts = packetsIn(checks) ? ["--verdicts", at("check-results")] : [];
  await script("unit-review/merge-units.cjs", [...merge, ...verdicts], [0, EXIT_GAPS]);
}

/**
 * @param {Runner} run
 * @param {Options} opts
 * @param {typeof PASSES[number]} pass
 * @param {string[]} known the merged results of the stages before this one
 * @param {number} share how many passes run side by side
 */
async function crossPass({ at, script, packets, agents }, opts, pass, known, share) {
  const name = pass in DIRS ? DIRS[/** @type {keyof typeof DIRS} */ (pass)] : pass;
  const base = ["--report", at("report/findings.json"), "--plan", at("plan/plan.json"), "--repo", opts.repo];
  const seen = known.flatMap((file) => ["--known", file]);
  const marker = pass === "hotpath" || pass === "entry" ? MARKERS[pass] : MARKERS.cross;
  /** @param {string} dir @param {string[]} flags */
  const write = (dir, flags) =>
    packets(dir, (out) => script("unit-review/cross-unit.cjs", [...base, ...seen, ...flags, "--out", out]));
  const limits = { until: PASSES_UNTIL, share };

  let flags = pass === "round1" ? [] : [`--${pass}`];
  if (pass === "hotpath" || pass === "entry") {
    // These two passes first map the repository, then review what the map names.
    await agents(await write(`${name}-map`, [`--${pass}-inventory`]), `${name}-map-replies`, marker, limits);
    const map = at(`${name}-map-replies`, ...(pass === "hotpath" ? ["h000.txt"] : []));
    if (!fs.existsSync(map)) return null;
    flags = pass === "hotpath" ? ["--hotpath-flows", map] : ["--entry-groups", map];
  }
  const dir = await write(name, flags);
  await agents(dir, `${name}-replies`, marker, limits);
  if (packetsIn(dir)) fs.mkdirSync(at(`${name}-replies`), { recursive: true });
  else return null;

  const merged = at("report", name);
  const merge = [
    ...["--report", at("report/findings.json"), "--packets", dir, "--replies", at(`${name}-replies`)],
    ...["--out", merged, "--repo", opts.repo, ...seen],
  ];
  const checks = await packets(`${name}-check`, (out) =>
    script("unit-review/cross-unit.cjs", [...merge, "--check-packets", out], [0, EXIT_GAPS]),
  );
  await agents(checks, `${name}-verdicts`, MARKERS.check, { share });
  const verdicts = packetsIn(checks) ? ["--verdicts", at(`${name}-verdicts`)] : [];
  await script("unit-review/cross-unit.cjs", [...merge, ...verdicts], [0, EXIT_GAPS]);
  return path.join(merged, "cross-unit.json");
}

/** @param {Options} opts */
async function audit(opts) {
  const run = makeRunner(opts);
  const { at, skill, script, late } = run;
  if (!fs.existsSync(skill)) {
    fs.mkdirSync(opts.out, { recursive: true });
    fs.cpSync(fs.realpathSync(__dirname), `${skill}.partial`, { recursive: true, dereference: true });
    fs.renameSync(`${skill}.partial`, skill);
  }
  if (!fs.existsSync(at("plan/plan.json")))
    await script("unit-review/plan-units.cjs", ["--repo", opts.repo, "--out", at("plan"), ...opts.planArgs]);
  const units = packetsIn(at("plan/packets"));
  if (!opts.yes) {
    const agents = Math.ceil(units * 1.9);
    const { checkout } = /** @type {import("./lib/types").Plan} */ (
      JSON.parse(fs.readFileSync(at("plan/plan.json"), "utf8"))
    );
    const time = opts.minutes
      ? `It stops starting agents after ${opts.minutes} minutes`
      : `It has no time limit: about ${timeBudget.hoursOf(agents, opts.parallel)} hours`;
    process.stdout.write(
      `run-audit would start ${units} unit reviewers, then up to ${agents - units} more agents for the second checks and the cross-unit passes, ${opts.parallel} at a time${opts.model ? `, model ${opts.model}` : ""}. ${time}.\n${checkout?.later ? `${checkout.later} less important files do not fit into that time. They stay for another run.\n` : ""}Ask the user to approve this. Then run the same command with --yes.\n`,
    );
    return EXIT_NOT_APPROVED;
  }
  await reviewUnits(run, opts);
  /** @type {string[]} */
  const known = [];
  /** @type {string[]} */
  const notRun = [];
  for (const stage of STAGES) {
    const passes = stage.filter((p) => opts.passes.includes(p));
    if (late(PASSES_UNTIL))
      notRun.push(
        ...passes.filter(
          (p) => !fs.existsSync(at("report", p in DIRS ? DIRS[/** @type {keyof typeof DIRS} */ (p)] : p)),
        ),
      );
    else {
      const merged = await Promise.all(passes.map((p) => crossPass(run, opts, p, [...known], passes.length)));
      known.push(...merged.filter((m) => m !== null));
    }
  }
  const note = notRun.length
    ? ["--note", `The time limit of ${opts.minutes} minutes was reached before these passes: ${notRun.join(", ")}.`]
    : [];
  return script("unit-review/final-report.cjs", ["--out", opts.out, "--repo", opts.repo, ...note], [0, EXIT_GAPS]);
}

const main = cliMainAsync({
  name: "run-audit",
  usage: USAGE,
  parse: parseArgs,
  async run(opts) {
    try {
      const status = await audit(opts);
      if (status !== EXIT_NOT_APPROVED)
        process.stdout.write(
          `run-audit: ${path.join(opts.out, "FINAL-REPORT.md")}\nnext: read the summary to the user. To apply the findings, run apply/plan-apply.cjs --findings ${path.join(opts.out, "final.json")}\n`,
        );
      return status;
    } catch (error) {
      if (!(error instanceof StepFailed)) throw error;
      // The step printed its own message. Running the audit again continues from here.
      if (error.status !== EXIT_NOTHING_TO_REVIEW)
        process.stderr.write(`run-audit: ${error.message}. Fix the cause and run the same command again.\n`);
      return error.status;
    }
  },
});

module.exports = { main };

if (require.main === module)
  main().then((code) => {
    process.exitCode = code;
  });
