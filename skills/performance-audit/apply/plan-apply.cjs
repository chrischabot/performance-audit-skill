#!/usr/bin/env node
"use strict";

/**
 * Plans measured performance optimisation batches from verified audit findings (`final.json`,
 * unit-review `findings.json`, or a six-phase `findings.json` array).
 *
 * Enforces the two governing principles of the Performance and Efficiency Audit Catalogue:
 * 1. Measurement before and after every batch (attaches Part 1 commands and PERFORMANCE-PROFILE.md).
 * 2. Strict Amdahl leverage ordering:
 *      Tier 1 (Parts 14, 2, 3, 11) -> Tier 2 (Parts 10, 8, 9, 7) -> Tier 3 (Parts 4, 6, 12, 13) -> Tier 4 (Part 5, opt-in only via --include-tier4).
 *
 * Groups findings touching the same file into coherent batches (up to --batch-size) while isolating
 * unrelated files into separate batches so every benchmark delta is cleanly attributable.
 *
 * Node built-ins only. Executes zero repository code and modifies zero repository files.
 */

const fs = require("fs");
const path = require("path");
const classes = require("../perf-classes.cjs");
const gate = require("../diff-review/gate.cjs");
const units = require("../unit-review/merge-units.cjs");
const adviseMod = require("../advise.cjs");
const planner = require("../unit-review/plan-units.cjs");
const { findProfilePath } = require("../diff-review/build-packet.cjs");
const targetFiles = require("../target-files.cjs");

const APPLY_MARKER = "=== OPTIMISATION BATCH DATA ===";
const EXIT_NOTHING_TO_APPLY = 10;

function parseArgs(argv) {
  const opts = {
    findings: null, repo: process.cwd(), out: null, minSeverity: "medium",
    includeUnchecked: false, includeTier4: false, maxBatches: 10, batchSize: 3,
    profile: null, instructions: null, help: false,
  };
  const values = {
    "--findings": "findings", "--repo": "repo", "--out": "out", "--min-severity": "minSeverity",
    "--max-batches": "maxBatches", "--batch-size": "batchSize", "--profile": "profile", "--instructions": "instructions",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (arg === "--include-unchecked") { opts.includeUnchecked = true; continue; }
    if (arg === "--include-tier4") { opts.includeTier4 = true; continue; }
    if (!values[arg]) throw new Error(`unknown argument ${arg}`);
    if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
    opts[values[arg]] = argv[++i];
  }
  if (!opts.findings) throw new Error("--findings is required");
  if (!opts.out) throw new Error("--out is required");
  if (!gate.SEVERITIES.includes(opts.minSeverity)) throw new Error(`--min-severity: one of ${gate.SEVERITIES.join(", ")}`);
  for (const k of ["maxBatches", "batchSize"]) {
    const n = Number(opts[k]);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be a positive integer`);
    opts[k] = n;
  }
  opts.repo = path.resolve(opts.repo);
  opts.out = path.resolve(opts.out);
  return opts;
}

function loadFindings(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray(raw.findings)) return raw.findings;
  throw new Error(`${file} is not a recognised findings.json or final.json`);
}

function tierPriority(f) {
  const tier = f.impact_tier || classes.tierForCatalogueId(f.catalogue_id) || "tier-3-large-percent";
  // IMPACT_TIERS is ascending (tier-4 = 0 .. tier-1 = 3)
  return classes.IMPACT_TIERS.indexOf(tier);
}

function applyRank(f) {
  const sev = (f.check && f.check.severity) || f.severity || "low";
  const conf = f.confidence || "medium";
  // Tier first (Amdahl order of magnitude), then severity, then confidence.
  return tierPriority(f) * 1000 + gate.SEVERITIES.indexOf(sev) * 100 + gate.CONFIDENCES.indexOf(conf) * 10;
}

function build(opts) {
  const skillDir = path.join(__dirname, "..");
  const all = loadFindings(opts.findings);
  const minSevIdx = gate.SEVERITIES.indexOf(opts.minSeverity);

  const eligible = [];
  const skipped = [];

  for (const f of all) {
    const id = f.id || f.fingerprint || `${f.file}:${f.line}`;
    // Six-phase non-confirmed records
    if (f.status && f.status !== "confirmed") {
      skipped.push({ id, title: f.title, reason: `status is ${f.status}` });
      continue;
    }
    // Unit-review second-check verdicts
    if (f.check) {
      if (units.isDismissed(f)) { skipped.push({ id, title: f.title, reason: `second check: ${f.check.verdict}` }); continue; }
      if (f.check.verdict === "unclear") { skipped.push({ id, title: f.title, reason: "second check: unclear (resolve before applying)" }); continue; }
      if (f.check.verdict === "multiplier") { skipped.push({ id, title: f.title, reason: "second check: multiplier (apply via confirmed chain or after hot-path proof)" }); continue; }
    } else if (!opts.includeUnchecked && all.some((x) => Boolean(x.check))) {
      skipped.push({ id, title: f.title, reason: "unchecked finding (pass --include-unchecked to allow)" });
      continue;
    }
    if (f.location_check && f.location_check.status === "bad") {
      skipped.push({ id, title: f.title, reason: `unverified location (${f.location_check.reason})` });
      continue;
    }
    const sev = (f.check && f.check.severity) || f.severity;
    if (!gate.SEVERITIES.includes(sev) || gate.SEVERITIES.indexOf(sev) < minSevIdx) {
      skipped.push({ id, title: f.title, reason: `below --min-severity (${sev} < ${opts.minSeverity})` });
      continue;
    }
    const tier = f.impact_tier || classes.tierForCatalogueId(f.catalogue_id);
    if (tier === "tier-4-hot-proven-micro" && !opts.includeTier4) {
      skipped.push({ id, title: f.title, reason: "Tier 4 (Part 5 hardware micro-optimisation): excluded by default until higher tiers and profiling confirm hotness (use --include-tier4)" });
      continue;
    }
    eligible.push({ ...f, id, effective_severity: sev, impact_tier: tier });
  }

  eligible.sort((a, b) => applyRank(b) - applyRank(a) || (a.file < b.file ? -1 : 1));

  // Group findings on the same file into coherent batches (up to batchSize) without merging unrelated files.
  const byFile = new Map();
  const fileOrder = [];
  for (const f of eligible) {
    if (!byFile.has(f.file)) { byFile.set(f.file, []); fileOrder.push(f.file); }
    byFile.get(f.file).push(f);
  }
  const batches = [];
  for (const file of fileOrder) {
    const group = byFile.get(file);
    for (let i = 0; i < group.length; i += opts.batchSize) {
      if (batches.length >= opts.maxBatches) break;
      const slice = group.slice(i, i + opts.batchSize);
      const id = `a${String(batches.length + 1).padStart(3, "0")}`;
      batches.push({
        batch_id: id,
        file,
        top_tier: slice[0].impact_tier,
        top_severity: slice[0].effective_severity,
        catalogue_ids: [...new Set(slice.map((f) => f.catalogue_id))],
        finding_ids: slice.map((f) => f.id),
        findings: slice,
      });
    }
    if (batches.length >= opts.maxBatches) break;
  }

  const allListed = planner.listFiles(opts.repo).files;
  const meas = adviseMod.detectMeasurementTools(opts.repo, allListed);
  const profilePath = opts.profile || findProfilePath(allListed);
  let profileText = null;
  if (profilePath) {
    const read = opts.profile
      ? { text: fs.readFileSync(path.resolve(opts.repo, profilePath), "utf8") }
      : targetFiles.readTarget(opts.repo, profilePath, { maxBytes: 60000 });
    if (read.text !== undefined) profileText = read.text;
  }

  const instrRaw = fs.readFileSync(opts.instructions || path.join(__dirname, "instructions.md"), "utf8");
  const instr = classes.withParts(instrRaw, { MARKER: APPLY_MARKER }, skillDir);

  const packetsDir = path.join(opts.out, "packets");
  fs.mkdirSync(packetsDir, { recursive: true });
  fs.mkdirSync(path.join(opts.out, "results"), { recursive: true });

  for (const b of batches) {
    const packet = [
      instr.trim(),
      APPLY_MARKER,
      `## Batch \`${b.batch_id}\``,
      `- Target file: \`${b.file}\``,
      `- Priority tier: \`${b.top_tier}\` | Top severity: \`${b.top_severity}\``,
      `- Catalogue entries: ${b.catalogue_ids.map((c) => `\`${c}\``).join(", ")}`,
      `- Detected test/benchmark tooling: ${meas.tools.join(", ") || "none detected — create a minimal reproducible local benchmark (Part 1.2)"}`,
      ...(meas.benchFiles.length ? [`- Existing benchmark files: ${meas.benchFiles.map((f) => `\`${f}\``).join(", ")}`] : []),
      "## Performance profile",
      profileText ? `From \`${profilePath}\`:\n\n${profileText.trim()}` : "No `PERFORMANCE-PROFILE.md` found.",
      "## Findings in this batch",
      "```json",
      JSON.stringify(b.findings, null, 2),
      "```",
    ].join("\n\n");
    fs.writeFileSync(path.join(packetsDir, `${b.batch_id}.md`), `${packet}\n`, "utf8");
  }

  const plan = {
    version: 1,
    repo: opts.repo,
    source_findings: path.resolve(opts.findings),
    min_severity: opts.minSeverity,
    include_tier4: opts.includeTier4,
    profile: profilePath || null,
    measurement: meas,
    summary: { total_input: all.length, eligible: eligible.length, planned_batches: batches.length, skipped: skipped.length },
    batches: batches.map((b) => ({
      batch_id: b.batch_id,
      file: b.file,
      top_tier: b.top_tier,
      top_severity: b.top_severity,
      catalogue_ids: b.catalogue_ids,
      finding_ids: b.finding_ids,
      packet: `packets/${b.batch_id}.md`,
    })),
    skipped,
  };
  fs.writeFileSync(path.join(opts.out, "apply-plan.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  return { exit: batches.length ? 0 : EXIT_NOTHING_TO_APPLY, plan };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`plan-apply: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node plan-apply.cjs --findings <final.json|findings.json> --repo <dir> --out <dir> [--min-severity medium] [--include-unchecked] [--include-tier4] [--max-batches 10] [--batch-size 3]\n");
    return 0;
  }
  try {
    const res = build(opts);
    if (res.exit === EXIT_NOTHING_TO_APPLY) {
      process.stderr.write(`plan-apply: 0 actionable batches (${res.plan.summary.skipped} skipped)\n`);
      return EXIT_NOTHING_TO_APPLY;
    }
    process.stdout.write(`plan-apply: wrote ${res.plan.batches.length} ordered batch packet(s) (${res.plan.summary.eligible} eligible, ${res.plan.summary.skipped} skipped) to ${opts.out}\n`);
    process.stdout.write("next: establish Part 1 baseline, execute batches sequentially (one at a time), save results to results/<batch_id>.json, then run apply/record-apply.cjs\n");
    return 0;
  } catch (e) {
    process.stderr.write(`plan-apply: ${e.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main());

module.exports = { APPLY_MARKER, EXIT_NOTHING_TO_APPLY, applyRank, build, main, parseArgs };
