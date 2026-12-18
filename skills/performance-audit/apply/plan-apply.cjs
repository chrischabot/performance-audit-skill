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
 * 3. Highest verified severity first, because severity states the size of the win in this repository. Within one
 *    severity, the leverage of the check decides:
 *    Tier 1 (Parts 14, 2, 3, 11) -> Tier 2 (Parts 10, 8, 9, 7) -> Tier 3 (Parts 4, 6, 12, 13, plus 5.8 build/compiler config)
 *    -> Tier 4 (Part 5 hardware micro-optimisations 5.1-5.7 & 5.9, opt-in via --include-tier4).
 * 4. Multi-file root-cause groups from `final.json` stay together; ungrouped findings group by `(file, impact_tier)`
 *    without mixing tiers, and all batches are sorted globally by top priority.
 *
 * Node built-ins only. Executes zero repository code and modifies zero repository files.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const { findingRank } = require("../lib/finding-match.cjs");
const measurementTools = require("../lib/measurement-tools.cjs");
const profileFile = require("../lib/profile-file.cjs");
const promptTemplates = require("../lib/prompt-templates.cjs");
const repoFiles = require("../lib/repo-files.cjs");
const { gitTarget, rethrowRefused } = require("../lib/safe-git.cjs");
const sanitize = require("../lib/sanitize.cjs");
const targetFiles = require("../lib/target-files.cjs");
const vocab = require("../lib/vocabulary.cjs");

/** @typedef {import("../lib/types").Finding} Finding */
/** @typedef {import("../lib/types").IdentifiedFinding} IdentifiedFinding */
/** @typedef {{ ids: string[]; root_cause?: string }} RootCauseGroup */
/** @typedef {{ findings: Finding[]; groups: RootCauseGroup[]; commit: string | null }} AuditInput */
/** @typedef {ReturnType<typeof parseArgs>} PlanOptions */
/** @typedef {import("../lib/types").ApplyPlan["skipped"]} Skipped */

const APPLY_MARKER = "=== OPTIMISATION BATCH DATA ===";
const EXIT_NOTHING_TO_APPLY = 10;
const PART5_MICRO = /^5\.[1-79]$/;
const PROFILE_BYTES = 60000;

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: ["--findings", "--repo", "--out", "--min-severity", "--max-batches", "--batch-size", "--profile"],
    lists: ["--exclude"],
    flags: ["--include-unchecked", "--include-tier4", "--include-conditional", "--allow-dirty", "--allow-stale"],
  });
  return {
    findings: args.required("--findings"),
    repo: path.resolve(args.value("--repo") ?? process.cwd()),
    out: path.resolve(args.required("--out")),
    minSeverity: args.choice("--min-severity", vocab.SEVERITIES, "medium"),
    includeUnchecked: args.flag("--include-unchecked"),
    includeTier4: args.flag("--include-tier4"),
    includeConditional: args.flag("--include-conditional"),
    allowDirty: args.flag("--allow-dirty"),
    allowStale: args.flag("--allow-stale"),
    exclude: args.list("--exclude").map((p) => p.replace(/^\.\//, "").replace(/\/+$/, "")),
    maxBatches: args.integer("--max-batches", 10),
    batchSize: args.integer("--batch-size", 3),
    profile: args.value("--profile"),
  };
}

/**
 * @param {string} file
 * @returns {AuditInput}
 */
function loadAuditInput(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(raw)) return { findings: raw, groups: [], commit: null };
  if (!raw || !Array.isArray(raw.findings)) throw new Error(`${file} is not a recognised findings.json or final.json`);
  return {
    findings: raw.findings,
    groups: Array.isArray(raw.groups) ? raw.groups : [],
    commit: typeof raw.commit === "string" ? raw.commit : null,
  };
}

/**
 * The tier that orders a fix. Compiler and build configuration (5.8) is one safe setting, not hot-loop tuning, so it
 * is planned with tier 3 and not held back with the rest of Part 5.
 * @param {Finding} f
 */
function effectiveTier(f) {
  const tier =
    f.check?.impact_tier || f.impact_tier || vocab.tierForCatalogueId(f.catalogue_id) || "tier-3-large-percent";
  return f.catalogue_id === "5.8" && tier === "tier-4-hot-proven-micro" ? "tier-3-large-percent" : tier;
}

/**
 * Order of work: the order of the audit report, with compiler configuration ranked as tier 3.
 * @param {Finding} f
 */
const applyRank = (f) => {
  const tier = effectiveTier(f);
  return findingRank({ ...f, impact_tier: tier, ...(f.check ? { check: { ...f.check, impact_tier: tier } } : {}) });
};

/**
 * Which findings to fix first: by rank, and among equals the ones on a hot path of the profile, because the owners
 * have a benchmark or a budget there that can show the gain.
 * @param {(f: Finding) => boolean} isHot
 * @returns {(a: Finding, b: Finding) => number}
 */
const byRank = (isHot) => (a, b) =>
  vocab.SEVERITIES.indexOf(b.check?.severity || b.severity) -
    vocab.SEVERITIES.indexOf(a.check?.severity || a.severity) ||
  Number(isHot(b)) - Number(isHot(a)) ||
  applyRank(b) - applyRank(a) ||
  (a.file < b.file ? -1 : 1);

/**
 * Stops on uncommitted changes or a commit that was not audited. Returns HEAD, or null outside a git checkout.
 * @param {PlanOptions} opts
 * @param {string | null} auditedCommit
 * @param {Record<string, string> | null} auditedFiles when known, each changed file is marked, and no commit is refused
 */
function checkRepoState(opts, auditedCommit, auditedFiles) {
  let head;
  let status;
  try {
    head = gitTarget(opts.repo, ["rev-parse", "HEAD"]).toString("utf8").trim();
    status = gitTarget(opts.repo, ["status", "--porcelain=v1", "-z"]).toString("utf8");
  } catch (error) {
    rethrowRefused(error);
    return null;
  }
  const dirty = status.split("\0").filter(Boolean);
  if (dirty.length && !opts.allowDirty)
    throw new Error(
      `working tree has ${dirty.length} uncommitted change(s) (${dirty
        .slice(0, 5)
        .map((l) => l.slice(3))
        .join(", ")}); commit or stash them first, or pass --allow-dirty`,
    );
  if (auditedCommit && auditedCommit !== head && !opts.allowStale && !auditedFiles)
    throw new Error(
      `audited commit ${auditedCommit.slice(0, 12)} differs from repository HEAD ${head.slice(0, 12)}; re-audit or pass --allow-stale`,
    );
  return head;
}

/**
 * The git blob IDs of the audited files, from the baseline that final-report.cjs and merge-units.cjs write beside their
 * findings; null when there is none.
 * @param {string} findingsFile
 * @returns {Record<string, string> | null}
 */
function auditedBlobs(findingsFile) {
  const file = path.join(path.dirname(path.resolve(findingsFile)), "baseline.json");
  if (!fs.existsSync(file)) return null;
  const { files } = JSON.parse(fs.readFileSync(file, "utf8"));
  return files && typeof files === "object" && Object.keys(files).length ? files : null;
}

/**
 * Whether a file has other content than the reviewer read.
 * @param {string} repo
 * @param {string} rel
 * @param {Record<string, string> | null} blobs
 */
function changedSinceAudit(repo, rel, blobs) {
  const audited = blobs?.[rel];
  if (!audited) return false;
  const full = path.join(repo, rel);
  if (!fs.existsSync(full)) return true;
  const data = fs.readFileSync(full);
  return crypto.createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex") !== audited;
}

/**
 * Why a finding is not applied, or null when it is eligible.
 * @param {Finding} f
 * @param {PlanOptions} opts
 */
function skipReason(f, opts) {
  const excluded = opts.exclude.find(
    (p) => f.file === p || f.file.startsWith(p.endsWith("*") ? p.slice(0, -1) : `${p}/`),
  );
  if (excluded) return `left out with --exclude ${excluded}`;
  if (f.status && f.status !== "confirmed") return `status is ${f.status}`;
  if (f.check) {
    const { verdict } = f.check;
    if (verdict === "unclear") return "second check: unclear (resolve before applying)";
    if (verdict === "multiplier") return "second check: multiplier (apply via confirmed chain or after hot-path proof)";
    if (verdict !== "confirmed") return `second check: ${verdict}`;
  } else if (!f.status && !opts.includeUnchecked)
    return "unchecked finding (run second check first, or pass --include-unchecked)";
  if (f.holds_if && !opts.includeConditional)
    return `conditional finding (holds_if: ${f.holds_if}); verify condition or pass --include-conditional`;
  if (f.location_check?.status === "bad") return `unverified location (${f.location_check.reason})`;
  const severity = f.check?.severity || f.severity;
  if (vocab.SEVERITIES.indexOf(severity) < vocab.SEVERITIES.indexOf(opts.minSeverity))
    return `below --min-severity (${severity} < ${opts.minSeverity})`;
  if (PART5_MICRO.test(f.catalogue_id) && !opts.includeTier4)
    return `Part 5 hardware micro-optimisation (${f.catalogue_id}): excluded by default until higher tiers and profiling confirm hotness (use --include-tier4)`;
  return null;
}

/**
 * Groups eligible findings into batches that can be measured and reverted on their own: findings with one root cause
 * stay together, the rest share a batch only when they share a file and a tier.
 * @param {IdentifiedFinding[]} eligible
 * @param {RootCauseGroup[]} groups
 * @param {number} batchSize
 * @param {(a: Finding, b: Finding) => number} order
 */
function makeBatches(eligible, groups, batchSize, order) {
  const left = new Map(eligible.map((f) => [f.id, f]));
  /** @type {{ rootCause: string | null; findings: IdentifiedFinding[] }[]} */
  const sets = [];
  for (const g of groups) {
    const members = (Array.isArray(g?.ids) ? g.ids : []).flatMap((id) => left.get(id) ?? []);
    if (members.length < 2) continue;
    for (const m of members) left.delete(m.id);
    sets.push({ rootCause: g.root_cause || null, findings: members });
  }
  /** @type {Map<string, IdentifiedFinding[]>} */
  const byFileTier = new Map();
  for (const f of left.values()) {
    const key = `${f.file}\0${f.impact_tier}`;
    byFileTier.set(key, [...(byFileTier.get(key) ?? []), f]);
  }
  for (const findings of byFileTier.values()) sets.push({ rootCause: null, findings });

  return sets
    .flatMap(({ rootCause, findings }) => {
      const sorted = [...findings].sort(order);
      const slices = [];
      for (let i = 0; i < sorted.length; i += batchSize)
        slices.push({ rootCause, findings: sorted.slice(i, i + batchSize) });
      return slices;
    })
    .flatMap(({ rootCause, findings }) => {
      const [top] = findings;
      return top ? [{ rootCause, top, findings, files: [...new Set(findings.map((f) => f.file))] }] : [];
    })
    .sort((a, b) => order(a.top, b.top));
}

/** @param {PlanOptions} opts */
function build(opts) {
  const input = loadAuditInput(opts.findings);
  const blobs = auditedBlobs(opts.findings);
  const head = checkRepoState(opts, input.commit, blobs);
  /** @type {IdentifiedFinding[]} */
  const eligible = [];
  /** @type {Skipped} */
  const skipped = [];
  for (const f of input.findings) {
    const id = f.id || f.fingerprint || `${f.file}:${f.line}`;
    const reason = skipReason(f, opts);
    if (reason) skipped.push({ id, title: f.title, reason });
    else eligible.push({ ...f, id, impact_tier: effectiveTier(f) });
  }

  const listed = repoFiles.listFiles(opts.repo).files;
  const tools = measurementTools.detectMeasurementTools(opts.repo, listed);
  const profilePath = opts.profile || profileFile.findProfilePath(listed);
  let profileText = null;
  if (opts.profile) profileText = fs.readFileSync(path.resolve(opts.repo, opts.profile), "utf8");
  else if (profilePath)
    profileText = targetFiles.readTarget(opts.repo, profilePath, { maxBytes: PROFILE_BYTES }).text ?? null;
  const hotPaths = profileFile.parseProfile(profileText ?? "").hotPaths.flatMap((hp) => hp.paths);
  /** @param {Finding} f */
  const isHot = (f) => hotPaths.some((p) => p.test(f.file));

  const all = makeBatches(eligible, input.groups, opts.batchSize, byRank(isHot));
  for (const f of all.slice(opts.maxBatches).flatMap((b) => b.findings))
    skipped.push({ id: f.id, title: f.title, reason: `over --max-batches limit (${opts.maxBatches})` });
  const batches = all.slice(0, opts.maxBatches).map((b, i) => ({
    ...b,
    batchId: `a${String(i + 1).padStart(3, "0")}`,
    changed: b.files.filter((f) => changedSinceAudit(opts.repo, f, blobs)),
  }));

  const planId = crypto
    .createHash("sha256")
    .update(`${opts.repo}\0${head ?? ""}\0${batches.map((b) => b.findings.map((f) => f.id).join(",")).join("|")}`)
    .digest("hex")
    .slice(0, 12);

  const planFile = path.join(opts.out, "apply-plan.json");
  const instructions = promptTemplates.withParts(fs.readFileSync(path.join(__dirname, "instructions.md"), "utf8"), {
    MARKER: APPLY_MARKER,
  });
  fs.mkdirSync(path.join(opts.out, "packets"), { recursive: true });
  fs.mkdirSync(path.join(opts.out, "results"), { recursive: true });
  // One agent usually works through every batch: it reads the instructions once, and not again in each packet.
  const guide = path.join(opts.out, "INSTRUCTIONS.md");
  const profileSection = profileText
    ? `From \`${profilePath}\`:\n\n${sanitize.dataBlock(profileText)}`
    : "No `PERFORMANCE-PROFILE.md` found.";
  fs.writeFileSync(guide, `${instructions.trim()}\n\n${APPLY_MARKER}\n\n## Performance profile\n\n${profileSection}\n`);
  /** @param {string[]} files */
  const hot = (files) => profileFile.focusProfile(profileText ?? "", files).matched;
  for (const b of batches) {
    const findingsJson = JSON.stringify(b.findings, null, 2);
    const fence = sanitize.fenceFor(findingsJson);
    /** @param {string} action */
    const snapshotCommand = (action) =>
      `\`node "$SKILL_DIR/apply/snapshot.cjs" --plan "${planFile}" --batch ${b.batchId} --repo "${opts.repo}" --action ${action}\``;
    const packet = [
      `Do this batch as \`${guide}\` says. Read that file once, before your first batch: it also has the performance profile.`,
      APPLY_MARKER,
      `## Batch \`${b.batchId}\``,
      [
        `- Plan ID: \`${planId}\``,
        `- Target file(s): ${b.files.map(sanitize.codeSpan).join(", ")}`,
        ...(b.rootCause ? [`- Shared root cause: ${sanitize.singleLine(b.rootCause)}`] : []),
        `- Priority tier: \`${b.top.impact_tier}\` | Top severity: \`${b.top.check?.severity || b.top.severity}\``,
        ...(hot(b.files).length
          ? [`- Hot paths of the profile: ${hot(b.files).map(sanitize.singleLine).join("; ")}`]
          : []),
        `- Check IDs: ${[...new Set(b.findings.map((f) => f.catalogue_id))].map(sanitize.codeSpan).join(", ")}`,
        ...(b.changed.length
          ? [
              `- Changed since the audit: ${b.changed.map(sanitize.codeSpan).join(", ")}. The line numbers can be wrong, and the problem can be gone: read the code first`,
            ]
          : []),
        `- Before editing: ${snapshotCommand("save")}`,
        `- To measure: \`node "$SKILL_DIR/apply/run-bench.cjs" --plan "${planFile}" --batch ${b.batchId} --repo "${opts.repo}" --before "<old version>" --after "<new version>"\``,
        `- To revert: ${snapshotCommand("restore")}`,
        `- To keep: ${snapshotCommand("patch")}`,
        `- Detected test/benchmark tooling: ${tools.tools.join(", ") || "none: write a minimal reproducible local benchmark (Part 1.2)"}`,
        ...(tools.benchFiles.length
          ? [`- Existing benchmark files: ${tools.benchFiles.map(sanitize.codeSpan).join(", ")}`]
          : []),
      ].join("\n"),
      "## Findings in this batch",
      `${fence}json\n${findingsJson}\n${fence}`,
      vocab.endMarker(APPLY_MARKER),
    ].join("\n\n");
    fs.writeFileSync(path.join(opts.out, "packets", `${b.batchId}.md`), `${packet}\n`);
  }

  const plan = {
    version: 3,
    plan_id: planId,
    repo: opts.repo,
    head_commit: head,
    audited_commit: input.commit,
    source_findings: path.resolve(opts.findings),
    min_severity: opts.minSeverity,
    include_unchecked: opts.includeUnchecked,
    include_tier4: opts.includeTier4,
    include_conditional: opts.includeConditional,
    profile: profilePath,
    measurement: tools,
    summary: {
      total_input: input.findings.length,
      eligible: eligible.length,
      planned_findings: batches.reduce((n, b) => n + b.findings.length, 0),
      planned_batches: batches.length,
      skipped: skipped.length,
    },
    batches: batches.map((b) => ({
      batch_id: b.batchId,
      files: b.files,
      ...(b.changed.length ? { changed_since_audit: b.changed } : {}),
      ...(b.rootCause ? { root_cause: b.rootCause } : {}),
      top_tier: b.top.impact_tier,
      top_severity: b.top.check?.severity || b.top.severity,
      catalogue_ids: [...new Set(b.findings.map((f) => f.catalogue_id))],
      finding_ids: b.findings.map((f) => f.id),
      packet: `packets/${b.batchId}.md`,
    })),
    skipped,
  };
  fs.writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`);
  return { exit: batches.length ? 0 : EXIT_NOTHING_TO_APPLY, plan };
}

const main = cliMain({
  name: "plan-apply",
  usage:
    "Usage: node plan-apply.cjs --findings <final.json|findings.json> --repo <dir> --out <dir> [--min-severity medium] [--include-unchecked] [--include-tier4] [--include-conditional] [--exclude <path>]... [--allow-dirty] [--allow-stale] [--max-batches 10] [--batch-size 3] [--profile <file>]",
  parse: parseArgs,
  run(opts) {
    const { exit, plan } = build(opts);
    if (exit === EXIT_NOTHING_TO_APPLY) {
      process.stderr.write(`plan-apply: 0 actionable batches (${plan.summary.skipped} skipped)\n`);
      return exit;
    }
    process.stdout.write(
      `plan-apply: ${plan.batches.length} ordered batch packet(s) (${plan.summary.planned_findings} finding(s), ${plan.summary.skipped} skipped) in ${opts.out}\nnext: follow ${path.join(opts.out, "INSTRUCTIONS.md")} for each batch in order; finish with apply/record-apply.cjs\n`,
    );
    return exit;
  },
});

module.exports = { build, main, parseArgs };

if (require.main === module) process.exit(main());
