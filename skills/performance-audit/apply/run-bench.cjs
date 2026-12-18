#!/usr/bin/env node
"use strict";

/**
 * Measures the changes of Apply mode: runs the old and the new version in turn, and writes the raw samples where
 * record-apply.cjs reads them, so nobody copies numbers by hand. A benchmark usually covers all batches together and
 * has a name of its own. With the ID of a batch as its name, it is the proof of that batch alone.
 *
 * Alternating the versions spreads heat and background load over both. CPU time is the default metric, because on a
 * shared machine the elapsed time of a command mostly shows what else is running.
 *
 * Each version is one shell command. For a compiled program, keep a copy of the old binary before the edit. With only
 * --before or only --after, the samples are kept until the other side is measured, without alternation.
 */

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const stats = require("../lib/benchmark-stats.cjs");
const { cliMain, readArgs } = require("../lib/cli.cjs");

/** @typedef {"before" | "after"} Side */
/** @typedef {{ metric: string; unit: string; direction: stats.Direction; read: (run: Run) => number }} Metric */
/** @typedef {{ cpu: number; wall: number; rss: number | null; stdout: string }} Run */
/** @typedef {{ command: string; metric: string; unit: string; direction: stats.Direction; input_scale: string; before: number[]; after: number[] }} Series */
/** @typedef {{ batch_id: string; tool: "run-bench"; alternated: boolean; commands: Partial<Record<Side, string>>; checked_output: string | null; measurement: Series; side_effects: Series[] }} BenchFile */

const SIDES = /** @type {const} */ (["before", "after"]);
const EXIT_NOT_BETTER = 3;
const EXIT_OUTPUT_DIFFERS = 4;
const MAX_OUTPUT = 64 * 1024 * 1024;
/** Above this share of busy cores, elapsed time says little. */
const BUSY = 0.6;

const USAGE = `Usage: node run-bench.cjs --plan <apply-plan.json> --name <name> --repo <dir> [--before <command>] [--after <command>]
         [--metric cpu|wall|rss|"<name>=/<regex with one group>/[unit]"]... [--higher-is-better <name>]... [--runs 6] [--warmup 1]
         [--same-output "/<regex>/"] [--input-scale <text>] [--timeout 600]

The first --metric is the one to improve (default cpu). The others are side effects that may not get worse. A regular
expression reads a number that the command prints, for example --metric 'p95=/"turn_us_p95":([0-9.]+)/us'.
--same-output compares what the expression matches in the output of both versions, for example a digest of the result.
--name: any name for a benchmark of all batches together, or the ID of one batch (--batch is the same).
Writes results/<name>.bench.json next to the plan, which record-apply.cjs reads. Exit status: 0 the first metric
improved and nothing got worse, 3 it did not, 4 the outputs differ.`;

/** @param {string} text */
function parseRegex(text) {
  const match = /^\/(.+)\/([^/]*)$/.exec(text);
  if (!match) throw new Error(`"${text}" must be a regular expression between slashes`);
  return { regex: new RegExp(match[1] ?? ""), rest: match[2] ?? "" };
}

/**
 * @param {string} spec
 * @param {string[]} higher names of the metrics where more is better
 * @returns {Metric}
 */
function parseMetric(spec, higher) {
  if (spec === "cpu") return { metric: "CPU time", unit: "ms", direction: "lower_is_better", read: (r) => r.cpu };
  if (spec === "wall") return { metric: "elapsed time", unit: "ms", direction: "lower_is_better", read: (r) => r.wall };
  if (spec === "rss")
    return {
      ...{ metric: "peak memory", unit: "MB", direction: "lower_is_better" },
      read(r) {
        if (r.rss === null) throw new Error("--metric rss needs /usr/bin/time, which this system does not have");
        return r.rss;
      },
    };
  const at = spec.indexOf("=");
  if (at < 1) throw new Error(`--metric: cpu, wall, rss, or <name>=/<regex>/[unit], not "${spec}"`);
  const name = spec.slice(0, at);
  const { regex, rest } = parseRegex(spec.slice(at + 1));
  return {
    metric: name,
    unit: rest,
    direction: higher.includes(name) ? "higher_is_better" : "lower_is_better",
    read(r) {
      // A program that prints progress has its result last.
      const last = [...r.stdout.matchAll(new RegExp(regex.source, "g"))].pop();
      const value = Number(last?.[1]);
      if (last?.[1] === undefined || !Number.isFinite(value))
        throw new Error(`--metric ${name}: the output of the command has no number for ${regex}`);
      return value;
    },
  };
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: [
      ...["--plan", "--name", "--batch", "--repo", "--before", "--after", "--runs", "--warmup"],
      ...["--same-output", "--input-scale", "--timeout"],
    ],
    lists: ["--metric", "--higher-is-better"],
  });
  const plan = path.resolve(args.required("--plan"));
  const before = args.value("--before");
  const after = args.value("--after");
  if (!before && !after) throw new Error("give --before, --after, or both");
  const metrics = args.list("--metric").length ? args.list("--metric") : ["cpu"];
  const same = args.value("--same-output");
  const batch = args.value("--batch") ?? args.required("--name");
  if (!/^[\w.-]+$/.test(batch)) throw new Error("--name: only letters, digits, dots, dashes and underscores");
  return {
    plan,
    batch,
    repo: path.resolve(args.required("--repo")),
    commands: { ...(before ? { before } : {}), ...(after ? { after } : {}) },
    metrics: metrics.map((m) => parseMetric(m, args.list("--higher-is-better"))),
    runs: args.integer("--runs", 6),
    warmup: args.integer("--warmup", 1, 0),
    sameOutput: same ? parseRegex(same).regex : null,
    inputScale: args.value("--input-scale") ?? "",
    timeout: args.integer("--timeout", 600),
  };
}

/** @typedef {ReturnType<typeof parseArgs>} Options */

/** /usr/bin/time prints the peak memory: in bytes on macOS, in kilobytes on Linux. */
const TIME_ARGS = process.platform === "darwin" ? ["-l", "-o"] : ["-f", "%M", "-o"];

/**
 * Runs one command. The shell itself reports the CPU time of the processes it started (`times`, POSIX).
 * @param {string} command
 * @param {Options} opts
 * @param {boolean} memory
 * @returns {Run}
 */
function runOnce(command, opts, memory) {
  const shell = ["-c", 'eval "$1"; status=$?; times >&3; exit $status', "sh", command];
  const memoryFile = path.join(os.tmpdir(), `run-bench-${process.pid}.txt`);
  const [cmd, args] = memory ? ["/usr/bin/time", [...TIME_ARGS, memoryFile, "sh", ...shell]] : ["sh", shell];
  const started = process.hrtime.bigint();
  const res = spawnSync(cmd, args, {
    cwd: opts.repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    maxBuffer: MAX_OUTPUT,
    timeout: opts.timeout * 1000,
  });
  const wall = Number(process.hrtime.bigint() - started) / 1e6;
  if (res.error) throw new Error(`${command}: ${res.error.message}`);
  if (res.status !== 0)
    throw new Error(`${command}: exit status ${res.status ?? res.signal}\n${res.stderr.trim().slice(-1000)}`);
  const seconds = [...String(res.output[3]).matchAll(/(\d+)m([\d.,]+)s/g)].map(
    ([, minutes, rest]) => Number(minutes) * 60 + Number(String(rest).replace(",", ".")),
  );
  let rss = null;
  if (memory && fs.existsSync(memoryFile)) {
    const text = fs.readFileSync(memoryFile, "utf8");
    fs.rmSync(memoryFile, { force: true });
    const value = Number(/(\d+)\s+maximum resident set size/.exec(text)?.[1] ?? /(\d+)\s*$/.exec(text)?.[1]);
    rss = Number.isFinite(value) ? value / (process.platform === "darwin" ? 1024 * 1024 : 1024) : null;
  }
  // The first two numbers are the shell, the last two are what it ran.
  return { cpu: ((seconds[2] ?? 0) + (seconds[3] ?? 0)) * 1000, wall, rss, stdout: res.stdout };
}

/** @param {number} value */
const rounded = (value) => Number(value.toPrecision(6));

/**
 * @param {Options} opts
 * @param {readonly Side[]} sides
 */
function collect(opts, sides) {
  const memory = opts.metrics.some((m) => m.unit === "MB") && fs.existsSync("/usr/bin/time");
  /** @type {Record<Side, Run[]>} */
  const runs = { before: [], after: [] };
  for (let i = -opts.warmup; i < opts.runs; i += 1) {
    // Swapping the order each round cancels a slow drift of the machine.
    for (const side of i % 2 ? [...sides].reverse() : sides) {
      const run = runOnce(opts.commands[side] ?? "", opts, memory);
      if (i >= 0) runs[side].push(run);
    }
  }
  return runs;
}

/**
 * @param {Options} opts
 * @param {Record<Side, Run[]>} runs
 */
function checkedOutput(opts, runs) {
  if (!opts.sameOutput) return null;
  const wanted = opts.sameOutput;
  const outputs = (/** @type {Run[]} */ side) => side.map((r) => wanted.exec(r.stdout)?.[0]);
  const seen = [...outputs(runs.before), ...outputs(runs.after)];
  for (const side of SIDES)
    if (new Set(outputs(runs[side])).size > 1)
      throw new Error(
        `--same-output: the "${side}" version alone gives another result in each run, so the two versions cannot be compared. Match only what is always the same (a digest, not times), fix the seed, use one worker, or leave the option out. It gave: ${[...new Set(outputs(runs[side]))].slice(0, 3).join(" | ").slice(0, 400)}`,
      );
  if (seen.includes(undefined)) throw new Error(`--same-output: the output of a run has no match for ${wanted}`);
  return [...new Set(seen)].join(" | ");
}

/** @param {Series} s */
function describe(s) {
  const result = stats.compareSamples({ ...s });
  const change =
    result.change === null ? "from 0" : `${result.change > 0 ? "+" : ""}${(result.change * 100).toFixed(1)}%`;
  return {
    result,
    line: `${s.metric}: ${rounded(result.before)} -> ${rounded(result.after)}${s.unit ? ` ${s.unit}` : ""} (${change}${result.p === null ? "" : `, p=${result.p.toPrecision(2)}`}) from ${s.before.length} and ${s.after.length} runs`,
  };
}

/** A change that is large enough and would be unlikely by chance, but not unlikely enough. @param {stats.Comparison} r */
const almost = ({ verdict: v, change, p }) => v === "noise" && p !== null && p < 0.1 && Math.abs(change ?? 0) >= 0.02;

/** @param {BenchFile} bench */
function verdict(bench) {
  const main = describe(bench.measurement);
  const lines = [`run-bench: ${main.line}: ${main.result.verdict}`];
  let good = main.result.verdict === "improved";
  let bad = stats.mayBeWorse(main.result, bench.measurement.direction);
  if (good && stats.tailGotWorse(bench.measurement)) {
    good = false;
    bad = true;
    lines.push("run-bench: the median improved, but the slowest runs got much worse");
  }
  for (const s of bench.side_effects) {
    const side = describe(s);
    const worse = stats.mayBeWorse(side.result, s.direction);
    if (worse) {
      good = false;
      bad = true;
    }
    lines.push(`run-bench: side effect ${side.line}: ${worse ? "may be WORSE" : "ok"}`);
  }
  if (!good && !bad && almost(main.result))
    lines.push(
      "run-bench: this can be a real gain that noise hides. Measure again with --runs 12 when no agent or build is running: they disturb CPU time too.",
    );
  lines.push(
    good
      ? "run-bench: a win."
      : bad
        ? "run-bench: WORSE. Restore half of the batches, build and measure again, and go on with the half that has the cause. A batch that was measured alone: revert it."
        : "run-bench: no clear change here. That is fine when another benchmark of the same changes shows the win. Otherwise revert, or choose a benchmark that spends its time in this code.",
  );
  return { good, lines };
}

/** @param {Options} opts */
function run(opts) {
  const sides = SIDES.filter((s) => opts.commands[s]);
  const file = path.join(path.dirname(opts.plan), "results", `${opts.batch}.bench.json`);
  const busy = (os.loadavg()[0] ?? 0) / os.cpus().length;
  if (busy > BUSY)
    process.stderr.write(
      `run-bench: note: ${Math.round(busy * 100)}% of the cores are busy. Trust CPU time and counts, not elapsed time.\n`,
    );
  const runs = collect(opts, sides);

  /** @type {BenchFile | null} */
  const earlier = sides.length === 1 && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  /** @param {Metric} m @returns {Series} */
  const series = (m) => {
    const old = [earlier?.measurement, ...(earlier?.side_effects ?? [])].find((s) => s?.metric === m.metric);
    /** @param {Side} side */
    const samples = (side) => (sides.includes(side) ? runs[side].map((r) => rounded(m.read(r))) : (old?.[side] ?? []));
    return {
      command: opts.commands.after ?? opts.commands.before ?? "",
      ...{ metric: m.metric, unit: m.unit, direction: m.direction, input_scale: opts.inputScale },
      ...{ before: samples("before"), after: samples("after") },
    };
  };
  const [first, ...others] = opts.metrics.map(series);
  if (!first) throw new Error("no metric");
  const output = checkedOutput(opts, runs);
  const outputs = [...new Set([earlier?.checked_output, output].filter((o) => o !== null && o !== undefined))];
  /** @type {BenchFile} */
  const bench = {
    batch_id: opts.batch,
    tool: "run-bench",
    alternated: sides.length === 2,
    commands: { ...earlier?.commands, ...opts.commands },
    checked_output: outputs.length ? outputs.join(" | ") : null,
    measurement: first,
    side_effects: others,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (bench.checked_output?.includes(" | ")) {
    fs.rmSync(file, { force: true });
    process.stderr.write(`run-bench: the two versions do not give the same result: ${bench.checked_output}\n`);
    return EXIT_OUTPUT_DIFFERS;
  }
  fs.writeFileSync(file, `${JSON.stringify(bench, null, 2)}\n`);
  if (!first.before.length || !first.after.length) {
    process.stdout.write(
      `run-bench: kept ${opts.runs} runs of the ${sides[0]} side in ${file}. Measure the other side with the same --metric options.\n`,
    );
    return 0;
  }
  const { good, lines } = verdict(bench);
  process.stdout.write(`${lines.join("\n")}\n`);
  return good ? 0 : EXIT_NOT_BETTER;
}

const main = cliMain({ name: "run-bench", usage: USAGE, parse: parseArgs, run });

module.exports = { main };

if (require.main === module) process.exit(main());
