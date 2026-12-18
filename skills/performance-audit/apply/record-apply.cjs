#!/usr/bin/env node
"use strict";

/**
 * Checks the result of every optimisation batch and writes `apply-log.json` and `APPLY-REPORT.md`.
 *
 * The batches are usually proven together: the project was built, tested and measured once, with all changes in it. Then
 * `results/all.json` has the test commands and the batches that were reverted, and every benchmark in
 * `results/<name>.bench.json` counts for all batches: one must have improved, and none may be worse. A batch with a
 * benchmark or a hazard test of its own is judged by that.
 *
 * This script decides from the samples of run-bench.cjs whether a change is above noise. A kept batch also needs a real
 * test command and a recorded patch, whose files are the files of the batch or have a reason.
 */

const fs = require("node:fs");
const path = require("node:path");
const { extractObject, isRecord } = require("../lib/agent-reply.cjs");
const stats = require("../lib/benchmark-stats.cjs");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const { messageOf } = require("../lib/errors.cjs");
const sanitize = require("../lib/sanitize.cjs");
const vocab = require("../lib/vocabulary.cjs");

/** @typedef {import("../lib/types").Json} Json */
/** @typedef {import("../lib/types").ApplyPlan} ApplyPlan */
/** @typedef {import("../lib/types").ApplyBatch} ApplyBatch */
/** @typedef {typeof STATUSES[number]} Status */
/** @typedef {{ command: string; metric: string; unit: string; input_scale: string; before: number[]; after: number[]; direction: stats.Direction; deterministic: boolean }} Measurement */
/** @typedef {Measurement & { result: stats.Comparison }} Measured */
/** @typedef {{ command: string; before_result: string; after_result: string }} HazardProof */
/** @typedef {{ proof: "benchmark"; measurement: Measured; side_effects: Measured[] } | { proof: "hazard-test"; hazard_proof: HazardProof; side_effects: Measured[] } | { proof: "together"; side_effects: Measured[] }} Proof */
/** @typedef {{ added: boolean; location: string; description: string }} Guard */
/** @typedef {{ batch_id: string; finding_ids: string[]; catalogue_ids: string[]; reason: string; risk_check: string }} CommonRecord */
/** @typedef {{ correctness: unknown; reverted: Record<string, string>; benchmarks: { name: string; measured: Measured[] }[]; problems: string[] }} Shared */
/** @typedef {CommonRecord & { status: "kept"; not_fixed: { id: string; why: string }[]; files_modified: string[]; other_files: { file: string; why: string }[]; patch: string | null; commands: string[]; guard: Guard | null; samples_from: string } & Proof} KeptRecord */
/** @typedef {KeptRecord | (CommonRecord & { status: Exclude<Status, "kept"> })} BatchRecord */
/** @typedef {{ version: number; plan_id: string; plan: string; summary: Record<Status | "planned" | "recorded" | "findings_fixed" | "guards_added" | "gaps", number>; benchmarks: Shared["benchmarks"]; batches: BatchRecord[]; gaps: string[]; warnings: string[] }} ApplyLog */

const EXIT_GAPS = 3;
const STATUSES = /** @type {const} */ (["kept", "reverted", "deferred", "superseded"]);
/** Commands that succeed without running anything. Leading `env` words and variable assignments are ignored. */
const NOOP_COMMAND =
  /^\s*(?:env\s+|\w+=\S*\s+)*(?:true|:|echo\b.*|printf\b.*|exit\s+0|sleep\b.*|\/(?:usr\/)?bin\/true|(?:sh|bash)\s+-c\s+["']?(?:true|:|exit 0)?["']?|(?:node|bun|deno|ruby|perl)\s+(?:-e|--eval|eval)\s+(?:""|''|0|["'];?["'])|python3?\s+-c\s+(?:""|''|["']?pass["']?))\s*$/i;
/** Metrics that vary from run to run, so one sample of them proves nothing. */
const NOISY_METRIC =
  /\b(latency|time|duration|elapsed|p\d{2,3}|throughput|rps|qps|ops|req(?:uest)?s?\/s\w*|cpu|rss)\b|\/s(?:ec)?\b/i;
const NOISY_UNIT = /^(?:[nmuµ]?s|sec\w*|min\w*|hz|%|.*\/s(?:ec)?)$/i;
const TEST_OR_BENCH_FILE =
  /(^|\/)(tests?|__tests__|bench|benches|benchmarks?|perf|spec|specs)\/|(\.(test|spec|bench)\.[cm]?[jt]sx?$|_test\.(go|py|rb|rs|c|cc|cpp)$|_bench\.go$|test_[^/]+\.py$|Tests?\.(java|kt|cs|swift|c|cc|cpp|cxx|mm|h|hh|hpp)$)/i;

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, { values: ["--plan", "--results", "--out", "--repo", "--min-change-pct"] });
  return {
    plan: path.resolve(args.required("--plan")),
    results: path.resolve(args.required("--results")),
    out: path.resolve(args.required("--out")),
    repo: args.value("--repo"),
    minChange: args.integer("--min-change-pct", 2, 0) / 100,
  };
}

/** @param {unknown} value */
const text = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * @param {unknown} value
 * @returns {string[]}
 */
const texts = (value) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

/**
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 */
const sameSet = (a, b) => [...new Set(a)].sort().join("\0") === [...new Set(b)].sort().join("\0");

/**
 * @param {unknown} raw
 * @param {string} at
 * @param {number} minChange
 * @returns {Measured}
 */
function readMeasurement(raw, at, minChange) {
  if (!isRecord(raw)) throw new Error(`${at} is required: { command, metric, unit, direction, before[], after[] }`);
  const direction = stats.DIRECTIONS.find((d) => d === raw.direction);
  if (!direction) throw new Error(`${at}.direction must be one of ${stats.DIRECTIONS.join(", ")}`);
  const command = text(raw.command);
  const metric = text(raw.metric);
  if (!command || NOOP_COMMAND.test(command)) throw new Error(`${at}.command must be the benchmark command that ran`);
  if (!metric) throw new Error(`${at}.metric is required`);
  if (raw.deterministic === true && (NOISY_METRIC.test(metric) || NOISY_UNIT.test(text(raw.unit))))
    throw new Error(`${at}: "${metric}" varies between runs, so it is not deterministic: give at least 5 samples`);
  /** @param {unknown} list */
  const numbers = (list) => (Array.isArray(list) ? list.map((v) => (typeof v === "number" ? v : Number.NaN)) : []);
  const measurement = {
    command,
    metric,
    unit: text(raw.unit),
    input_scale: text(raw.input_scale),
    before: numbers(raw.before),
    after: numbers(raw.after),
    direction,
    deterministic: raw.deterministic === true,
  };
  try {
    return { ...measurement, result: stats.compareSamples({ ...measurement, minChange }) };
  } catch (error) {
    throw new Error(`${at}: ${messageOf(error)}`);
  }
}

/** @param {number | null} change */
const percent = (change) => (change === null ? "from 0" : `${change > 0 ? "+" : ""}${(change * 100).toFixed(1)}%`);

/** @param {number} value */
const short = (value) => (Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(4))));

/** @param {Measured} m */
const changeText = (m) =>
  `${short(m.result.before)} -> ${short(m.result.after)}${m.unit ? ` ${m.unit}` : ""} (${percent(m.result.change)}${m.result.p === null ? "" : `, p=${m.result.p.toPrecision(2)}`})`;

/**
 * @param {Json} raw
 * @param {readonly string[]} checkIds
 * @param {number} minChange
 * @returns {Proof}
 */
function readProof(raw, checkIds, minChange) {
  const side = (Array.isArray(raw.side_effects) ? raw.side_effects : []).map((s, i) =>
    readMeasurement(s, `side_effects[${i}]`, minChange),
  );
  const worse = side.find((s) => stats.mayBeWorse(s.result, s.direction));
  if (worse)
    throw new Error(
      `side effect "${worse.metric}" may have regressed: ${changeText(worse)}; revert the batch, or show with more samples that it did not`,
    );

  if (raw.proof === "hazard-test") {
    const measurable = checkIds.filter((id) => !vocab.HAZARD_CHECKS.includes(id));
    if (measurable.length)
      throw new Error(
        `check ${measurable.join(", ")} is about speed or size, so it needs proof "benchmark", not "hazard-test"`,
      );
    const hazard = isRecord(raw.hazard_proof) ? raw.hazard_proof : {};
    const proof = {
      command: text(hazard.command),
      before_result: text(hazard.before_result),
      after_result: text(hazard.after_result),
    };
    if (
      !proof.command ||
      NOOP_COMMAND.test(proof.command) ||
      !proof.before_result ||
      !proof.after_result ||
      proof.before_result === proof.after_result
    )
      throw new Error(
        "a hazard-test proof needs hazard_proof { command, before_result, after_result }, with results that differ",
      );
    return { proof: "hazard-test", hazard_proof: proof, side_effects: side };
  }
  if (raw.proof !== "benchmark") throw new Error("proof must be one of benchmark, hazard-test");
  const measurement = readMeasurement(raw.measurement, "measurement", minChange);
  if (measurement.result.verdict !== "improved")
    throw new Error(
      `"${measurement.metric}" ${measurement.result.verdict === "noise" ? "did not change beyond noise" : "regressed"}: ${changeText(measurement)}; revert the batch`,
    );
  if (stats.tailGotWorse(measurement))
    throw new Error(
      `the median of "${measurement.metric}" improved, but its slowest samples got worse: ${stats.worstOf(measurement.before, measurement.direction)} -> ${stats.worstOf(measurement.after, measurement.direction)}; find the cause, or show with more samples that it was a stray`,
    );
  return { proof: "benchmark", measurement, side_effects: side };
}

/**
 * The files that snapshot.cjs saw change, or null when no patch was recorded.
 * @param {string} planPath
 * @param {string} batchId
 */
function recordedPatch(planPath, batchId) {
  const file = path.join(path.dirname(planPath), "snapshots", batchId, "post-batch.json");
  if (!fs.existsSync(file)) return null;
  const patch = path.join(path.dirname(planPath), "patches", `${batchId}.patch`);
  return {
    files: texts(JSON.parse(fs.readFileSync(file, "utf8")).changed_files),
    patch: fs.existsSync(patch) ? patch : null,
  };
}

/**
 * The samples that run-bench.cjs wrote for the batch, or null when the agent reports its own.
 * @param {string} planPath
 * @param {string} batchId
 */
function measuredSamples(planPath, batchId) {
  const file = path.join(path.dirname(planPath), "results", `${batchId}.bench.json`);
  if (!fs.existsSync(file)) return null;
  const bench = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(bench) || bench.batch_id !== batchId) throw new Error(`${file} is not the benchmark of ${batchId}`);
  return bench;
}

/**
 * What is known about all batches together: `results/all.json`, and the benchmarks that are not of one batch.
 * @param {ApplyPlan} plan
 * @param {string} results
 * @param {number} minChange
 * @returns {Shared}
 */
function readShared(plan, results, minChange) {
  const file = path.join(results, "all.json");
  const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  if (!isRecord(raw)) throw new Error(`${file} is not a JSON object`);
  const own = new Set(plan.batches.map((b) => `${b.batch_id}.bench.json`));
  /** @type {string[]} */
  const problems = [];
  const names = fs.existsSync(results) ? fs.readdirSync(results).sort() : [];
  const benchmarks = names
    .filter((f) => f.endsWith(".bench.json") && !own.has(f))
    .flatMap((f) => {
      const name = f.slice(0, -".bench.json".length);
      try {
        const bench = JSON.parse(fs.readFileSync(path.join(results, f), "utf8"));
        const series = [bench.measurement, ...(Array.isArray(bench.side_effects) ? bench.side_effects : [])];
        return [{ name, measured: series.map((m, i) => readMeasurement(m, `metric ${i + 1}`, minChange)) }];
      } catch (error) {
        problems.push(`benchmark ${name}: ${messageOf(error)}`);
        return [];
      }
    });
  const all = benchmarks.flatMap(({ name, measured }) => measured.map((m) => ({ name, m })));
  for (const { name, m } of all)
    if (stats.mayBeWorse(m.result, m.direction) || (m.result.verdict === "improved" && stats.tailGotWorse(m)))
      problems.push(
        `benchmark ${name}: "${m.metric}" may be worse: ${changeText(m)}. Find the batch that causes it (restore half of them, build, measure again), or show with more --runs that it is noise`,
      );
  if (all.length && !all.some(({ m }) => m.result.verdict === "improved"))
    problems.push("no benchmark of all batches together shows a gain above noise");
  const reverted = Object.entries(isRecord(raw.reverted) ? raw.reverted : {});
  return {
    correctness: raw.correctness,
    reverted: Object.fromEntries(reverted.map(([id, why]) => [id, text(why) || "no reason given"])),
    benchmarks,
    problems,
  };
}

/**
 * Turns the result of an agent that lists what it fixed and what not into one decision about the batch.
 * @param {Json} raw
 * @param {ApplyBatch} expected
 * @param {Shared} shared
 * @param {string[]} errors
 */
function decide(raw, expected, shared, errors) {
  const revertedWhy = shared.reverted[expected.batch_id];
  if (revertedWhy !== undefined) return { raw: { status: "reverted", reason: revertedWhy }, notFixed: [] };
  if (!Array.isArray(raw.fixed)) return { raw, notFixed: [] };
  const fixed = texts(raw.fixed);
  const skipped = Object.entries(isRecord(raw.skipped) ? raw.skipped : {});
  const notFixed = skipped.map(([id, why]) => ({ id, why: text(why) || "no reason given" }));
  const both = [...fixed, ...notFixed.map((s) => s.id)];
  if (both.length !== new Set(both).size || !sameSet(both, expected.finding_ids))
    errors.push(`each of ${expected.finding_ids.join(", ")} must be either in fixed or in skipped`);
  const { finding_ids: _ids, ...rest } = raw;
  return {
    raw: {
      ...rest,
      status: fixed.length ? "kept" : "deferred",
      reason: `${fixed.length} of ${expected.finding_ids.length} findings fixed`,
      correctness: raw.correctness ?? shared.correctness,
    },
    notFixed,
  };
}

/**
 * Checks one batch result. Collects every problem, so an agent can fix them in one pass.
 * @param {unknown} reply
 * @param {ApplyBatch} expected
 * @param {{ planId: string; planPath: string; checkFiles: boolean; shared: Shared; minChange?: number }} context
 * @returns {{ errors: string[]; warnings: string[]; record: BatchRecord | null }}
 */
function validateBatchResult(reply, expected, { planId, planPath, checkFiles, shared, minChange = 0.02 }) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  if (!isRecord(reply)) return { errors: ["the result is not a JSON object"], warnings, record: null };
  /** @type {{ raw: Json; notFixed: { id: string; why: string }[] }} */
  const { raw, notFixed } = decide(reply, expected, shared, errors);

  // The plan knows the IDs. A result may repeat them, and then they must agree: a file in the wrong place shows here.
  if (raw.batch_id !== undefined && raw.batch_id !== expected.batch_id)
    errors.push(`batch_id must be "${expected.batch_id}"`);
  if (raw.plan_id !== undefined && raw.plan_id !== planId) errors.push(`plan_id must be "${planId}"`);
  const findingIds = raw.finding_ids === undefined ? expected.finding_ids : texts(raw.finding_ids);
  if (!sameSet(findingIds, expected.finding_ids))
    errors.push(`finding_ids must be exactly ${expected.finding_ids.join(", ")}`);
  const checkIds = raw.catalogue_ids === undefined ? expected.catalogue_ids : texts(raw.catalogue_ids);
  const unexpected = checkIds.filter((id) => !vocab.isValidCatalogueId(id) || !expected.catalogue_ids.includes(id));
  if (!checkIds.length || unexpected.length)
    errors.push(`catalogue_ids must come from ${expected.catalogue_ids.join(", ")}`);
  const status = STATUSES.find((s) => s === raw.status);
  if (!status) errors.push(`status must be one of ${STATUSES.join(", ")}`);
  const reason = text(raw.reason);
  if (!reason) errors.push("reason is required");

  const common = {
    batch_id: expected.batch_id,
    finding_ids: status === "kept" ? findingIds.filter((id) => !notFixed.some((s) => s.id === id)) : findingIds,
    catalogue_ids: checkIds,
    reason,
    risk_check: text(raw.risk_check),
  };
  if (status !== "kept")
    return {
      errors,
      warnings,
      record:
        errors.length || !status
          ? null
          : { ...common, reason: [reason, ...notFixed.map((s) => `${s.id}: ${s.why}`)].join("; "), status },
    };

  const correctness = isRecord(raw.correctness) ? raw.correctness : {};
  const commands = texts(correctness.commands).filter((c) => !NOOP_COMMAND.test(c));
  if (correctness.passed !== true || !commands.length)
    errors.push(
      "a kept batch needs correctness.passed = true and at least one real test command (true, :, echo do not count), in its own result or in results/all.json",
    );

  const guardRaw = isRecord(raw.regression_guard) ? raw.regression_guard : null;
  const guard = guardRaw && {
    added: guardRaw.added === true,
    location: text(guardRaw.location),
    description: text(guardRaw.description),
  };
  const bench = measuredSamples(planPath, expected.batch_id);
  const together = !bench && raw.proof === undefined && raw.measurement === undefined && shared.benchmarks.length > 0;
  if (!together && !guard?.added && !guard?.location)
    warnings.push(
      `${expected.batch_id}: no regression guard was added, and no existing one is named in regression_guard.location (Part 1.13)`,
    );

  const recorded = checkFiles ? recordedPatch(planPath, expected.batch_id) : null;
  const filesModified =
    raw.files_modified === undefined && recorded
      ? recorded.files
      : texts(raw.files_modified).map((f) => f.replace(/^\.\//, ""));
  if (!filesModified.length) errors.push("a kept batch changes files: none is recorded in its patch");
  const outside = filesModified.filter(
    (f) => !expected.files.includes(f) && f !== guard?.location && !TEST_OR_BENCH_FILE.test(f),
  );
  // A fix often needs a header, a caller or a new file. The patch holds only what the agent named, so a reason is enough.
  const reasons = isRecord(raw.other_files) ? raw.other_files : {};
  const otherFiles = outside.map((file) => ({ file, why: text(reasons[file]) }));
  const unexplained = otherFiles.filter((o) => !o.why).map((o) => o.file);
  if (unexplained.length)
    errors.push(
      `files outside the batch, its tests and its guard changed: ${unexplained.join(", ")}. If the fix needs them, say why for each in other_files: { "path": "why" }`,
    );
  if (checkFiles && !recorded)
    errors.push("no patch was recorded: run snapshot.cjs --action patch when you keep a batch");
  if (recorded && !recorded.patch)
    warnings.push(`${expected.batch_id}: its patch file does not exist, so there is no command that undoes it`);
  if (recorded && !sameSet(recorded.files, filesModified))
    errors.push(
      `files_modified does not match the recorded patch, which changes: ${recorded.files.join(", ") || "nothing"}`,
    );

  try {
    const reported = Array.isArray(raw.side_effects) ? raw.side_effects : [];
    const measured = Array.isArray(bench?.side_effects) ? bench.side_effects : [];
    const evidence = bench
      ? {
          ...raw,
          proof: raw.proof ?? "benchmark",
          measurement: bench.measurement,
          side_effects: [...measured, ...reported],
        }
      : raw;
    /** @type {Proof} */
    const proof = together ? { proof: "together", side_effects: [] } : readProof(evidence, checkIds, minChange);
    if (together && shared.problems.length) errors.push("the benchmarks of all batches together do not prove a gain");
    if (errors.length) return { errors, warnings, record: null };
    const kept = {
      ...common,
      status,
      not_fixed: notFixed,
      files_modified: filesModified,
      other_files: otherFiles,
      patch: recorded?.patch ?? null,
      commands,
      guard,
      samples_from: bench ? "run-bench" : "agent",
    };
    return { errors, warnings, record: { ...kept, ...proof } };
  } catch (error) {
    errors.push(messageOf(error));
    return { errors, warnings, record: null };
  }
}

/** @param {unknown} value */
const cell = (value) => sanitize.escapeMd(sanitize.singleLine(value)).replace(/\|/g, "\\|");

/** @param {KeptRecord} b */
function keptRow(b) {
  const files = b.files_modified.map(sanitize.codeSpan).join(", ").replace(/\|/g, "\\|");
  const guard = b.guard?.location || (b.guard?.added ? "yes" : "none");
  const proof =
    b.proof === "together"
      ? ["with the others", "", "", "see above"]
      : b.proof === "benchmark"
        ? [
            b.measurement.metric,
            `${short(b.measurement.result.before)} ${b.measurement.unit}`,
            `${short(b.measurement.result.after)} ${b.measurement.unit}`,
            percent(b.measurement.result.change),
          ]
        : ["hazard test", b.hazard_proof.before_result, b.hazard_proof.after_result, "hazard closed"];
  return `| ${sanitize.codeSpan(b.batch_id)} | ${cell(b.catalogue_ids.join(", "))} | ${files} | ${proof.map(cell).join(" | ")} | ${cell(guard)} |`;
}

/** @param {KeptRecord} b */
function keptDetail(b) {
  const esc = sanitize.escapeMd;
  const lines = [
    `### ${sanitize.codeSpan(b.batch_id)} (${b.catalogue_ids.join(", ")}): ${b.finding_ids.join(", ")}`,
    "",
  ];
  if (b.proof === "benchmark") {
    const m = b.measurement;
    lines.push(
      `- **Measured:** ${esc(m.metric)} ${changeText(m)} from ${m.before.length} and ${m.after.length} sample(s), ${b.samples_from === "run-bench" ? "measured by run-bench.cjs" : "as the agent reported them"}`,
    );
    lines.push(`- **Command:** ${sanitize.codeSpan(m.command)}${m.input_scale ? ` (${esc(m.input_scale)})` : ""}`);
  } else if (b.proof === "hazard-test") {
    const h = b.hazard_proof;
    lines.push(`- **Hazard test:** ${sanitize.codeSpan(h.command)}: ${esc(h.before_result)} -> ${esc(h.after_result)}`);
  }
  for (const s of b.side_effects)
    lines.push(`- **Side effect checked:** ${esc(s.metric)} ${changeText(s)}, ${s.result.verdict}`);
  lines.push(`- **Correctness:** passed (${sanitize.codeSpan(b.commands.join(" && "))})`);
  if (b.risk_check) lines.push(`- **Risk check:** ${esc(b.risk_check)}`);
  if (b.guard)
    lines.push(
      `- **Regression guard:** ${b.guard.added ? `added at ${sanitize.codeSpan(b.guard.location || "the test suite")}` : b.guard.location ? `already at ${sanitize.codeSpan(b.guard.location)}` : "proposed"}: ${esc(b.guard.description)}`,
    );
  for (const o of b.other_files) lines.push(`- **Also changed:** ${sanitize.codeSpan(o.file)}: ${esc(o.why)}`);
  for (const s of b.not_fixed) lines.push(`- **Not fixed:** ${esc(s.id)}: ${esc(s.why)}`);
  if (b.patch) lines.push(`- **Undo:** ${sanitize.codeSpan(`git apply -R "${b.patch}"`)}`);
  lines.push(`- **Decision:** ${esc(b.reason)}`, "");
  return lines;
}

/** @param {Shared["benchmarks"]} benchmarks */
function sharedTable(benchmarks) {
  const rows = benchmarks.flatMap(({ name, measured }) =>
    measured.map(({ metric, unit, result }) =>
      [
        name,
        metric,
        `${short(result.before)} ${unit}`,
        `${short(result.after)} ${unit}`,
        percent(result.change),
        result.verdict,
      ]
        .map(cell)
        .join(" | "),
    ),
  );
  return [
    "## Measured with all batches together",
    "",
    "These numbers belong to all changes as a whole. How much each batch adds is not known, and some changes may add nothing.",
    "",
    "| Benchmark | Metric | Before | After | Change | Result |",
    "|-----------|--------|--------|-------|--------|--------|",
    ...rows.map((row) => `| ${row} |`),
    "",
  ];
}

/** @param {ApplyLog} log */
function renderMarkdown(log) {
  const s = log.summary;
  const lines = [
    "# Performance optimisation report",
    "",
    `- **Batches:** ${s.planned} planned, ${s.recorded} recorded: ${s.kept} kept, ${s.reverted} reverted, ${s.deferred} deferred, ${s.superseded} superseded`,
    `- **Findings fixed:** ${s.findings_fixed}`,
    `- **Regression guards added:** ${s.guards_added}`,
    "",
  ];
  /** @param {string} title @param {string[]} items */
  const section = (title, items) => {
    if (items.length) lines.push(`## ${title}`, "", ...items.map((i) => `- ${sanitize.escapeMd(i)}`), "");
  };
  section("Not accepted", log.gaps);
  section("Warnings", log.warnings);

  if (log.benchmarks.length) lines.push(...sharedTable(log.benchmarks));
  const kept = log.batches.flatMap((b) => (b.status === "kept" ? [b] : []));
  lines.push(`## Kept (${kept.length})`, "");
  if (kept.some((b) => b.patch))
    lines.push("An undo command works until a later change touches the same lines. Try it with `--check` first.", "");
  if (kept.length)
    lines.push(
      "| Batch | Check | Files | Metric | Before | After | Change | Guard |",
      "|-------|-------|-------|--------|--------|-------|--------|-------|",
      ...kept.map(keptRow),
      "",
      ...kept.flatMap(keptDetail),
    );
  else lines.push("None.", "");
  for (const status of /** @type {const} */ (["reverted", "deferred", "superseded"])) {
    const rows = log.batches.filter((b) => b.status === status);
    if (!rows.length) continue;
    lines.push(`## ${status.charAt(0).toUpperCase()}${status.slice(1)} (${rows.length})`, "");
    for (const b of rows)
      lines.push(`- ${sanitize.codeSpan(b.batch_id)} (${b.catalogue_ids.join(", ")}): ${sanitize.escapeMd(b.reason)}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

/** @param {ReturnType<typeof parseArgs>} opts */
function record(opts) {
  /** @type {ApplyPlan} */
  const plan = JSON.parse(fs.readFileSync(opts.plan, "utf8"));
  if (!plan || !Array.isArray(plan.batches)) throw new Error(`${opts.plan} is not an apply plan`);
  /** @type {BatchRecord[]} */
  const batches = [];
  /** @type {string[]} */
  const gaps = [];
  /** @type {string[]} */
  const warnings = [];
  const shared = readShared(plan, opts.results, opts.minChange);
  gaps.push(...shared.problems);
  const context = {
    shared,
    planId: plan.plan_id,
    planPath: opts.plan,
    checkFiles: opts.repo !== null,
    minChange: opts.minChange,
  };
  for (const expected of plan.batches) {
    const file = [".json", ".txt", ".md"]
      .map((ext) => path.join(opts.results, `${expected.batch_id}${ext}`))
      .find((f) => fs.existsSync(f));
    if (!file && shared.reverted[expected.batch_id] === undefined) {
      gaps.push(`${expected.batch_id}: no result file`);
      continue;
    }
    try {
      const reply = file ? fs.readFileSync(file, "utf8") : "";
      const raw = file ? extractObject(reply, /"status"\s*:/.test(reply) ? "status" : "fixed", "applier") : {};
      const checked = validateBatchResult(raw, expected, context);
      gaps.push(...checked.errors.map((e) => `${expected.batch_id}: ${e}`));
      warnings.push(...checked.warnings);
      if (checked.record) batches.push(checked.record);
    } catch (error) {
      gaps.push(`${expected.batch_id}: ${messageOf(error)}`);
    }
  }

  /** @type {Map<string, string[]>} */
  const editors = new Map();
  for (const b of batches.flatMap((x) => (x.status === "kept" && x.proof === "together" ? [x] : [])))
    for (const file of b.files_modified) editors.set(file, [...(editors.get(file) ?? []), b.batch_id]);
  for (const [file, ids] of editors)
    if (ids.length > 1) warnings.push(`${ids.join(" and ")} both changed ${file}: they can only be undone together`);

  /** @param {Status} status */
  const count = (status) => batches.filter((b) => b.status === status).length;
  /** @type {ApplyLog} */
  const log = {
    version: 4,
    plan_id: plan.plan_id,
    plan: opts.plan,
    summary: {
      planned: plan.batches.length,
      recorded: batches.length,
      kept: count("kept"),
      reverted: count("reverted"),
      deferred: count("deferred"),
      superseded: count("superseded"),
      findings_fixed: batches.reduce((n, b) => n + (b.status === "kept" ? b.finding_ids.length : 0), 0),
      guards_added: batches.filter((b) => b.status === "kept" && b.guard?.added).length,
      gaps: gaps.length,
    },
    benchmarks: shared.benchmarks,
    batches,
    gaps,
    warnings,
  };
  fs.mkdirSync(opts.out, { recursive: true });
  fs.writeFileSync(path.join(opts.out, "apply-log.json"), `${JSON.stringify(log, null, 2)}\n`);
  fs.writeFileSync(path.join(opts.out, "APPLY-REPORT.md"), renderMarkdown(log));
  return { exit: gaps.length ? EXIT_GAPS : 0, log };
}

const main = cliMain({
  name: "record-apply",
  usage:
    "Usage: node record-apply.cjs --plan <apply-plan.json> --results <dir> --out <dir> [--repo <dir>] [--min-change-pct 2]",
  parse: parseArgs,
  run(opts) {
    const { exit, log } = record(opts);
    const s = log.summary;
    process.stdout.write(
      `record-apply: ${s.kept} kept, ${s.reverted} reverted, ${s.deferred} deferred, ${s.guards_added} regression guard(s), ${s.gaps} gap(s) -> ${path.join(opts.out, "APPLY-REPORT.md")}\n`,
    );
    return exit;
  },
});

module.exports = { main };

if (require.main === module) process.exit(main());
