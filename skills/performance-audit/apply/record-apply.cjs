#!/usr/bin/env node
"use strict";

/**
 * Validates per-batch optimisation results against apply-schema.json rules (enforcing Part 1
 * before/after measurement and green correctness checks for every `kept` batch), writes
 * `apply-log.json` and `APPLY-REPORT.md`.
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const classes = require("../perf-classes.cjs");
const gate = require("../diff-review/gate.cjs");

const EXIT_GAPS = 3;
const STATUSES = ["kept", "reverted", "deferred", "superseded"];
const BATCH_ID_RE = /^a\d{3,4}$/;

function parseArgs(argv) {
  const opts = { plan: null, results: null, out: null, repo: null, help: false };
  const values = { "--plan": "plan", "--results": "results", "--out": "out", "--repo": "repo" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (!values[arg]) throw new Error(`unknown argument ${arg}`);
    if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
    opts[values[arg]] = argv[++i];
  }
  for (const k of ["plan", "results", "out"]) if (!opts[k]) throw new Error(`--${k} is required`);
  return opts;
}

function validateBatchResult(raw, expectedBatch) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["result is not a JSON object"], record: null };
  if (typeof raw.batch_id !== "string" || !BATCH_ID_RE.test(raw.batch_id)) errors.push("invalid batch_id");
  else if (expectedBatch && raw.batch_id !== expectedBatch.batch_id) errors.push(`batch_id "${raw.batch_id}" != expected "${expectedBatch.batch_id}"`);
  if (!Array.isArray(raw.finding_ids) || !raw.finding_ids.length) errors.push("finding_ids must be a non-empty array");
  if (!Array.isArray(raw.catalogue_ids) || !raw.catalogue_ids.length || !raw.catalogue_ids.every(classes.isValidCatalogueId)) {
    errors.push("catalogue_ids must be a non-empty array of valid catalogue IDs (1.1..14.8)");
  }
  if (!STATUSES.includes(raw.status)) errors.push(`status must be one of ${STATUSES.join(", ")}`);
  if (!Array.isArray(raw.files_modified)) errors.push("files_modified must be an array");
  if (!raw.correctness || typeof raw.correctness !== "object" || !Array.isArray(raw.correctness.commands) || typeof raw.correctness.passed !== "boolean") {
    errors.push("correctness requires commands[] and boolean passed");
  }
  if (typeof raw.reason !== "string" || !raw.reason.trim()) errors.push("reason is required");

  // Enforce Part 1 measurement & correctness discipline for `kept` batches!
  const warnings = [];
  if (raw.status === "kept") {
    if (!raw.correctness || raw.correctness.passed !== true || !raw.correctness.commands.length) {
      errors.push("kept batch MUST have correctness.passed === true with at least one executed command");
    }
    const hasBase = raw.baseline && typeof raw.baseline.command === "string" && raw.baseline.command.trim()
      && typeof raw.baseline.metric === "string" && raw.baseline.metric.trim()
      && typeof raw.baseline.value === "string" && raw.baseline.value.trim();
    const hasAfter = raw.after && typeof raw.after.command === "string" && raw.after.command.trim()
      && typeof raw.after.metric === "string" && raw.after.metric.trim()
      && typeof raw.after.value === "string" && raw.after.value.trim()
      && typeof raw.after.delta === "string" && raw.after.delta.trim();
    if (!hasBase || !hasAfter) {
      errors.push("kept batch MUST record both baseline (command, metric, value) and after (command, metric, value, delta) measurements");
    }
    if (!raw.regression_guard || raw.regression_guard.added !== true) {
      warnings.push(`${raw.batch_id}: no Part 1.13 regression guard added`);
    }
  }
  if (raw.status === "reverted" && raw.files_modified && raw.files_modified.length) {
    warnings.push(`${raw.batch_id}: reverted batch lists files_modified — confirm working tree was cleanly restored`);
  }

  return { errors, warnings, record: errors.length ? null : raw };
}

function renderMarkdown(log) {
  const s = log.summary;
  const lines = [
    "# Performance Optimisation Apply Report",
    "",
    `- **Batches planned:** ${s.planned} | **Recorded:** ${s.recorded} | **Kept:** ${s.kept} | **Reverted:** ${s.reverted} | **Deferred:** ${s.deferred} | **Superseded:** ${s.superseded}`,
    `- **Regression guards added (Part 1.13):** ${s.guards_added}`,
  ];
  if (log.gaps.length) {
    lines.push("", "## Validation gaps", "");
    for (const g of log.gaps) lines.push(`- ${gate.escapeMd(g)}`);
  }
  if (log.warnings.length) {
    lines.push("", "## Warnings", "");
    for (const w of log.warnings) lines.push(`- ${gate.escapeMd(w)}`);
  }

  const kept = log.batches.filter((b) => b.status === "kept");
  lines.push("", `## Kept optimisations (${kept.length})`, "");
  if (!kept.length) {
    lines.push("None.", "");
  } else {
    lines.push("| Batch | Catalogue | Files | Metric | Baseline | After | Delta | Guard |");
    lines.push("|-------|-----------|-------|--------|----------|-------|-------|-------|");
    for (const b of kept) {
      const guard = b.regression_guard && b.regression_guard.added ? (b.regression_guard.location || "yes") : "none";
      lines.push(`| \`${b.batch_id}\` | ${b.catalogue_ids.join(", ")} | ${b.files_modified.map((f) => `\`${f}\``).join(", ")} | ${gate.escapeMd(b.baseline.metric)} | ${gate.escapeMd(b.baseline.value)} | ${gate.escapeMd(b.after.value)} | **${gate.escapeMd(b.after.delta)}** | ${gate.escapeMd(guard)} |`);
    }
    lines.push("");
    for (const b of kept) {
      lines.push(`### \`${b.batch_id}\` (${b.catalogue_ids.join(", ")}) — ${b.finding_ids.join(", ")}`);
      lines.push(`- **Baseline:** \`${gate.escapeMd(b.baseline.command)}\` -> ${gate.escapeMd(b.baseline.value)}${b.baseline.input_scale ? ` (${gate.escapeMd(b.baseline.input_scale)})` : ""}`);
      lines.push(`- **After:** \`${gate.escapeMd(b.after.command)}\` -> ${gate.escapeMd(b.after.value)} (**${gate.escapeMd(b.after.delta)}**)`);
      lines.push(`- **Correctness:** PASS (\`${b.correctness.commands.join(" && ")}\`)`);
      if (b.risk_check) lines.push(`- **Risk check:** ${gate.escapeMd(b.risk_check)}`);
      if (b.regression_guard) lines.push(`- **Regression guard (1.13):** ${b.regression_guard.added ? `added at \`${b.regression_guard.location || "suite"}\` — ` : "proposed — "}${gate.escapeMd(b.regression_guard.description || "")}`);
      lines.push(`- **Decision:** ${gate.escapeMd(b.reason)}`, "");
    }
  }

  const reverted = log.batches.filter((b) => b.status === "reverted");
  if (reverted.length) {
    lines.push(`## Reverted attempts (${reverted.length})`, "");
    for (const b of reverted) {
      const delta = b.after && b.after.delta ? ` (${b.after.delta})` : "";
      lines.push(`- \`${b.batch_id}\` (${b.catalogue_ids.join(", ")}): ${gate.escapeMd(b.reason)}${gate.escapeMd(delta)}`);
    }
    lines.push("");
  }

  const deferred = log.batches.filter((b) => b.status === "deferred" || b.status === "superseded");
  if (deferred.length) {
    lines.push(`## Deferred / Superseded (${deferred.length})`, "");
    for (const b of deferred) lines.push(`- \`${b.batch_id}\` (${b.status}, ${b.catalogue_ids.join(", ")}): ${gate.escapeMd(b.reason)}`);
    lines.push("");
  }

  return `${lines.join("\n").trim()}\n`;
}

function record(opts) {
  const plan = JSON.parse(fs.readFileSync(opts.plan, "utf8"));
  if (!plan || !Array.isArray(plan.batches)) throw new Error("invalid apply-plan.json");

  const recorded = [];
  const gaps = [];
  const warnings = [];

  for (const expected of plan.batches) {
    const file = [".json", ".txt", ".md"].map((ext) => path.join(opts.results, `${expected.batch_id}${ext}`)).find((f) => fs.existsSync(f));
    if (!file) { gaps.push(`${expected.batch_id}: missing result file`); continue; }
    let parsed;
    try { parsed = gate.extractObject(fs.readFileSync(file, "utf8"), "finding_ids", "applier"); }
    catch (e) { gaps.push(`${expected.batch_id}: ${e.message}`); continue; }
    const check = validateBatchResult(parsed, expected);
    if (check.errors.length) {
      for (const err of check.errors) gaps.push(`${expected.batch_id}: ${err}`);
      continue;
    }
    warnings.push(...check.warnings);
    recorded.push(check.record);
  }

  const count = (s) => recorded.filter((b) => b.status === s).length;
  const log = {
    version: 1,
    plan: path.resolve(opts.plan),
    summary: {
      planned: plan.batches.length,
      recorded: recorded.length,
      kept: count("kept"),
      reverted: count("reverted"),
      deferred: count("deferred"),
      superseded: count("superseded"),
      guards_added: recorded.filter((b) => b.status === "kept" && b.regression_guard && b.regression_guard.added === true).length,
      gaps: gaps.length,
    },
    batches: recorded,
    gaps,
    warnings,
  };

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "apply-log.json"), `${JSON.stringify(log, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "APPLY-REPORT.md"), renderMarkdown(log), "utf8");
  return { exit: gaps.length ? EXIT_GAPS : 0, log };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`record-apply: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node record-apply.cjs --plan <apply-plan.json> --results <dir> --out <dir> [--repo <dir>]\n");
    return 0;
  }
  try {
    const res = record(opts);
    const s = res.log.summary;
    process.stdout.write(`record-apply: ${s.kept} kept, ${s.reverted} reverted, ${s.deferred} deferred, ${s.guards_added} regression guard(s), ${s.gaps} gap(s) -> ${path.resolve(opts.out, "APPLY-REPORT.md")}\n`);
    return res.exit;
  } catch (e) {
    process.stderr.write(`record-apply: ${e.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main());

module.exports = { EXIT_GAPS, STATUSES, main, parseArgs, record, validateBatchResult };
