#!/usr/bin/env node
"use strict";

/**
 * Merges unit review replies, deduplicates findings (sameDefect), carries unchanged baseline findings,
 * writes findings.json, report.md, baseline.json, and optional SARIF, and handles the second-check loop
 * (--check-packets -> checkers -> --verdicts).
 *
 * Node built-ins only.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const agentReply = require("../lib/agent-reply.cjs");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const { codeOf } = require("../lib/errors.cjs");
const findingMatch = require("../lib/finding-match.cjs");
const findingRules = require("../lib/finding-rules.cjs");
const repoFiles = require("../lib/repo-files.cjs");
const reportFormats = require("../lib/report-formats.cjs");
const sanitize = require("../lib/sanitize.cjs");
const targetFiles = require("../lib/target-files.cjs");
const vocab = require("../lib/vocabulary.cjs");
const secondCheck = require("./second-check.cjs");

/** @typedef {import("../lib/types").Finding} Finding */
/** @typedef {import("../lib/types").Lead} Lead */
/** @typedef {import("../lib/types").OpenItem} OpenItem */
/** @typedef {import("../lib/types").Plan} Plan */
/** @typedef {import("../lib/types").PlanUnit} PlanUnit */
/** @typedef {import("../lib/types").Baseline} Baseline */
/** @typedef {import("../lib/types").UnitReport} UnitReport */
/** @typedef {ReturnType<typeof parseArgs>} Options */
/** @typedef {{ findings: Finding[]; leads: Lead[]; open: OpenItem[]; notes: string; rejected: number }} UnitReply */

const BASELINE_VERSION = 1;

const EXIT_UNITS_MISSING = 3;

const LIMITS = Object.freeze({
  resultBytes: 8 * 1024 * 1024,
  leadsPerUnit: 30,
  openPerUnit: 15,
  noteChars: 6000,
  /** Findings with a full entry. The rest get one line: nobody reads 700 entries, and findings.json has them all. */
  fullFindings: 50,
});

/** @type {readonly (keyof Finding)[]} */
const BASELINE_FIELDS = [
  "id",
  "file",
  "line",
  "function",
  "catalogue_id",
  "category",
  "impact_tier",
  "title",
  "severity",
  "confidence",
  "path",
  "evidence",
  "expected_gain",
  "risk",
  "fix",
  "profile_refs",
  "profile_conflict",
  "holds_if",
  "tracked",
  "sources",
  "first_seen",
  "check",
];

const USAGE =
  "Usage: node merge-units.cjs --plan <plan.json> --results <dir> --out <dir> [--repo <dir>] [--baseline <file>] [--sarif <file>] [--check-packets <dir> | --verdicts <dir>] [--check-severity low] [--check-instructions <file>] [--show-low high] [--model <id>] [--effort <level>]";

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: [
      "--plan",
      "--out",
      "--repo",
      "--baseline",
      "--sarif",
      "--show-low",
      "--model",
      "--effort",
      "--check-packets",
      "--verdicts",
      "--check-severity",
      "--check-instructions",
    ],
    lists: ["--results"],
  });
  const opts = {
    plan: args.required("--plan"),
    results: args.list("--results"),
    out: args.required("--out"),
    repo: args.value("--repo"),
    baseline: args.value("--baseline"),
    sarif: args.value("--sarif"),
    showLow: args.choice("--show-low", vocab.CONFIDENCES, "high"),
    model: args.value("--model"),
    effort: args.value("--effort"),
    checkPackets: args.value("--check-packets"),
    verdicts: args.value("--verdicts"),
    checkSeverity: args.choice("--check-severity", vocab.SEVERITIES, "low"),
    checkInstructions: args.value("--check-instructions"),
  };
  if (opts.checkPackets && opts.verdicts) throw new Error("--check-packets and --verdicts are two steps: give one");
  return opts;
}

/**
 * An ID that stays the same between audits while the file, the check and the title do.
 * @param {Finding} f
 * @param {Set<string>} used
 */
function stableId(f, used) {
  const base = `P-${crypto.createHash("sha256").update(`${f.file}\0${f.catalogue_id}\0${f.category}\0${f.title}`).digest("hex").slice(0, 10)}`;
  let id = base;
  for (let i = 2; used.has(id) && i < 999; i += 1) id = `${base}-${i}`;
  return id;
}

/**
 * @param {string} file
 * @param {string} what
 * @returns {unknown}
 */
function readJson(file, what) {
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`cannot read ${what} ${file} (${codeOf(e) || "not JSON"})`);
  }
  if (!agentReply.isRecord(data)) throw new Error(`${what} ${file} is not a JSON object`);
  return data;
}

/** @param {unknown} value */
const lineOrNull = (value) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);

/** @param {string} file */
const cleanFile = (file) => sanitize.cleanText(file, 400).replace(/^\.\//, "");

/**
 * The objects among the first `max` entries of a list in a reply.
 * @param {unknown} value
 * @param {number} max
 */
const records = (value, max) => (Array.isArray(value) ? value.slice(0, max).filter(agentReply.isRecord) : []);

/**
 * Returns null when the finding breaks the output contract.
 * @param {unknown} raw
 */
function readFinding(raw) {
  try {
    return findingRules.normaliseFinding(raw);
  } catch (e) {
    if (e instanceof agentReply.OutputError) return null;
    throw e;
  }
}

/**
 * @param {string} dir
 * @param {PlanUnit} unit
 * @returns {{ error: string } | ({ error?: undefined } & UnitReply)}
 */
function readUnit(dir, unit) {
  const file = [".json", ".txt", ".md"].map((ext) => path.join(dir, `${unit.id}${ext}`)).find((f) => fs.existsSync(f));
  if (!file) return { error: "no output" };
  if (fs.statSync(file).size > LIMITS.resultBytes) return { error: "output above size limit" };
  let review;
  try {
    review = agentReply.extractReview(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e instanceof agentReply.OutputError) return { error: e.message };
    throw e;
  }
  /** @type {unknown[]} */
  const raw = Array.isArray(review.findings) ? review.findings : [];
  /** @type {Finding[]} */
  const findings = [];
  for (const f of raw) {
    const clean = readFinding(f);
    if (!clean) continue;
    if (agentReply.isRecord(f) && typeof f.previous === "string" && vocab.KNOWN_ID.test(f.previous))
      clean.previous = f.previous;
    findings.push(clean);
  }
  if (raw.length && !findings.length) return { error: `every finding (${raw.length}) failed the output contract` };

  /** @type {Lead[]} */
  const leads = [];
  for (const { file: at, line, question } of records(review.leads, LIMITS.leadsPerUnit)) {
    if (typeof at !== "string" || typeof question !== "string") continue;
    leads.push({
      file: cleanFile(at),
      line: lineOrNull(line),
      question: sanitize.cleanText(question, 600),
      from: unit.id,
    });
  }
  /** @type {OpenItem[]} */
  const open = [];
  for (const { file: at, line, claim, decides, look } of records(review.open, LIMITS.openPerUnit)) {
    if (typeof claim !== "string" || typeof decides !== "string") continue;
    open.push({
      file: typeof at === "string" ? cleanFile(at) : "",
      line: lineOrNull(line),
      claim: sanitize.cleanText(claim, 600),
      decides: sanitize.cleanText(decides, 600),
      look: typeof look === "string" ? sanitize.cleanText(look, 400) : "",
      from: unit.id,
    });
  }
  return {
    findings,
    leads,
    open,
    notes: typeof review.notes === "string" ? sanitize.cleanText(review.notes, LIMITS.noteChars) : "",
    rejected: raw.length - findings.length,
  };
}

/**
 * @param {unknown} value
 * @returns {value is import("../lib/types").Verdict}
 */
const isVerdict = (value) => agentReply.isRecord(value) && typeof value.verdict === "string";

/**
 * The baseline findings of the units that did not change since the baseline.
 * A finding that names no file belongs to no unit, so it counts as rejected.
 * @param {Baseline} baseline
 * @param {PlanUnit[]} units
 */
function carryFindings(baseline, units) {
  const unitOf = new Map(units.flatMap((u) => u.files.map((f) => [f, u.id])));
  /** @type {Map<string, Finding[]>} */
  const byUnit = new Map(units.map((u) => [u.id, []]));
  let rejected = 0;
  /** @type {unknown[]} */
  const listed = units.length && Array.isArray(baseline.findings) ? baseline.findings : [];
  for (const raw of listed) {
    if (!agentReply.isRecord(raw) || typeof raw.file !== "string") {
      rejected += 1;
      continue;
    }
    const unit = unitOf.get(raw.file);
    if (!unit) continue;
    const clean = readFinding(raw);
    if (!clean) {
      rejected += 1;
      continue;
    }
    if (typeof raw.id === "string" && vocab.KNOWN_ID.test(raw.id)) clean.id = raw.id;
    if (isVerdict(raw.check)) clean.check = raw.check;
    byUnit.get(unit)?.push({
      ...clean,
      unit,
      carried: true,
      first_seen: typeof raw.first_seen === "string" && raw.first_seen ? raw.first_seen : baseline.commit || null,
    });
  }
  return { byUnit, rejected };
}

/**
 * Adds a finding of a fresh review, or joins it with the same defect that is already there.
 * @param {Finding[]} findings
 * @param {import("../lib/types").DefectIndex<Finding>} index the same findings, by file
 * @param {Finding} f
 * @param {{ unit: string; commit: string | null }} source
 */
function addFinding(findings, index, f, { unit, commit }) {
  const twin = index.find(f);
  if (!twin) {
    const added = { ...f, unit, first_seen: commit || null };
    findings.push(added);
    index.add(added);
    return;
  }
  if (findingMatch.findingRank(f) <= findingMatch.findingRank(twin) && !twin.carried) {
    twin.also = [...(twin.also || []), f.title];
    return;
  }
  findingMatch.replaceFinding(twin, {
    ...f,
    ...(twin.id ? { id: twin.id } : {}),
    unit,
    first_seen: twin.first_seen ?? null,
    also: [...(twin.also || []), twin.title],
  });
}

/**
 * Gives each finding an ID, and keeps the ID of the last audit where one is known.
 * @param {Finding[]} findings
 */
function assignIds(findings) {
  /** @type {Set<string>} */
  const used = new Set();
  return findings.map((f) => {
    const kept = [f.id, f.previous].find((id) => id && vocab.KNOWN_ID.test(id) && !used.has(id));
    const id = kept ?? stableId(f, used);
    used.add(id);
    return Object.assign(f, { id });
  });
}

/**
 * @param {UnitReport} data
 * @param {import("../lib/types").Confidence} showLow lowest confidence at which a low finding gets a full entry
 */
function renderReport(data, showLow) {
  const lines = ["# Performance unit review report", ""];
  const u = data.summary.units;
  lines.push(`- **Commit:** \`${data.commit || "unknown"}\``);
  lines.push(`- **Scope:** ${repoFiles.scopeText(data.scope, (s) => `\`${s}\``)}`);
  const links = targetFiles.linkReport(data.symlinks);
  if (links) lines.push(`- **Symbolic links:** ${links}`);
  lines.push(
    `- **Units:** ${u.reviewed}/${u.total} reviewed${u.carried ? ` (${u.carried} carried from baseline)` : ""}${u.missing ? ` — **INCOMPLETE (${u.missing} not reviewed)**` : ""}`,
  );
  if (data.model) lines.push(`- **Model:** \`${data.model}\`${data.effort ? ` (effort \`${data.effort}\`)` : ""}`);
  const sc = data.summary.second_check;
  if (sc) {
    lines.push(
      `- **Second check:** ${sc.checked} checked (${sc.confirmed} confirmed, ${sc.multiplier} multipliers, ${sc.refuted} refuted, ${sc.negligible} negligible, ${sc.unclear} unclear${sc.missing ? `, ${sc.missing} missing` : ""})`,
    );
  }
  if (data.summary.rejected_findings) {
    lines.push(
      `- **Gap:** ${data.summary.rejected_findings} raw finding(s) failed the output schema and were dropped during merge.`,
    );
  }
  if (data.summary.rejected_baseline_findings) {
    lines.push(
      `- **Gap:** ${data.summary.rejected_baseline_findings} baseline finding(s) failed the output schema and were not carried over.`,
    );
  }
  for (const g of repoFiles.checkoutGaps(data.checkout)) lines.push(`- **Gap:** ${g}`);
  if (data.checkout?.shallow) lines.push(`- **Note:** ${repoFiles.SHALLOW_NOTE}`);
  lines.push("");

  const active = data.findings.filter((f) => !findingMatch.isDismissed(f) && !findingMatch.isMultiplier(f));
  const multipliers = data.findings.filter(findingMatch.isMultiplier);
  const dismissed = data.findings.filter(findingMatch.isDismissed);

  lines.push(`## Findings (${active.length})`, "");
  if (!active.length) lines.push("No active performance findings.", "");
  for (const [i, f] of active.entries()) {
    const sev = findingRules.effectiveSeverity(f);
    const tier = f.check?.impact_tier || f.impact_tier;
    if (i === LIMITS.fullFindings)
      lines.push(
        `The other ${active.length - i} findings, in the same order, with their details in \`findings.json\`:`,
        "",
      );
    if (i >= LIMITS.fullFindings) {
      lines.push(
        `- ${sanitize.codeSpan(f.id)} (${sev}, [${f.catalogue_id}]) ${sanitize.codeSpan(`${f.file}:${f.line}`)} — ${sanitize.escapeMd(f.title)}`,
      );
      continue;
    }
    if (sev === "low" && vocab.CONFIDENCES.indexOf(f.confidence) < vocab.CONFIDENCES.indexOf(showLow)) {
      lines.push(
        `- ${sanitize.codeSpan(f.id)} (low/${f.confidence}, [${f.catalogue_id}]) ${sanitize.codeSpan(`${f.file}:${f.line}`)} — ${sanitize.escapeMd(f.title)}`,
      );
      continue;
    }
    lines.push(
      `### ${sanitize.codeSpan(f.id)} [${sev.toUpperCase()} | ${tier}] [${f.catalogue_id}] ${sanitize.escapeMd(f.title)}`,
    );
    lines.push(
      `- **Where:** ${sanitize.codeSpan(`${f.file}:${f.line}`)}${f.function ? ` (${sanitize.codeSpan(f.function)})` : ""} (unit ${sanitize.codeSpan(f.unit)})`,
    );
    lines.push(
      `- **What:** Check ${sanitize.codeSpan(f.catalogue_id)} (${sanitize.codeSpan(f.category)}) — confidence ${sanitize.codeSpan(f.confidence)}`,
    );
    if (f.path) lines.push(`- **Path:** ${sanitize.escapeMd(f.path)}`);
    lines.push(`- **Evidence:** ${sanitize.escapeMd(f.evidence)}`);
    lines.push(`- **Expected gain:** ${sanitize.escapeMd(f.expected_gain)}`);
    lines.push(`- **Risk:** ${sanitize.escapeMd(f.risk)}`);
    if (f.fix) lines.push(`- **Fix:** ${sanitize.escapeMd(f.fix)}`);
    if (f.holds_if) lines.push(`- **Holds if:** ${sanitize.escapeMd(f.holds_if)}`);
    if (f.check)
      lines.push(
        `- **Second check:** \`${f.check.verdict}\` — ${sanitize.escapeMd(f.check.reason)}${f.check.evidence ? ` (\`${f.check.evidence}\`)` : ""}`,
      );
    lines.push("");
  }

  if (multipliers.length) {
    lines.push(`## Multipliers (${multipliers.length})`, "");
    for (const f of multipliers) {
      lines.push(
        `- \`${f.id}\` ([${f.catalogue_id}]) \`${f.file}:${f.line}\` — **${sanitize.escapeMd(f.title)}** | Needs: ${sanitize.escapeMd(f.check?.would_need || "hot caller")} | Gives: ${sanitize.escapeMd(f.check?.would_give || f.expected_gain)}`,
      );
    }
    lines.push("");
  }

  if (dismissed.length) {
    lines.push(`## Refuted and negligible (${dismissed.length})`, "");
    for (const f of dismissed) {
      lines.push(
        `- \`${f.id}\` (${f.check?.verdict}, [${f.catalogue_id}]) \`${f.file}:${f.line}\` — ${sanitize.escapeMd(f.title)}: ${sanitize.escapeMd(f.check?.reason)}`,
      );
    }
    lines.push("");
  }

  if (data.missing_units.length) {
    lines.push("## Not reviewed", "");
    for (const m of data.missing_units) lines.push(`- \`${m.unit}\`: ${m.error}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

/** @param {Options} opts */
function merge(opts) {
  const plan = /** @type {Plan} */ (readJson(opts.plan, "plan"));
  if (!Array.isArray(plan.units)) throw new Error("plan.json missing units array");
  const baselinePath =
    opts.baseline || (plan.baseline_path && fs.existsSync(plan.baseline_path) ? plan.baseline_path : null);
  const baseline = baselinePath ? /** @type {Baseline} */ (readJson(baselinePath, "baseline")) : null;
  const carriedUnits = plan.units.filter((u) => !u.packet && u.current);
  if (carriedUnits.length && !baseline) {
    throw new Error(
      "plan has carried (--stale-only) units but no baseline could be loaded; pass --baseline <baseline.json>",
    );
  }
  if (plan.units.some((u) => u.packet) && !opts.results.length)
    throw new Error("--results is required when plan has packets");

  const carried = baseline ? carryFindings(baseline, carriedUnits) : null;
  /** @type {Finding[]} */
  const merged = [];
  /** @type {import("../lib/types").DefectIndex<Finding>} */
  const index = findingMatch.defectIndex();
  /** @type {Lead[]} */
  const leads = [];
  /** @type {OpenItem[]} */
  const open = [];
  /** @type {UnitReport["notes"]} */
  const notes = [];
  /** @type {UnitReport["missing_units"]} */
  const missingUnits = [];
  /** @type {Baseline["files"]} */
  const reviewedFiles = {};
  let rejectedFindings = 0;

  for (const unit of plan.units) {
    const kept = carried?.byUnit.get(unit.id);
    if (kept) {
      for (const f of kept) {
        merged.push(f);
        index.add(f);
      }
      Object.assign(reviewedFiles, unit.blobs);
      continue;
    }
    let reviewed = false;
    let lastError = "no output";
    for (const dir of opts.results) {
      const res = readUnit(dir, unit);
      if (res.error !== undefined) {
        lastError = res.error;
        continue;
      }
      reviewed = true;
      rejectedFindings += res.rejected;
      for (const f of res.findings) addFinding(merged, index, f, { unit: unit.id, commit: plan.commit });
      leads.push(...res.leads);
      open.push(...res.open);
      if (res.notes) notes.push({ unit: unit.id, text: res.notes });
    }
    if (reviewed) Object.assign(reviewedFiles, unit.blobs);
    else missingUnits.push({ unit: unit.id, error: lastError });
  }

  const findings = assignIds(merged);
  const sortFindings = () =>
    findings.sort((a, b) => findingMatch.findingRank(b) - findingMatch.findingRank(a) || (a.file < b.file ? -1 : 1));
  sortFindings();
  if (opts.repo) {
    const locate = findingRules.locationChecker(opts.repo);
    for (const f of findings) f.location_check = locate(f);
  }

  let verdictCounts = null;
  let checkPacketsWritten = 0;
  if (opts.checkPackets) {
    checkPacketsWritten = secondCheck.writeCheckPackets(opts.checkPackets, findings, {
      instructions: opts.checkInstructions,
      plan,
      severity: opts.checkSeverity,
      repo: opts.repo,
    });
  } else if (opts.verdicts) {
    verdictCounts = secondCheck.applyVerdicts(opts.verdicts, findings, opts.checkSeverity);
    sortFindings();
  }

  /** @type {UnitReport} */
  const data = {
    version: BASELINE_VERSION,
    skill_version: plan.skill_version,
    commit: plan.commit,
    scope: plan.scope,
    model: opts.model,
    effort: opts.effort,
    profile: plan.profile,
    org_context: plan.org_context,
    symlinks: plan.symlinks,
    ...(plan.checkout ? { checkout: plan.checkout } : {}),
    summary: {
      units: {
        total: plan.units.length,
        reviewed: plan.units.length - missingUnits.length,
        carried: carriedUnits.length,
        missing: missingUnits.length,
      },
      findings: findings.length,
      rejected_findings: rejectedFindings,
      rejected_baseline_findings: carried?.rejected ?? 0,
      leads: leads.length,
      open: open.length,
      ...(verdictCounts ? { second_check: verdictCounts } : {}),
    },
    findings,
    leads,
    open,
    notes,
    missing_units: missingUnits,
  };
  const baselineOut = {
    version: BASELINE_VERSION,
    skill_version: plan.skill_version,
    commit: plan.commit,
    scope: plan.scope,
    profile: plan.profile,
    org_context: plan.org_context,
    files: reviewedFiles,
    findings: findings.map((f) =>
      Object.fromEntries(BASELINE_FIELDS.filter((k) => f[k] !== undefined).map((k) => [k, f[k]])),
    ),
  };

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "findings.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "report.md"), renderReport(data, opts.showLow), "utf8");
  fs.writeFileSync(path.join(outDir, "baseline.json"), `${JSON.stringify(baselineOut, null, 2)}\n`, "utf8");
  if (opts.sarif) {
    const sarif = reportFormats.toSarif(findings.filter((f) => !findingMatch.isDismissed(f)));
    fs.mkdirSync(path.dirname(path.resolve(opts.sarif)), { recursive: true });
    fs.writeFileSync(opts.sarif, `${JSON.stringify(sarif, null, 2)}\n`, "utf8");
  }
  return { exit: missingUnits.length ? EXIT_UNITS_MISSING : 0, data, checkPacketsWritten };
}

/** @param {Options} opts */
function run(opts) {
  const { data, exit, checkPacketsWritten } = merge(opts);
  const status = exit === EXIT_UNITS_MISSING ? `INCOMPLETE (${data.summary.units.missing} units missing)` : "complete";
  process.stdout.write(
    `merge-units: ${data.findings.length} findings, ${data.leads.length} leads, ${data.open.length} open — ${status}\n`,
  );
  if (opts.checkPackets)
    process.stdout.write(
      `next: run ${checkPacketsWritten} second-check agent(s) on ${opts.checkPackets}, then re-run merge-units.cjs with --verdicts\n`,
    );
  else if (!opts.verdicts && data.findings.length)
    process.stdout.write("next: run merge-units.cjs with --check-packets <dir> --check-severity low\n");
  else if (exit === 0) process.stdout.write("next: run cross-unit.cjs for round 1 cross-unit pass\n");
  return exit;
}

const main = cliMain({ name: "merge-units", usage: USAGE, parse: parseArgs, run });

module.exports = { BASELINE_FIELDS, BASELINE_VERSION, main, merge, parseArgs };

if (require.main === module) process.exit(main());
