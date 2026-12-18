"use strict";

/** The second-check loop: groups findings into packets for a skeptic and applies its verdicts. */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const findingRules = require("../lib/finding-rules.cjs");
const profileFile = require("../lib/profile-file.cjs");
const promptTemplates = require("../lib/prompt-templates.cjs");
const repoFiles = require("../lib/repo-files.cjs");
const sanitize = require("../lib/sanitize.cjs");
const targetFiles = require("../lib/target-files.cjs");
const vocab = require("../lib/vocabulary.cjs");

/** @typedef {import("../lib/types").IdentifiedFinding} IdentifiedFinding */
/** @typedef {import("../lib/types").Severity} Severity */
/** @typedef {import("../lib/types").SecondCheckCounts} SecondCheckCounts */
/** @typedef {{ name: string; findings: IdentifiedFinding[] }} CheckGroup */

/**
 * What a check packet says about the audit.
 * @typedef {Partial<Pick<import("../lib/types").Plan, "scope" | "profile" | "symlinks">>} CheckContext
 */

const LIMITS = Object.freeze({ checkFindings: 10, profileBytes: 60000 });

/** @type {readonly (keyof IdentifiedFinding)[]} */
const CHECK_FIELDS = [
  "title",
  "severity",
  "confidence",
  "catalogue_id",
  "impact_tier",
  "category",
  "file",
  "line",
  "function",
  "path",
  "evidence",
  "expected_gain",
  "risk",
  "profile_conflict",
  "holds_if",
];

const CHECK_VERDICTS = /** @type {const} */ (["confirmed", "multiplier", "refuted", "negligible", "unclear"]);

/** @type {import("../lib/finding-rules.cjs").VerdictSpec} */
const READ_CHECK = Object.freeze({
  verdicts: CHECK_VERDICTS,
  fields: ["hotness", "scale_bound", "existing_mitigation", "fix_risk", "would_need", "would_give"],
  dominantCost: ["major", "moderate", "minor", "negligible"],
});

/**
 * @param {IdentifiedFinding[]} findings
 * @param {Severity} severity lowest severity to check
 */
function checkGroups(findings, severity) {
  const minIdx = vocab.SEVERITIES.indexOf(severity);
  const items = findings.filter((f) => !f.check && vocab.SEVERITIES.indexOf(f.severity) >= minIdx);
  /** @type {CheckGroup[]} */
  const groups = [];
  for (let i = 0; i < items.length; i += LIMITS.checkFindings) {
    groups.push({
      name: `check-${String(groups.length + 1).padStart(3, "0")}`,
      findings: items.slice(i, i + LIMITS.checkFindings),
    });
  }
  return groups;
}

/**
 * @param {CheckContext} plan
 * @param {string | null} repo
 * @param {string[]} files
 */
function checkProfile(plan, repo, files) {
  const prof = plan.profile;
  if (typeof prof?.path !== "string") return "The repository has no `PERFORMANCE-PROFILE.md` file.";
  /** @type {string | undefined} */
  let text;
  if (path.isAbsolute(prof.path)) {
    // A profile outside the repository was named with --profile. The checkers cannot open it, so it must be in the packet.
    if (fs.existsSync(prof.path)) text = fs.readFileSync(prof.path, "utf8").slice(0, LIMITS.profileBytes);
  } else if (repo)
    text = targetFiles.readTarget(repo, prof.path, {
      maxBytes: LIMITS.profileBytes,
      acceptLinks: targetFiles.linksAccepted(plan),
    }).text;
  if (text !== undefined && crypto.createHash("sha256").update(text).digest("hex") === prof.sha256)
    return `The performance profile of the repository is \`${prof.path}\`:\n\n${sanitize.dataBlock(profileFile.focusText(text, files))}`;
  return `The performance profile of the repository is \`${prof.path}\`. Read it before deciding.`;
}

/**
 * @param {string} instructions
 * @param {CheckContext} plan
 * @param {CheckGroup} group
 * @param {string | null} repo
 */
function renderCheckPacket(instructions, plan, group, repo) {
  const rows = group.findings.map((f) => ({
    id: f.id,
    ...Object.fromEntries(CHECK_FIELDS.filter((k) => f[k] !== undefined && f[k] !== "").map((k) => [k, f[k]])),
  }));
  const rowsJson = JSON.stringify(rows, null, 1);
  const fence = sanitize.fenceFor(rowsJson);
  const { include, exclude } = repoFiles.scopeParts(Array.isArray(plan.scope) ? plan.scope : []);
  const scope = `${include.length ? include.join(", ") : "this repository"}${exclude.length ? ` except ${exclude.join(", ")}` : ""}`;
  return `${promptTemplates.withParts(instructions.trim(), { MARKER: vocab.CHECK_MARKER }, path.join(__dirname, ".."))}\n\n${vocab.CHECK_MARKER}\n\nThe audit read ${scope}.\n\n${fence}json\n${rowsJson}\n${fence}\n\n${checkProfile(
    plan,
    repo,
    group.findings.map((f) => f.file),
  )}\n\n${vocab.endMarker(vocab.CHECK_MARKER)}\n\nCheck the performance findings now. Reply with the JSON object only.\n`;
}

/**
 * Writes one packet for each group of findings that has no verdict yet, and returns how many it wrote.
 * @param {string} dir
 * @param {IdentifiedFinding[]} findings
 * @param {{ instructions?: string | null; plan: CheckContext; severity: Severity; repo: string | null }} options
 */
function writeCheckPackets(dir, findings, { instructions, plan, severity, repo }) {
  const groups = checkGroups(findings, severity);
  const text = fs.readFileSync(instructions || path.join(__dirname, "verify.md"), "utf8");
  fs.mkdirSync(dir, { recursive: true });
  for (const g of groups)
    fs.writeFileSync(path.join(dir, `${g.name}.md`), renderCheckPacket(text, plan, g, repo), "utf8");
  return groups.length;
}

/**
 * Sets `check` on each finding that has a verdict in `dir`.
 * @param {string} dir
 * @param {IdentifiedFinding[]} findings the same findings, in the same order, as `writeCheckPackets` received
 * @param {Severity} severity
 */
function applyVerdicts(dir, findings, severity) {
  /** @type {SecondCheckCounts} */
  const counts = {
    checked: 0,
    confirmed: 0,
    multiplier: 0,
    refuted: 0,
    negligible: 0,
    unclear: 0,
    missing: 0,
    outputs_missing: [],
  };
  for (const g of checkGroups(findings, severity)) {
    const file = [".json", ".txt", ".md"].map((ext) => path.join(dir, `${g.name}${ext}`)).find((f) => fs.existsSync(f));
    if (!file) {
      counts.missing += g.findings.length;
      counts.outputs_missing.push(g.name);
      continue;
    }
    const parsed = findingRules.readVerdicts(fs.readFileSync(file, "utf8"), READ_CHECK);
    if (!parsed.byId) {
      counts.missing += g.findings.length;
      counts.outputs_missing.push(g.name);
      continue;
    }
    for (const f of g.findings) {
      const v = parsed.byId.get(f.id);
      if (!v) {
        counts.missing += 1;
        continue;
      }
      f.check = v;
      counts.checked += 1;
      const verdict = CHECK_VERDICTS.find((known) => known === v.verdict);
      if (verdict) counts[verdict] += 1;
    }
  }
  return counts;
}

module.exports = { applyVerdicts, writeCheckPackets };
