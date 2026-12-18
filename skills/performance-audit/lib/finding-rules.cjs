"use strict";

/** The boundary where untrusted model output becomes a finding or a verdict, and where its location is checked on disk. */

const fs = require("node:fs");
const path = require("node:path");
const { OutputError, extractObject, isRecord } = require("./agent-reply.cjs");
const { messageOf } = require("./errors.cjs");
const sanitize = require("./sanitize.cjs");
const { realOrResolved } = require("./target-files.cjs");
const vocab = require("./vocabulary.cjs");

/** @typedef {import("./types").Finding} Finding */
/** @typedef {import("./types").Verdict} Verdict */
/** @typedef {import("./types").LocationCheck} LocationCheck */

const LIMITS = Object.freeze({
  fieldChars: sanitize.FIELD_CHARS,
  titleChars: 160,
  findingsRead: 300,
  listItems: 30,
  sourceFileBytes: 8 * 1024 * 1024,
  reasonChars: 600,
  evidenceChars: 240,
});

const VERDICTS = Object.freeze(["confirmed", "refuted", "unclear"]);

/** Whether a path has a `..` segment. A name such as `[...slug].tsx` has none.
 * @param {string} file
 */
function hasParentTraversal(file) {
  return file.split(/[\\/]/).includes("..");
}

/** @param {unknown} value */
const lowerWord = (value) =>
  String(value || "")
    .toLowerCase()
    .trim();

/**
 * @param {unknown} value
 * @param {number} chars
 * @param {number} items
 */
const textList = (value, chars, items) =>
  Array.isArray(value)
    ? value
        .map((s) => sanitize.cleanText(s, chars))
        .filter(Boolean)
        .slice(0, items)
    : [];

/**
 * @param {unknown} value
 * @param {number} chars
 */
const optionalText = (value, chars) =>
  typeof value === "string" && value.trim() ? sanitize.cleanText(value, chars) : undefined;

/** @param {unknown} value */
const categoryOf = (value) =>
  sanitize
    .cleanText(value, 120)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-");

/**
 * Checks and cleans one finding of a model reply. Throws OutputError when a required field is missing or invalid.
 * @param {unknown} raw
 * @returns {Finding}
 */
function normaliseFinding(raw) {
  if (!isRecord(raw)) throw new OutputError("finding is not an object");
  const title = sanitize.singleLine(sanitize.cleanText(raw.title, LIMITS.titleChars));
  const severity = lowerWord(raw.severity);
  const confidence = lowerWord(raw.confidence);
  const file = sanitize.singleLine(sanitize.cleanText(raw.file, 400)).replace(/^\.\//, "");
  const line = Number(raw.line);
  const catalogueId = sanitize.cleanText(raw.catalogue_id || "", 16);
  const inferredTier = vocab.tierForCatalogueId(catalogueId);
  const evidence = sanitize.cleanText(raw.evidence || "", LIMITS.fieldChars);
  const expectedGain = sanitize.cleanText(raw.expected_gain || "", LIMITS.fieldChars);
  const risk = sanitize.cleanText(raw.risk || "", LIMITS.fieldChars);

  if (!title) throw new OutputError("finding missing title");
  if (!vocab.isSeverity(severity)) throw new OutputError(`invalid severity "${raw.severity}"`);
  if (!vocab.isConfidence(confidence)) throw new OutputError(`invalid confidence "${raw.confidence}"`);
  if (!file || hasParentTraversal(file) || path.isAbsolute(file)) throw new OutputError(`invalid file "${raw.file}"`);
  if (!Number.isInteger(line) || line < 1) throw new OutputError(`invalid line "${raw.line}"`);
  if (!inferredTier) throw new OutputError(`invalid catalogue_id "${raw.catalogue_id}"`);
  if (!evidence) throw new OutputError("finding missing evidence");
  if (!expectedGain) throw new OutputError("finding missing expected_gain");
  if (!risk) throw new OutputError("finding missing risk");

  /** @type {Finding} */
  const out = {
    title,
    severity,
    confidence,
    catalogue_id: catalogueId,
    category: categoryOf(raw.category) || `part-${catalogueId.split(".")[0]}`,
    impact_tier: vocab.isImpactTier(raw.impact_tier) ? raw.impact_tier : inferredTier,
    file,
    line,
    function: sanitize.singleLine(sanitize.cleanText(raw.function || "", 200)),
    path: sanitize.cleanText(raw.path || "", LIMITS.fieldChars),
    evidence,
    expected_gain: expectedGain,
    risk,
    fix: sanitize.cleanText(raw.fix || "", LIMITS.fieldChars),
  };
  const change = lowerWord(raw.change);
  if (vocab.isChange(change)) out.change = change;
  const refs = textList(raw.profile_refs, 40, 12);
  if (refs.length) out.profile_refs = refs;
  const conflict = optionalText(raw.profile_conflict, 600);
  if (conflict) out.profile_conflict = conflict;
  const tracked = optionalText(raw.tracked, 400);
  if (tracked) out.tracked = tracked;
  const holdsIf = optionalText(raw.holds_if, 600);
  if (holdsIf) out.holds_if = holdsIf;
  const sources = textList(raw.sources, 120, 20);
  if (sources.length) out.sources = sources;
  return out;
}

/**
 * @param {unknown} review
 * @returns {import("./types").Review}
 */
function normaliseReview(review) {
  if (!isRecord(review) || !Array.isArray(review.findings)) throw new OutputError("missing findings array");
  if (review.findings.length > LIMITS.findingsRead)
    throw new OutputError(`too many findings (${review.findings.length} > ${LIMITS.findingsRead})`);
  const known = Array.isArray(review.known)
    ? review.known.filter((id) => typeof id === "string" && vocab.KNOWN_ID.test(id))
    : [];
  return {
    findings: review.findings.map(normaliseFinding),
    known: [...new Set(known)].slice(0, LIMITS.listItems),
    not_reviewed: textList(review.not_reviewed, 400, LIMITS.listItems),
    profile_updates: textList(review.profile_updates, 400, LIMITS.listItems),
    notes: typeof review.notes === "string" ? sanitize.cleanText(review.notes, 4000) : "",
  };
}

/**
 * @param {string} rootReal
 * @param {string} fullPath
 */
function isWithinDir(rootReal, fullPath) {
  try {
    const real = fs.realpathSync(fullPath);
    return real === rootReal || real.startsWith(rootReal + path.sep);
  } catch {
    return false;
  }
}

/** @param {string} full */
function statOrNull(full) {
  try {
    return fs.statSync(full);
  } catch {
    return null;
  }
}

/**
 * Checks that findings point at real lines of real files inside the repository. Findings cluster in few files, so each
 * file is read once.
 * @param {string} repo
 * @param {import("./types").PacketMeta | null} [meta]
 * @returns {(finding: Pick<Finding, "file" | "line">) => LocationCheck}
 */
function locationChecker(repo, meta = null) {
  const root = realOrResolved(repo);
  /** @type {Map<string, LocationCheck | number>} a problem with the file, or how many lines it has */
  const files = new Map();

  /** @param {string} file */
  const inspect = (file) => {
    if (!file || hasParentTraversal(file) || path.isAbsolute(file)) return bad("invalid path");
    const full = path.join(repo, file);
    const stat = statOrNull(full);
    if (!stat) {
      const deleted = (meta?.reviewed_files ?? []).some((f) => f.path === file && f.deleted);
      return deleted
        ? /** @type {const} */ ({ status: "deleted", reason: "file deleted in this change" })
        : bad("file not found");
    }
    if (!isWithinDir(root, full)) return bad("symlink escapes repository");
    if (!stat.isFile()) return bad("not a file");
    if (stat.size > LIMITS.sourceFileBytes)
      return /** @type {const} */ ({ status: "soft", reason: "file above size check limit" });
    const text = fs.readFileSync(full, "utf8");
    return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  };

  return ({ file: raw, line }) => {
    const file = raw.replace(/^\.\//, "");
    const known = files.get(file) ?? inspect(file);
    files.set(file, known);
    if (typeof known !== "number") return known;
    return line > known ? bad(`line ${line} exceeds ${known}`) : { status: "ok" };
  };
}

/**
 * @param {string} reason
 * @returns {LocationCheck}
 */
const bad = (reason) => ({ status: "bad", reason });

/** @typedef {"hotness" | "scale_bound" | "existing_mitigation" | "fix_risk" | "would_need" | "would_give"} VerdictFact */

/**
 * @typedef {object} VerdictSpec
 * @property {readonly string[]} [verdicts] accepted verdict words
 * @property {readonly VerdictFact[]} [fields] extra text fields to keep
 * @property {readonly string[]} [dominantCost] accepted `dominant_cost` words
 */

/**
 * Reads the verdicts of a second check. An ID that appears twice is ambiguous, so neither verdict counts.
 * @param {unknown} raw
 * @param {VerdictSpec} [spec]
 * @returns {{ byId: Map<string, Verdict>; duplicates: string[]; error: null } | { byId: null; duplicates: string[]; error: string }}
 */
function readVerdicts(raw, { verdicts = VERDICTS, fields = [], dominantCost = [] } = {}) {
  let list;
  try {
    list = extractObject(raw, "verdicts", "checker").verdicts;
  } catch (error) {
    return { error: messageOf(error), byId: null, duplicates: [] };
  }
  /** @type {Map<string, Verdict>} */
  const byId = new Map();
  const seen = new Set();
  /** @type {Set<string>} */
  const duplicates = new Set();
  for (const v of Array.isArray(list) ? list : []) {
    if (!isRecord(v) || typeof v.id !== "string" || !v.id.trim()) continue;
    const id = v.id.trim();
    if (seen.has(id)) {
      duplicates.add(id);
      byId.delete(id);
      continue;
    }
    seen.add(id);
    const verdict = lowerWord(v.verdict);
    if (!verdicts.includes(verdict)) continue;
    const severity = lowerWord(v.severity);
    /** @type {Verdict} */
    const rec = {
      verdict,
      ...(vocab.isSeverity(severity) ? { severity } : {}),
      ...(vocab.isImpactTier(v.impact_tier) ? { impact_tier: v.impact_tier } : {}),
      reason: sanitize.cleanText(v.reason || "", LIMITS.reasonChars),
      evidence: sanitize.cleanText(v.evidence || "", LIMITS.evidenceChars),
    };
    for (const f of fields) {
      const text = optionalText(v[f], 400);
      if (text) rec[f] = text;
    }
    const cost = lowerWord(v.dominant_cost);
    if (dominantCost.includes(cost)) rec.dominant_cost = cost;
    byId.set(id, rec);
  }
  return { byId, duplicates: [...duplicates], error: null };
}

/**
 * The severity after the second check, which can lower or raise it.
 * @param {Pick<Finding, "check" | "severity">} finding
 */
function effectiveSeverity(finding) {
  return finding.check?.severity || finding.severity;
}

/** @param {Pick<Finding, "check" | "location_check">} finding */
function isReportable(finding) {
  if (finding.location_check?.status === "bad") return false;
  return finding.check?.verdict !== "refuted" && finding.check?.verdict !== "negligible";
}

module.exports = {
  effectiveSeverity,
  hasParentTraversal,
  isReportable,
  locationChecker,
  normaliseFinding,
  normaliseReview,
  readVerdicts,
};
