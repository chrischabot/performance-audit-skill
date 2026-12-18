#!/usr/bin/env node
"use strict";

/**
 * Plans the fixes of an audit (`final.json`, unit-review `findings.json`, or a six-phase `findings.json` array) as a few
 * large batches that several agents work on at the same time.
 *
 * - No two batches share a file, so nobody waits for anybody. A source file and its header stay together, and so do
 *   findings with one root cause.
 * - A time limit decides how much is planned. The highest verified severity comes first, then code on a hot path of the
 *   profile, then the leverage of the check (tiers 1 to 3; tier 4 only with --include-tier4). The rest is listed as not
 *   planned.
 * - Nothing is built, tested or measured per finding. That happens once, for all batches together.
 * - Only confirmed findings are planned, unless --include-unchecked is given, and only from a clean checkout at the
 *   audited commit, unless --allow-dirty or --allow-stale is given.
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
const timeBudget = require("../lib/time-budget.cjs");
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
    values: ["--findings", "--repo", "--out", "--min-severity", "--minutes", "--parallel", "--profile"],
    lists: ["--exclude", "--done"],
    flags: ["--include-unchecked", "--include-tier4", "--include-conditional", "--allow-dirty", "--allow-stale"],
  });
  return {
    findings: args.required("--findings"),
    repo: path.resolve(args.value("--repo") ?? process.cwd()),
    out: path.resolve(args.required("--out")),
    minSeverity: args.choice("--min-severity", vocab.SEVERITIES, "high"),
    includeUnchecked: args.flag("--include-unchecked"),
    includeTier4: args.flag("--include-tier4"),
    includeConditional: args.flag("--include-conditional"),
    allowDirty: args.flag("--allow-dirty"),
    allowStale: args.flag("--allow-stale"),
    exclude: args.list("--exclude").map((p) => p.replace(/^\.\//, "").replace(/\/+$/, "")),
    done: args.list("--done"),
    minutes: args.integer("--minutes", 60, 0),
    parallel: args.integer("--parallel", 6),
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

const C_FAMILY = /\.(c|cc|cpp|cxx|m|mm|h|hh|hpp|hxx)$/i;

/**
 * What one agent must own as a whole: a file, and for the C family also the header or source of the same name, which
 * can be in another directory.
 * @param {string} file
 */
const ownerKey = (file) => (C_FAMILY.test(file) ? `c:${path.posix.basename(file).replace(C_FAMILY, "")}` : file);

/**
 * Sets of findings that cannot be split over two agents, because they touch the same files or have one root cause.
 * @param {IdentifiedFinding[]} findings
 * @param {RootCauseGroup[]} groups
 */
function inseparable(findings, groups) {
  /** @type {Map<string, string>} */
  const parent = new Map();
  /** @param {string} key @returns {string} */
  const root = (key) => {
    const up = parent.get(key);
    if (up === undefined || up === key) return key;
    const top = root(up);
    parent.set(key, top);
    return top;
  };
  const byId = new Map(findings.map((f) => [f.id, f]));
  for (const g of groups) {
    const keys = (Array.isArray(g?.ids) ? g.ids : []).flatMap((id) => byId.get(id)?.file ?? []).map(ownerKey);
    for (const key of keys.slice(1)) parent.set(root(key), root(keys[0] ?? key));
  }
  /** @type {Map<string, IdentifiedFinding[]>} */
  const sets = new Map();
  for (const f of findings) {
    const key = root(ownerKey(f.file));
    sets.set(key, [...(sets.get(key) ?? []), f]);
  }
  return [...sets.values()];
}

/**
 * Divides the findings over the agents. Whole sets go to the agent with the least work, the most important ones first,
 * until every agent has what fits into the time.
 * @param {IdentifiedFinding[]} eligible
 * @param {RootCauseGroup[]} groups
 * @param {{ parallel: number; perAgent: number; order: (a: Finding, b: Finding) => number }} limits
 */
function makeBatches(eligible, groups, { parallel, perAgent, order }) {
  /** @type {IdentifiedFinding[][]} */
  const lanes = Array.from({ length: parallel }, () => []);
  /** @type {IdentifiedFinding[]} */
  const left = [];
  const sets = inseparable(eligible, groups).map((set) => set.sort(order));
  for (const set of sets.sort(([a], [b]) => (a && b ? order(a, b) : 0))) {
    const lane = lanes.reduce((least, l) => (l.length < least.length ? l : least));
    const room = perAgent - lane.length;
    lane.push(...set.slice(0, room));
    left.push(...set.slice(room));
  }
  const batches = lanes
    .flatMap((findings) => {
      const [top] = findings.sort(order);
      return top ? [{ top, findings, files: [...new Set(findings.map((f) => f.file))] }] : [];
    })
    .sort((a, b) => order(a.top, b.top));
  return { batches, left };
}

/** The parts of a finding that the agent who fixes it needs. @param {IdentifiedFinding} f */
function forWorker(f) {
  const { id, title, catalogue_id, file, line, path: route, evidence, expected_gain, risk, fix, holds_if } = f;
  return {
    ...{ id, title, severity: f.check?.severity || f.severity, catalogue_id, file, line, function: f.function },
    ...{ path: route, evidence, expected_gain, risk, fix, holds_if, second_check: f.check?.reason },
  };
}

/**
 * What earlier runs of Apply mode did with a finding. What they left out for lack of time can be planned again.
 * @param {string[]} logs apply-log.json files
 */
function earlierDecisions(logs) {
  /** @type {Map<string, string>} */
  const decisions = new Map();
  for (const file of logs) {
    const { batches } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(batches)) throw new Error(`${file} is not an apply-log.json`);
    for (const b of batches)
      if (b.status !== "deferred")
        for (const id of b.finding_ids) decisions.set(id, b.status === "kept" ? "fixed" : b.status);
  }
  return decisions;
}

/** @param {PlanOptions} opts */
function build(opts) {
  const input = loadAuditInput(opts.findings);
  const blobs = auditedBlobs(opts.findings);
  const head = checkRepoState(opts, input.commit, blobs);
  /** @type {IdentifiedFinding[]} */
  const eligible = [];
  const earlier = earlierDecisions(opts.done);
  /** @type {Skipped} */
  const skipped = [];
  for (const f of input.findings) {
    const id = f.id || f.fingerprint || `${f.file}:${f.line}`;
    const before = earlier.get(id);
    const reason = before ? `${before} in an earlier run (--done)` : skipReason(f, opts);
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

  const budget = timeBudget.editBudget(opts.minutes);
  const { batches: packed, left } = makeBatches(eligible, input.groups, {
    parallel: opts.parallel,
    perAgent: budget.findings,
    order: byRank(isHot),
  });
  for (const f of left)
    skipped.push({ id: f.id, title: f.title, reason: `does not fit into --minutes ${opts.minutes}` });
  const batches = packed.map((b, i) => ({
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
    MINUTES: budget.minutes ? `You have about ${budget.minutes} minutes.` : "There is no time limit.",
  });
  fs.mkdirSync(path.join(opts.out, "packets"), { recursive: true });
  fs.mkdirSync(path.join(opts.out, "results"), { recursive: true });
  for (const b of batches) {
    const profileSection = profileText
      ? `From \`${profilePath}\`:\n\n${sanitize.dataBlock(profileFile.focusText(profileText, b.files))}`
      : "No `PERFORMANCE-PROFILE.md` found.";
    const findingsJson = JSON.stringify(b.findings.map(forWorker), null, 2);
    const fence = sanitize.fenceFor(findingsJson);
    const packet = [
      instructions.trim(),
      APPLY_MARKER,
      `## Batch \`${b.batchId}\``,
      [
        `- Repository: \`${opts.repo}\``,
        `- Your files: ${b.files.map(sanitize.codeSpan).join(", ")}`,
        `- Files of the other agents: \`batches[].files\` in \`${planFile}\``,
        `- Write your result to: \`${path.join(opts.out, "results", `${b.batchId}.json`)}\``,
        ...(b.changed.length
          ? [
              `- Changed since the audit: ${b.changed.map(sanitize.codeSpan).join(", ")}. The line numbers can be wrong, and the problem can be gone: read the code first`,
            ]
          : []),
      ].join("\n"),
      "## Performance profile",
      profileSection,
      `## Findings (${b.findings.length}), the most important first`,
      `${fence}json\n${findingsJson}\n${fence}`,
      vocab.endMarker(APPLY_MARKER),
    ].join("\n\n");
    fs.writeFileSync(path.join(opts.out, "packets", `${b.batchId}.md`), `${packet}\n`);
  }

  const plan = {
    version: 4,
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
    minutes: opts.minutes,
    edit_minutes: budget.minutes,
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
    "Usage: node plan-apply.cjs --findings <final.json|findings.json> --repo <dir> --out <dir> [--min-severity high] [--done <apply-log.json>]... [--include-unchecked] [--include-tier4] [--include-conditional] [--exclude <path>]... [--allow-dirty] [--allow-stale] [--minutes 60] [--parallel 6] [--profile <file>]",
  parse: parseArgs,
  run(opts) {
    const { exit, plan } = build(opts);
    if (exit === EXIT_NOTHING_TO_APPLY) {
      process.stderr.write(`plan-apply: 0 actionable batches (${plan.summary.skipped} skipped)\n`);
      return exit;
    }
    const { planned_findings: planned, skipped } = plan.summary;
    process.stdout.write(
      `plan-apply: ${planned} finding(s) in ${plan.batches.length} batch(es) with separate files, ${skipped} left out, in ${opts.out}\n${plan.edit_minutes ? `time: about ${plan.edit_minutes} min for the agents, then ${opts.minutes - plan.edit_minutes} min to build, test and measure once\n` : ""}benchmarks: ${plan.measurement.benchFiles.slice(0, 5).join(", ") || "none found: choose or write one that spends its time in this code"}\nnext: apply/snapshot.cjs --batch all --action save, then one agent for each packet, all at the same time (APPLY-OPTIMIZATIONS.md)\n`,
    );
    return exit;
  },
});

module.exports = { build, main, parseArgs };

if (require.main === module) process.exit(main());
