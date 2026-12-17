#!/usr/bin/env node
"use strict";

/**
 * Validates per-batch optimisation results against apply-schema.json rules (enforcing Part 1
 * before/after numeric improvement or hazard-test proof, real correctness commands, exact batch/finding
 * IDs, allowed modified files, and disk change verification for every `kept` batch), writes
 * `apply-log.json` and `APPLY-REPORT.md`.
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const classes = require("../perf-classes.cjs");
const gate = require("../diff-review/gate.cjs");

const EXIT_GAPS = 3;
const STATUSES = ["kept", "reverted", "deferred", "superseded"];
const PROOFS = ["benchmark", "hazard-test"];
const DIRECTIONS = ["lower_is_better", "higher_is_better"];
const BATCH_ID_RE = /^a\d{3,4}$/;
const NOOP_CMD_RE = /^\s*(?:true|:|echo\b|printf\b|exit\s+0|\/bin\/true|\/usr\/bin\/true)\b/i;
const TEST_OR_BENCH_FILE = /(^|\/)(tests?|__tests__|bench|benches|benchmarks?|perf|spec|specs)\/|(\.(test|spec|bench)\.[cm]?[jt]sx?$|_test\.(go|py|rb|rs|c|cc|cpp)$|_bench\.go$|test_[^/]+\.py$|Tests?\.(java|kt|cs|swift)$)/i;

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

function mdCell(text) {
  return gate.escapeMd(String(text || "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim());
}

function sameIdSet(a, b) {
  const sa = new Set(a || []);
  const sb = new Set(b || []);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

function sha256File(full) {
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile()) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  } catch (_) {
    return null;
  }
}

function isAllowedModifiedFile(rel, expectedBatch, guardLocation) {
  const clean = String(rel || "").replace(/^\.\//, "");
  if (!clean || path.isAbsolute(clean) || gate.hasParentTraversal(clean)) return false;
  const targetFiles = new Set([
    ...(Array.isArray(expectedBatch && expectedBatch.files) ? expectedBatch.files : []),
    ...(expectedBatch && expectedBatch.file ? [expectedBatch.file] : []),
  ]);
  if (targetFiles.has(clean)) return true;
  if (guardLocation && clean === String(guardLocation).replace(/^\.\//, "")) return true;
  if (TEST_OR_BENCH_FILE.test(clean)) return true;
  return false;
}

function validateBatchResult(raw, expectedBatch, { plan = null, repo = null, planPath = null } = {}) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["result is not a JSON object"], warnings, record: null };

  if (typeof raw.batch_id !== "string" || !BATCH_ID_RE.test(raw.batch_id)) errors.push("invalid batch_id");
  else if (expectedBatch && raw.batch_id !== expectedBatch.batch_id) errors.push(`batch_id "${raw.batch_id}" != expected "${expectedBatch.batch_id}"`);

  if (plan && plan.plan_id && raw.plan_id && raw.plan_id !== plan.plan_id) {
    errors.push(`plan_id "${raw.plan_id}" != expected "${plan.plan_id}"`);
  }

  if (!Array.isArray(raw.finding_ids) || !raw.finding_ids.length) {
    errors.push("finding_ids must be a non-empty array");
  } else if (expectedBatch && Array.isArray(expectedBatch.finding_ids) && !sameIdSet(raw.finding_ids, expectedBatch.finding_ids)) {
    errors.push(`finding_ids [${raw.finding_ids.join(", ")}] do not match planned batch [${expectedBatch.finding_ids.join(", ")}]`);
  }

  if (!Array.isArray(raw.catalogue_ids) || !raw.catalogue_ids.length || !raw.catalogue_ids.every(classes.isValidCatalogueId)) {
    errors.push("catalogue_ids must be a non-empty array of valid check IDs");
  } else if (expectedBatch && Array.isArray(expectedBatch.catalogue_ids)) {
    const plannedSet = new Set(expectedBatch.catalogue_ids);
    const extra = raw.catalogue_ids.filter((id) => !plannedSet.has(id));
    if (extra.length) errors.push(`catalogue_ids contain unexpected check ID(s): ${extra.join(", ")}`);
  }

  if (!STATUSES.includes(raw.status)) errors.push(`status must be one of ${STATUSES.join(", ")}`);
  if (!Array.isArray(raw.files_modified)) errors.push("files_modified must be an array");
  if (!raw.correctness || typeof raw.correctness !== "object" || !Array.isArray(raw.correctness.commands) || typeof raw.correctness.passed !== "boolean") {
    errors.push("correctness requires commands[] and boolean passed");
  }
  if (typeof raw.reason !== "string" || !raw.reason.trim()) errors.push("reason is required");

  const proof = raw.proof || (raw.hazard_proof && !raw.baseline ? "hazard-test" : "benchmark");
  if (!PROOFS.includes(proof)) errors.push(`proof must be one of ${PROOFS.join(", ")}`);

  if (raw.status === "kept") {
    // 1. Real correctness commands
    if (!raw.correctness || raw.correctness.passed !== true || !raw.correctness.commands.length) {
      errors.push("kept batch MUST have correctness.passed === true with at least one executed command");
    } else {
      const nonEmptyCmds = raw.correctness.commands.map((c) => String(c || "").trim()).filter(Boolean);
      const realCmds = nonEmptyCmds.filter((c) => !NOOP_CMD_RE.test(c));
      if (!realCmds.length) {
        errors.push("kept batch correctness.commands cannot consist solely of no-op shell commands (true, :, echo, exit 0)");
      }
    }

    // 2. Modified files scope & disk verification
    if (!Array.isArray(raw.files_modified) || !raw.files_modified.length) {
      errors.push("kept batch MUST list at least one file in files_modified");
    } else {
      const guardLoc = raw.regression_guard && typeof raw.regression_guard.location === "string" ? raw.regression_guard.location : null;
      if (expectedBatch) {
        const disallowed = raw.files_modified.filter((f) => !isAllowedModifiedFile(f, expectedBatch, guardLoc));
        if (disallowed.length) {
          errors.push(`kept batch modified file(s) outside planned targets/tests/guards: ${disallowed.join(", ")}`);
        }
      }
      if (repo) {
        let changedCount = 0;
        let sawHashBaseline = false;
        const postSnapPath = planPath ? path.join(path.dirname(planPath), "snapshots", raw.batch_id, "post-batch.json") : null;
        const postSnap = postSnapPath && fs.existsSync(postSnapPath) ? JSON.parse(fs.readFileSync(postSnapPath, "utf8")) : null;
        const preHashes = (plan && plan.pre_hashes) || {};
        for (const rel of raw.files_modified) {
          const clean = String(rel).replace(/^\.\//, "");
          const full = path.join(repo, clean);
          const curHash = sha256File(full);
          if (!curHash) {
            errors.push(`kept batch files_modified entry "${clean}" does not exist in --repo`);
            continue;
          }
          if (postSnap && Array.isArray(postSnap.changed_files) && postSnap.changed_files.includes(clean)) {
            sawHashBaseline = true;
            changedCount += 1;
          } else if (Object.prototype.hasOwnProperty.call(preHashes, clean)) {
            sawHashBaseline = true;
            if (preHashes[clean] !== curHash) changedCount += 1;
          }
        }
        if (sawHashBaseline && changedCount === 0) {
          errors.push("kept batch files_modified show no disk changes compared to pre-batch hashes");
        }
      }
    }

    // 3. Measurement or hazard-test proof
    if (proof === "hazard-test") {
      const hp = raw.hazard_proof;
      const validHp = hp && typeof hp === "object"
        && typeof hp.command === "string" && hp.command.trim() && !NOOP_CMD_RE.test(hp.command)
        && typeof hp.before_result === "string" && hp.before_result.trim()
        && typeof hp.after_result === "string" && hp.after_result.trim();
      if (!validHp) {
        errors.push("kept batch with proof \"hazard-test\" MUST record hazard_proof { command, before_result, after_result }");
      }
    } else {
      const hasBase = raw.baseline && typeof raw.baseline.command === "string" && raw.baseline.command.trim()
        && typeof raw.baseline.metric === "string" && raw.baseline.metric.trim()
        && typeof raw.baseline.value === "string" && raw.baseline.value.trim();
      const hasAfter = raw.after && typeof raw.after.command === "string" && raw.after.command.trim()
        && typeof raw.after.metric === "string" && raw.after.metric.trim()
        && typeof raw.after.value === "string" && raw.after.value.trim()
        && typeof raw.after.delta === "string" && raw.after.delta.trim();
      if (!hasBase || !hasAfter) {
        errors.push("kept batch MUST record both baseline (command, metric, value, numeric) and after (command, metric, value, numeric, direction, delta)");
      } else {
        if (raw.baseline.command.trim() !== raw.after.command.trim()) {
          errors.push("kept batch baseline.command and after.command must match (run the same benchmark before and after)");
        }
        if (raw.baseline.metric.trim().toLowerCase() !== raw.after.metric.trim().toLowerCase()) {
          errors.push("kept batch baseline.metric and after.metric must measure the same metric");
        }
        const bNum = raw.baseline.numeric;
        const aNum = raw.after.numeric;
        const dir = raw.after.direction || raw.baseline.direction;
        if (typeof bNum !== "number" || !Number.isFinite(bNum) || typeof aNum !== "number" || !Number.isFinite(aNum)) {
          errors.push("kept benchmark batch MUST include finite numeric values in baseline.numeric and after.numeric");
        } else if (!DIRECTIONS.includes(dir)) {
          errors.push(`kept benchmark batch MUST include direction (${DIRECTIONS.join(" | ")}) on after or baseline`);
        } else {
          const improved = dir === "lower_is_better" ? aNum < bNum : aNum > bNum;
          if (!improved) {
            errors.push(`kept benchmark batch did not improve (${bNum} -> ${aNum} with direction ${dir})`);
          }
        }
      }
    }

    if (!raw.regression_guard || raw.regression_guard.added !== true) {
      warnings.push(`${raw.batch_id}: no Part 1.13 regression guard added`);
    }
  }

  if (raw.status === "reverted" && raw.files_modified && raw.files_modified.length) {
    warnings.push(`${raw.batch_id}: reverted batch lists files_modified — confirm snapshot.cjs --action restore cleaned the working tree`);
  }

  return { errors, warnings, record: errors.length ? null : { ...raw, proof } };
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
    lines.push("| Batch | Check | Files | Proof / Metric | Baseline | After | Delta | Guard |");
    lines.push("|-------|-------|-------|----------------|----------|-------|-------|-------|");
    for (const b of kept) {
      const guard = b.regression_guard && b.regression_guard.added ? (b.regression_guard.location || "yes") : "none";
      const metricCol = b.proof === "hazard-test" ? "hazard-test" : b.baseline.metric;
      const baseCol = b.proof === "hazard-test" ? b.hazard_proof.before_result : b.baseline.value;
      const afterCol = b.proof === "hazard-test" ? b.hazard_proof.after_result : b.after.value;
      const deltaCol = b.proof === "hazard-test" ? "hazard closed" : b.after.delta;
      lines.push(`| ${gate.codeSpan(b.batch_id)} | ${mdCell(b.catalogue_ids.join(", "))} | ${b.files_modified.map((f) => gate.codeSpan(f)).join(", ")} | ${mdCell(metricCol)} | ${mdCell(baseCol)} | ${mdCell(afterCol)} | **${mdCell(deltaCol)}** | ${mdCell(guard)} |`);
    }
    lines.push("");
    for (const b of kept) {
      lines.push(`### ${gate.codeSpan(b.batch_id)} (${b.catalogue_ids.join(", ")}) — ${b.finding_ids.join(", ")}`);
      if (b.proof === "hazard-test") {
        lines.push(`- **Hazard proof:** ${gate.codeSpan(b.hazard_proof.command)} — before: ${gate.escapeMd(b.hazard_proof.before_result)} -> after: ${gate.escapeMd(b.hazard_proof.after_result)}`);
      } else {
        lines.push(`- **Baseline:** ${gate.codeSpan(b.baseline.command)} -> ${gate.escapeMd(b.baseline.value)}${b.baseline.input_scale ? ` (${gate.escapeMd(b.baseline.input_scale)})` : ""}`);
        lines.push(`- **After:** ${gate.codeSpan(b.after.command)} -> ${gate.escapeMd(b.after.value)} (**${gate.escapeMd(b.after.delta)}**)`);
      }
      lines.push(`- **Correctness:** PASS (${gate.codeSpan(b.correctness.commands.join(" && "))})`);
      if (b.risk_check) lines.push(`- **Risk check:** ${gate.escapeMd(b.risk_check)}`);
      if (b.regression_guard) lines.push(`- **Regression guard (1.13):** ${b.regression_guard.added ? `added at ${gate.codeSpan(b.regression_guard.location || "suite")} — ` : "proposed — "}${gate.escapeMd(b.regression_guard.description || "")}`);
      lines.push(`- **Decision:** ${gate.escapeMd(b.reason)}`, "");
    }
  }

  const reverted = log.batches.filter((b) => b.status === "reverted");
  if (reverted.length) {
    lines.push(`## Reverted attempts (${reverted.length})`, "");
    for (const b of reverted) {
      const delta = b.after && b.after.delta ? ` (${b.after.delta})` : "";
      lines.push(`- ${gate.codeSpan(b.batch_id)} (${b.catalogue_ids.join(", ")}): ${gate.escapeMd(b.reason)}${gate.escapeMd(delta)}`);
    }
    lines.push("");
  }

  const deferred = log.batches.filter((b) => b.status === "deferred" || b.status === "superseded");
  if (deferred.length) {
    lines.push(`## Deferred / Superseded (${deferred.length})`, "");
    for (const b of deferred) lines.push(`- ${gate.codeSpan(b.batch_id)} (${b.status}, ${b.catalogue_ids.join(", ")}): ${gate.escapeMd(b.reason)}`);
    lines.push("");
  }

  return `${lines.join("\n").trim()}\n`;
}

function record(opts) {
  const planPath = path.resolve(opts.plan);
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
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
    const check = validateBatchResult(parsed, expected, { plan, repo: opts.repo ? path.resolve(opts.repo) : null, planPath });
    if (check.errors.length) {
      for (const err of check.errors) gaps.push(`${expected.batch_id}: ${err}`);
      continue;
    }
    warnings.push(...check.warnings);
    recorded.push(check.record);
  }

  const count = (s) => recorded.filter((b) => b.status === s).length;
  const log = {
    version: 2,
    plan_id: plan.plan_id || null,
    plan: planPath,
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

module.exports = { DIRECTIONS, EXIT_GAPS, PROOFS, STATUSES, main, mdCell, parseArgs, record, validateBatchResult };

if (require.main === module) process.exit(main());
