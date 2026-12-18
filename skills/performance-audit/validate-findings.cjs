#!/usr/bin/env node
"use strict";

/**
 * Validates deep six-phase findings.json against report-schema.json and catalogue rules.
 * Usage: node validate-findings.cjs [--repo <dir>] [--unsafe-open] <path-to-findings.json>
 *
 * Node built-ins only.
 */

const fs = require("node:fs");
const path = require("node:path");
const { isRecord } = require("./lib/agent-reply.cjs");
const { cliMain, readArgs } = require("./lib/cli.cjs");
const { messageOf } = require("./lib/errors.cjs");
const { SafeOpenError } = require("./lib/safe-open.cjs");
const { isInside, realOrResolved } = require("./lib/target-files.cjs");
const { isFingerprint, nonEmptyStr, readRegularUtf8 } = require("./lib/validator-input.cjs");
const vocab = require("./lib/vocabulary.cjs");

/** @typedef {import("./lib/types").Json} Json */

/** @type {ReadonlySet<unknown>} */
const SEVERITIES = new Set(["critical", "high", "medium", "low", "informational"]);

/** @type {ReadonlySet<unknown>} */
const MEAS_STATUSES = new Set(["measured", "source_verified"]);

const MAX_SOURCE_LINE = 2147483647;

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, { values: ["--repo"], flags: ["--unsafe-open"], positionals: 1 });
  const [file] = args.positionals;
  if (!file) throw new Error("findings.json path is required");
  return { repo: args.value("--repo"), unsafeOpen: args.flag("--unsafe-open"), file };
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
const isLineNumber = (value) => typeof value === "number" && Number.isInteger(value) && value >= 1;

/**
 * The number of lines of a regular file inside the repository, or null when it is not one.
 * @param {string} repo
 * @param {string} repoReal
 * @param {string} file
 */
function countLines(repo, repoReal, file) {
  const full = path.join(repo, file);
  try {
    if (!fs.lstatSync(full).isFile() || !isInside(repoReal, fs.realpathSync(full))) return null;
    const text = fs.readFileSync(full, "utf8");
    return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  } catch {
    return null;
  }
}

/**
 * Returns a check that a file and line exist in the repository. It reads each file once.
 * @param {string} repo
 * @param {string[]} errors
 * @returns {(file: string, line: number, at: string) => void}
 */
function locationChecker(repo, errors) {
  const repoReal = realOrResolved(repo);
  /** @type {Map<string, number | null>} */
  const lineCache = new Map();
  return (file, line, at) => {
    if (path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) {
      errors.push(`${at}: invalid repository-relative file path "${file}"`);
      return;
    }
    let total = lineCache.get(file);
    if (total === undefined) {
      total = countLines(repo, repoReal, file);
      lineCache.set(file, total);
    }
    if (total === null) errors.push(`${at}: file "${file}" does not exist as a regular file inside --repo`);
    else if (line > total) errors.push(`${at}: line ${line} exceeds ${file} length (${total} lines)`);
  };
}

/**
 * @param {unknown} data
 * @param {{ repo?: string | null }} [options]
 */
function validateFindings(data, { repo = null } = {}) {
  /** @type {string[]} */
  const errors = [];
  if (isRecord(data) && Array.isArray(data.findings) && isRecord(data.summary) && data.summary.units) {
    errors.push(
      "$: this is a unit-review findings.json (an object); validate-findings.cjs checks a deep six-phase findings.json (top-level array)",
    );
    return errors;
  }
  if (!Array.isArray(data)) {
    errors.push("$: expected a top-level JSON array");
    return errors;
  }
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {Set<string>} */
  const fingerprints = new Set();
  const checkLocation = repo ? locationChecker(repo, errors) : null;

  /**
   * @param {Json} rec
   * @param {string} at
   * @param {string[]} fields
   */
  const requireText = (rec, at, fields) => {
    for (const field of fields) if (!nonEmptyStr(rec[field])) errors.push(`${at}.${field}: required non-empty string`);
  };

  /**
   * @param {unknown} trace
   * @param {string} at
   */
  const checkTrace = (trace, at) => {
    if (!Array.isArray(trace) || trace.length < 1) {
      errors.push(`${at}: required non-empty array`);
      return;
    }
    trace.forEach((/** @type {unknown} */ step, j) => {
      if (!isRecord(step) || !nonEmptyStr(step.file) || !isLineNumber(step.line) || !nonEmptyStr(step.note))
        errors.push(`${at}[${j}]: requires file, positive integer line, and note`);
      else checkLocation?.(step.file, step.line, `${at}[${j}]`);
    });
  };

  data.forEach((/** @type {unknown} */ rec, idx) => {
    const at = `$[${idx}]`;
    if (!isRecord(rec)) {
      errors.push(`${at}: expected object`);
      return;
    }
    if (!nonEmptyStr(rec.id)) errors.push(`${at}.id: required non-empty string`);
    else if (ids.has(rec.id)) errors.push(`${at}.id: duplicate id "${rec.id}"`);
    else ids.add(rec.id);

    if (!isFingerprint(rec.fingerprint)) errors.push(`${at}.fingerprint: invalid fingerprint`);
    else if (fingerprints.has(rec.fingerprint))
      errors.push(`${at}.fingerprint: duplicate fingerprint "${rec.fingerprint}"`);
    else fingerprints.add(rec.fingerprint);

    requireText(rec, at, ["title"]);
    if (!vocab.isValidCatalogueId(rec.catalogue_id))
      errors.push(`${at}.catalogue_id: invalid check ID "${rec.catalogue_id}" (must match an entry in Parts 1–14)`);
    requireText(rec, at, ["category", "file"]);
    if (!isLineNumber(rec.line) || rec.line > MAX_SOURCE_LINE) errors.push(`${at}.line: required positive integer`);
    requireText(rec, at, ["evidence", "coverage_id"]);

    if (nonEmptyStr(rec.file) && isLineNumber(rec.line)) checkLocation?.(rec.file, rec.line, at);

    if (rec.status === "confirmed") {
      if (!MEAS_STATUSES.has(rec.measurement_status))
        errors.push(`${at}.measurement_status: must be measured or source_verified`);
      if (!SEVERITIES.has(rec.severity)) errors.push(`${at}.severity: invalid severity "${rec.severity}"`);
      if (!vocab.isImpactTier(rec.impact_tier))
        errors.push(`${at}.impact_tier: invalid impact_tier "${rec.impact_tier}"`);
      requireText(rec, at, ["function", "path", "expected_gain", "risk", "fix"]);
      if (rec.measurement_status === "measured" && !nonEmptyStr(rec.measurement)) {
        errors.push(`${at}.measurement: required when measurement_status is "measured"`);
      }
      checkTrace(rec.trace, `${at}.trace`);
    } else if (rec.status === "needs_validation") {
      if (rec.severity !== null) errors.push(`${at}.severity: must be null for needs_validation`);
      requireText(rec, at, ["function", "expected_gain", "risk", "missing_fact", "validation_plan"]);
      checkTrace(rec.trace, `${at}.trace`);
    } else if (rec.status === "rejected") {
      if (rec.severity !== null) errors.push(`${at}.severity: must be null for rejected`);
      requireText(rec, at, ["rejection_reason"]);
    } else {
      errors.push(`${at}.status: must be confirmed, needs_validation, or rejected`);
    }
  });
  return errors;
}

/** @param {string} file @param {boolean} unsafeOpen */
function readFindings(file, unsafeOpen) {
  try {
    return readRegularUtf8(file, { label: "findings.json", unsafeOpen });
  } catch (error) {
    if (error instanceof SafeOpenError) throw error;
    throw new Error(`cannot read ${file}: ${messageOf(error)}`);
  }
}

const main = cliMain({
  name: "validate-findings",
  usage: "Usage: node validate-findings.cjs [--repo <dir>] [--unsafe-open] <path-to-findings.json>",
  parse: parseArgs,
  run(opts) {
    const raw = readFindings(opts.file, opts.unsafeOpen);
    /** @type {unknown} */
    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      process.stderr.write(`validate-findings: invalid JSON (${messageOf(error)})\n`);
      return 1;
    }
    const errors = validateFindings(data, { repo: opts.repo });
    if (errors.length) {
      for (const err of errors) process.stderr.write(`${err}\n`);
      return 1;
    }
    process.stdout.write(`OK: ${Array.isArray(data) ? data.length : 0} findings valid\n`);
    return 0;
  },
});

module.exports = {
  main,
  validateFindings,
};

if (require.main === module) process.exit(main());
