#!/usr/bin/env node
"use strict";

/**
 * Plans measured performance optimisation batches from verified audit findings (`final.json`,
 * unit-review `findings.json`, or a six-phase `findings.json` array).
 *
 * Enforces safety and leverage discipline:
 * 1. Clean working tree and matching HEAD commit (unless --allow-dirty / --allow-stale).
 * 2. Confirmed findings only by default (requires second-check `confirmed` or six-phase `confirmed`
 *    unless --include-unchecked is passed; defers conditional `holds_if` unless --include-conditional).
 * 3. Verified `critical` hazards first, then Amdahl leverage ordering:
 *    Tier 1 (Parts 14, 2, 3, 11) -> Tier 2 (Parts 10, 8, 9, 7) -> Tier 3 (Parts 4, 6, 12, 13, plus 5.8 build/compiler config)
 *    -> Tier 4 (Part 5 hardware micro-optimisations 5.1-5.7 & 5.9, opt-in via --include-tier4).
 * 4. Multi-file root-cause groups from `final.json` stay together; ungrouped findings group by `(file, impact_tier)`
 *    without mixing tiers, and all batches are sorted globally by top priority.
 *
 * Node built-ins only. Executes zero repository code and modifies zero repository files.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const classes = require("../perf-classes.cjs");
const gate = require("../diff-review/gate.cjs");
const units = require("../unit-review/merge-units.cjs");
const adviseMod = require("../advise.cjs");
const planner = require("../unit-review/plan-units.cjs");
const { findProfilePath } = require("../diff-review/build-packet.cjs");
const { gitTarget, rethrowRefused } = require("../safe-git.cjs");
const targetFiles = require("../target-files.cjs");

const APPLY_MARKER = "=== OPTIMISATION BATCH DATA ===";
const EXIT_NOTHING_TO_APPLY = 10;
const PART5_MICRO_RE = /^5\.[1-79]$/;

function parseArgs(argv) {
  const opts = {
    findings: null, repo: process.cwd(), out: null, minSeverity: "medium",
    includeUnchecked: false, includeTier4: false, includeConditional: false,
    allowDirty: false, allowStale: false,
    maxBatches: 10, batchSize: 3, profile: null, instructions: null, help: false,
  };
  const values = {
    "--findings": "findings", "--repo": "repo", "--out": "out", "--min-severity": "minSeverity",
    "--max-batches": "maxBatches", "--batch-size": "batchSize", "--profile": "profile", "--instructions": "instructions",
  };
  const flags = {
    "--include-unchecked": "includeUnchecked",
    "--include-tier4": "includeTier4",
    "--include-conditional": "includeConditional",
    "--allow-dirty": "allowDirty",
    "--allow-stale": "allowStale",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (flags[arg]) { opts[flags[arg]] = true; continue; }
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

function loadAuditInput(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(raw)) return { findings: raw, groups: [], commit: null };
  if (raw && typeof raw === "object" && Array.isArray(raw.findings)) {
    return {
      findings: raw.findings,
      groups: Array.isArray(raw.groups) ? raw.groups : [],
      commit: typeof raw.commit === "string" ? raw.commit : null,
    };
  }
  throw new Error(`${file} is not a recognised findings.json or final.json`);
}

function isPart5Micro(catalogueId) {
  return PART5_MICRO_RE.test(String(catalogueId || "").trim());
}

function effectiveTier(f) {
  const id = String(f.catalogue_id || "").trim();
  // 5.8 (Compiler and build configuration) is high-leverage config, not fragile hot-loop micro-tuning.
  if (id === "5.8" && (!f.impact_tier || f.impact_tier === "tier-4-hot-proven-micro")) {
    return "tier-3-large-percent";
  }
  return (f.check && f.check.impact_tier) || f.impact_tier || classes.tierForCatalogueId(id) || "tier-3-large-percent";
}

function tierPriority(f) {
  return classes.IMPACT_TIERS.indexOf(effectiveTier(f));
}

function applyRank(f) {
  const sev = (f.check && f.check.severity) || f.severity || "low";
  const conf = f.confidence || "medium";
  // Verified critical hazards first (e.g. OOM, event-loop starvation, lock-across-I/O),
  // then Amdahl tier, then severity, then confidence.
  const critBoost = sev === "critical" ? 10000 : 0;
  return critBoost + tierPriority(f) * 1000 + gate.SEVERITIES.indexOf(sev) * 100 + gate.CONFIDENCES.indexOf(conf) * 10;
}

function checkRepoSafety(repo, auditedCommit, opts) {
  let headCommit = null;
  let dirtyFiles = [];
  try {
    headCommit = gitTarget(repo, ["rev-parse", "HEAD"]).toString("utf8").trim() || null;
    const status = gitTarget(repo, ["status", "--porcelain=v1"]).toString("utf8").trim();
    if (status) dirtyFiles = status.split("\n").map((l) => l.slice(3).trim()).filter(Boolean);
  } catch (e) {
    rethrowRefused(e);
    return { headCommit: null, dirtyFiles: [] };
  }
  if (dirtyFiles.length && !opts.allowDirty) {
    throw new Error(`working tree has ${dirtyFiles.length} uncommitted change(s) (${dirtyFiles.slice(0, 5).join(", ")}); commit or stash them first, or pass --allow-dirty`);
  }
  if (auditedCommit && headCommit && auditedCommit !== headCommit && !opts.allowStale) {
    throw new Error(`audited commit ${auditedCommit.slice(0, 12)} differs from repository HEAD ${headCommit.slice(0, 12)}; re-audit or pass --allow-stale`);
  }
  return { headCommit, dirtyFiles };
}

function hashFileIfExists(repo, rel) {
  const full = path.join(repo, rel);
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile()) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  } catch (_) {
    return null;
  }
}

function build(opts) {
  const skillDir = path.join(__dirname, "..");
  const loaded = loadAuditInput(opts.findings);
  const all = loaded.findings;
  const repoState = checkRepoSafety(opts.repo, loaded.commit, opts);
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

    // Confirmation gate: ALWAYS require verified confirmation unless --include-unchecked is passed.
    const isSixPhaseConfirmed = f.status === "confirmed";
    if (f.check) {
      if (units.isDismissed(f)) { skipped.push({ id, title: f.title, reason: `second check: ${f.check.verdict}` }); continue; }
      if (f.check.verdict === "unclear") { skipped.push({ id, title: f.title, reason: "second check: unclear (resolve before applying)" }); continue; }
      if (f.check.verdict === "multiplier") { skipped.push({ id, title: f.title, reason: "second check: multiplier (apply via confirmed chain or after hot-path proof)" }); continue; }
      if (f.check.verdict !== "confirmed") { skipped.push({ id, title: f.title, reason: `second check verdict is ${f.check.verdict}` }); continue; }
    } else if (!isSixPhaseConfirmed && !opts.includeUnchecked) {
      skipped.push({ id, title: f.title, reason: "unchecked finding (run second check first, or pass --include-unchecked)" });
      continue;
    }

    if (f.holds_if && !opts.includeConditional) {
      skipped.push({ id, title: f.title, reason: `conditional finding (holds_if: ${f.holds_if}); verify condition or pass --include-conditional` });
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

    // Derive Part 5 hardware micro-optimisation exclusion strictly from catalogue_id (exempting 5.8 build/compiler config).
    if (isPart5Micro(f.catalogue_id) && !opts.includeTier4) {
      skipped.push({ id, title: f.title, reason: `Part 5 hardware micro-optimisation (${f.catalogue_id}): excluded by default until higher tiers and profiling confirm hotness (use --include-tier4)` });
      continue;
    }

    const tier = effectiveTier(f);
    eligible.push({ ...f, id, effective_severity: sev, impact_tier: tier });
  }

  eligible.sort((a, b) => applyRank(b) - applyRank(a) || (a.file < b.file ? -1 : 1));

  // Build candidate batches:
  // 1. Multi-file root-cause groups from final.json stay together (when >= 2 eligible findings share a group).
  // 2. Remaining findings group by (file, impact_tier) so unrelated tiers are never mixed in one batch.
  // 3. All candidate batches are sorted GLOBALLY by top finding's applyRank before applying --max-batches.
  const eligibleById = new Map(eligible.map((f) => [f.id, f]));
  const assignedIds = new Set();
  const rawBatches = [];

  for (const g of loaded.groups) {
    if (!g || !Array.isArray(g.ids)) continue;
    const members = g.ids.map((id) => eligibleById.get(id)).filter((f) => f && !assignedIds.has(f.id));
    if (members.length < 2) continue;
    members.sort((a, b) => applyRank(b) - applyRank(a) || (a.file < b.file ? -1 : 1));
    for (const m of members) assignedIds.add(m.id);
    for (let i = 0; i < members.length; i += opts.batchSize) {
      const slice = members.slice(i, i + opts.batchSize);
      const files = [...new Set(slice.map((f) => f.file))];
      rawBatches.push({
        files,
        file: files[0],
        root_cause: g.root_cause || null,
        top_rank: applyRank(slice[0]),
        top_tier: slice[0].impact_tier,
        top_severity: slice[0].effective_severity,
        catalogue_ids: [...new Set(slice.map((f) => f.catalogue_id))],
        finding_ids: slice.map((f) => f.id),
        findings: slice,
      });
    }
  }

  const byFileTier = new Map();
  for (const f of eligible) {
    if (assignedIds.has(f.id)) continue;
    const key = `${f.file}\0${f.impact_tier}`;
    if (!byFileTier.has(key)) byFileTier.set(key, []);
    byFileTier.get(key).push(f);
  }
  for (const group of byFileTier.values()) {
    group.sort((a, b) => applyRank(b) - applyRank(a));
    for (let i = 0; i < group.length; i += opts.batchSize) {
      const slice = group.slice(i, i + opts.batchSize);
      rawBatches.push({
        files: [slice[0].file],
        file: slice[0].file,
        root_cause: null,
        top_rank: applyRank(slice[0]),
        top_tier: slice[0].impact_tier,
        top_severity: slice[0].effective_severity,
        catalogue_ids: [...new Set(slice.map((f) => f.catalogue_id))],
        finding_ids: slice.map((f) => f.id),
        findings: slice,
      });
    }
  }

  // Global priority sort across ALL candidate batches!
  rawBatches.sort((a, b) => b.top_rank - a.top_rank || (a.file < b.file ? -1 : 1));

  const keptRaw = rawBatches.slice(0, opts.maxBatches);
  const overflowRaw = rawBatches.slice(opts.maxBatches);
  for (const b of overflowRaw) {
    for (const f of b.findings) {
      skipped.push({ id: f.id, title: f.title, reason: `over --max-batches limit (${opts.maxBatches})` });
    }
  }

  const batches = keptRaw.map((b, idx) => ({
    ...b,
    batch_id: `a${String(idx + 1).padStart(3, "0")}`,
  }));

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

  const planId = crypto.createHash("sha256")
    .update(`${opts.repo}\0${repoState.headCommit || ""}\0${batches.map((b) => b.finding_ids.join(",")).join("|")}`)
    .digest("hex")
    .slice(0, 12);

  const preHashes = {};
  for (const b of batches) {
    for (const f of b.files) {
      if (!(f in preHashes)) preHashes[f] = hashFileIfExists(opts.repo, f);
    }
  }

  const instrRaw = fs.readFileSync(opts.instructions || path.join(__dirname, "instructions.md"), "utf8");
  const instr = classes.withParts(instrRaw, { MARKER: APPLY_MARKER }, skillDir);

  const packetsDir = path.join(opts.out, "packets");
  fs.mkdirSync(packetsDir, { recursive: true });
  fs.mkdirSync(path.join(opts.out, "results"), { recursive: true });

  for (const b of batches) {
    const findingsJson = JSON.stringify(b.findings, null, 2);
    const fence = gate.fenceFor(findingsJson);
    const packet = [
      instr.trim(),
      APPLY_MARKER,
      `## Batch \`${b.batch_id}\``,
      `- Plan ID: \`${planId}\``,
      `- Target file(s): ${b.files.map((f) => `\`${f}\``).join(", ")}`,
      ...(b.root_cause ? [`- Shared root cause: ${b.root_cause}`] : []),
      `- Priority tier: \`${b.top_tier}\` | Top severity: \`${b.top_severity}\``,
      `- Check IDs: ${b.catalogue_ids.map((c) => `\`${c}\``).join(", ")}`,
      `- Snapshot command before editing: \`node "$SKILL_DIR/apply/snapshot.cjs" --plan "${path.join(opts.out, "apply-plan.json")}" --batch ${b.batch_id} --repo "${opts.repo}" --action save\``,
      `- Safe revert command if reverted: \`node "$SKILL_DIR/apply/snapshot.cjs" --plan "${path.join(opts.out, "apply-plan.json")}" --batch ${b.batch_id} --repo "${opts.repo}" --action restore\``,
      `- Record patch command if kept: \`node "$SKILL_DIR/apply/snapshot.cjs" --plan "${path.join(opts.out, "apply-plan.json")}" --batch ${b.batch_id} --repo "${opts.repo}" --action patch\``,
      `- Detected test/benchmark tooling: ${meas.tools.join(", ") || "none detected — create a minimal reproducible local benchmark (Part 1.2)"}`,
      ...(meas.benchFiles.length ? [`- Existing benchmark files: ${meas.benchFiles.map((f) => `\`${f}\``).join(", ")}`] : []),
      "## Performance profile",
      profileText ? `From \`${profilePath}\`:\n\n${profileText.trim()}` : "No `PERFORMANCE-PROFILE.md` found.",
      "## Findings in this batch",
      `${fence}json`,
      findingsJson,
      fence,
      gate.endMarker(APPLY_MARKER),
    ].join("\n\n");
    fs.writeFileSync(path.join(packetsDir, `${b.batch_id}.md`), `${packet}\n`, "utf8");
  }

  const plannedFindings = batches.reduce((n, b) => n + b.findings.length, 0);
  const plan = {
    version: 2,
    plan_id: planId,
    repo: opts.repo,
    head_commit: repoState.headCommit,
    audited_commit: loaded.commit,
    source_findings: path.resolve(opts.findings),
    min_severity: opts.minSeverity,
    include_unchecked: opts.includeUnchecked,
    include_tier4: opts.includeTier4,
    include_conditional: opts.includeConditional,
    profile: profilePath || null,
    measurement: meas,
    pre_hashes: preHashes,
    summary: {
      total_input: all.length,
      eligible: eligible.length,
      planned_findings: plannedFindings,
      planned_batches: batches.length,
      skipped: skipped.length,
    },
    batches: batches.map((b) => ({
      batch_id: b.batch_id,
      file: b.file,
      files: b.files,
      ...(b.root_cause ? { root_cause: b.root_cause } : {}),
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
    process.stdout.write("Usage: node plan-apply.cjs --findings <final.json|findings.json> --repo <dir> --out <dir> [--min-severity medium] [--include-unchecked] [--include-tier4] [--include-conditional] [--allow-dirty] [--allow-stale] [--max-batches 10] [--batch-size 3]\n");
    return 0;
  }
  try {
    const res = build(opts);
    if (res.exit === EXIT_NOTHING_TO_APPLY) {
      process.stderr.write(`plan-apply: 0 actionable batches (${res.plan.summary.skipped} skipped)\n`);
      return EXIT_NOTHING_TO_APPLY;
    }
    process.stdout.write(`plan-apply: wrote ${res.plan.batches.length} ordered batch packet(s) (${res.plan.summary.planned_findings} finding(s), ${res.plan.summary.skipped} skipped) to ${opts.out}\n`);
    process.stdout.write("next: run snapshot.cjs --action save before each batch, execute sequentially, save results/<batch_id>.json, run snapshot.cjs --action patch (kept) or restore (reverted), then run apply/record-apply.cjs\n");
    return 0;
  } catch (e) {
    process.stderr.write(`plan-apply: ${e.message}\n`);
    return 2;
  }
}

module.exports = { APPLY_MARKER, EXIT_NOTHING_TO_APPLY, applyRank, build, effectiveTier, isPart5Micro, main, parseArgs };

if (require.main === module) process.exit(main());
