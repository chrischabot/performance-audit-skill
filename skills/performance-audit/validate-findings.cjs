#!/usr/bin/env node
"use strict";

/**
 * Validates deep six-phase findings.json against report-schema.json and catalogue rules.
 * Usage: node validate-findings.cjs [--repo <dir>] [--unsafe-open] <path-to-findings.json>
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const { SafeOpenError, openWithoutFollowing } = require("./safe-open.cjs");
const { isValidCatalogueId, IMPACT_TIERS } = require("./perf-classes.cjs");

const SEVERITIES = new Set(["critical", "high", "medium", "low", "informational"]);
const MEAS_STATUSES = new Set(["measured", "source_verified"]);
const FINGERPRINT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\](){}$#-]*$/;
const VISIBLE = /[^\s]/;
const MAX_INPUT_BYTES = 5 * 1024 * 1024;
const MAX_SOURCE_LINE = 2147483647;

function parseArgs(argv) {
  const opts = { repo: null, unsafeOpen: false, file: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (arg === "--unsafe-open") { opts.unsafeOpen = true; continue; }
    if (arg === "--repo") {
      if (i + 1 >= argv.length) throw new Error("--repo needs a value");
      opts.repo = argv[++i];
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`unknown argument: ${arg}`);
    if (opts.file) throw new Error("expected one findings.json path");
    opts.file = arg;
  }
  if (!opts.file) throw new Error("findings.json path is required");
  return opts;
}

function readRegularUtf8(file, { label, unsafeOpen }) {
  const fd = openWithoutFollowing(file, { label, unsafeOpen });
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size > MAX_INPUT_BYTES) throw new Error(`${label} exceeds ${MAX_INPUT_BYTES} bytes`);
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function checkRepoLocation(repo, repoReal, file, line, lineCache, errors, at) {
  if (typeof file !== "string" || !file || path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) {
    errors.push(`${at}: invalid repository-relative file path "${file}"`);
    return;
  }
  if (!lineCache.has(file)) {
    const full = path.join(repo, file);
    try {
      const st = fs.lstatSync(full);
      const real = fs.realpathSync(full);
      if (!st.isFile() || (real !== repoReal && !real.startsWith(repoReal + path.sep))) {
        lineCache.set(file, -1);
      } else {
        const text = fs.readFileSync(full, "utf8");
        const count = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
        lineCache.set(file, count);
      }
    } catch (_) {
      lineCache.set(file, -1);
    }
  }
  const totalLines = lineCache.get(file);
  if (totalLines < 0) errors.push(`${at}: file "${file}" does not exist as a regular file inside --repo`);
  else if (line > totalLines) errors.push(`${at}: line ${line} exceeds ${file} length (${totalLines} lines)`);
}

function nonEmptyStr(v) {
  return typeof v === "string" && VISIBLE.test(v);
}

function validateFindings(data, { repo = null } = {}) {
  const errors = [];
  if (data !== null && typeof data === "object" && !Array.isArray(data) && Array.isArray(data.findings) && data.summary && data.summary.units) {
    errors.push("$: this is a unit-review findings.json (an object); validate-findings.cjs checks a deep six-phase findings.json (top-level array)");
    return errors;
  }
  if (!Array.isArray(data)) {
    errors.push("$: expected a top-level JSON array");
    return errors;
  }
  const ids = new Set();
  const fingerprints = new Set();
  const lineCache = new Map();
  const repoReal = repo ? (() => { try { return fs.realpathSync(repo); } catch (_) { return path.resolve(repo); } })() : null;

  data.forEach((rec, idx) => {
    const at = `$[${idx}]`;
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
      errors.push(`${at}: expected object`);
      return;
    }
    if (!nonEmptyStr(rec.id)) errors.push(`${at}.id: required non-empty string`);
    else if (ids.has(rec.id)) errors.push(`${at}.id: duplicate id "${rec.id}"`);
    else ids.add(rec.id);

    if (typeof rec.fingerprint !== "string" || !FINGERPRINT_RE.test(rec.fingerprint)) errors.push(`${at}.fingerprint: invalid fingerprint`);
    else if (fingerprints.has(rec.fingerprint)) errors.push(`${at}.fingerprint: duplicate fingerprint "${rec.fingerprint}"`);
    else fingerprints.add(rec.fingerprint);

    if (!nonEmptyStr(rec.title)) errors.push(`${at}.title: required non-empty string`);
    if (!isValidCatalogueId(rec.catalogue_id)) errors.push(`${at}.catalogue_id: invalid check ID "${rec.catalogue_id}" (must match an entry in Parts 1–14)`);
    if (!nonEmptyStr(rec.category)) errors.push(`${at}.category: required non-empty string`);
    if (!nonEmptyStr(rec.file)) errors.push(`${at}.file: required non-empty string`);
    if (!Number.isInteger(rec.line) || rec.line < 1 || rec.line > MAX_SOURCE_LINE) errors.push(`${at}.line: required positive integer`);
    if (!nonEmptyStr(rec.evidence)) errors.push(`${at}.evidence: required non-empty string`);
    if (!nonEmptyStr(rec.coverage_id)) errors.push(`${at}.coverage_id: required non-empty string`);

    if (repo && nonEmptyStr(rec.file) && Number.isInteger(rec.line) && rec.line >= 1) {
      checkRepoLocation(repo, repoReal, rec.file, rec.line, lineCache, errors, at);
    }

    if (rec.status === "confirmed") {
      if (!MEAS_STATUSES.has(rec.measurement_status)) errors.push(`${at}.measurement_status: must be measured or source_verified`);
      if (!SEVERITIES.has(rec.severity)) errors.push(`${at}.severity: invalid severity "${rec.severity}"`);
      if (!IMPACT_TIERS.includes(rec.impact_tier)) errors.push(`${at}.impact_tier: invalid impact_tier "${rec.impact_tier}"`);
      if (!nonEmptyStr(rec.function)) errors.push(`${at}.function: required non-empty string`);
      if (!nonEmptyStr(rec.path)) errors.push(`${at}.path: required non-empty string`);
      if (!nonEmptyStr(rec.expected_gain)) errors.push(`${at}.expected_gain: required non-empty string`);
      if (!nonEmptyStr(rec.risk)) errors.push(`${at}.risk: required non-empty string`);
      if (!nonEmptyStr(rec.fix)) errors.push(`${at}.fix: required non-empty string`);
      if (rec.measurement_status === "measured" && !nonEmptyStr(rec.measurement)) {
        errors.push(`${at}.measurement: required when measurement_status is "measured"`);
      }
      if (!Array.isArray(rec.trace) || rec.trace.length < 1) errors.push(`${at}.trace: required non-empty array`);
      else rec.trace.forEach((step, j) => {
        if (!step || !nonEmptyStr(step.file) || !Number.isInteger(step.line) || step.line < 1 || !nonEmptyStr(step.note)) {
          errors.push(`${at}.trace[${j}]: requires file, positive integer line, and note`);
        } else if (repo) {
          checkRepoLocation(repo, repoReal, step.file, step.line, lineCache, errors, `${at}.trace[${j}]`);
        }
      });
    } else if (rec.status === "needs_validation") {
      if (rec.severity !== null) errors.push(`${at}.severity: must be null for needs_validation`);
      if (!nonEmptyStr(rec.function)) errors.push(`${at}.function: required non-empty string`);
      if (!nonEmptyStr(rec.expected_gain)) errors.push(`${at}.expected_gain: required non-empty string`);
      if (!nonEmptyStr(rec.risk)) errors.push(`${at}.risk: required non-empty string`);
      if (!nonEmptyStr(rec.missing_fact)) errors.push(`${at}.missing_fact: required non-empty string`);
      if (!nonEmptyStr(rec.validation_plan)) errors.push(`${at}.validation_plan: required non-empty string`);
      if (!Array.isArray(rec.trace) || rec.trace.length < 1) errors.push(`${at}.trace: required non-empty array`);
      else rec.trace.forEach((step, j) => {
        if (!step || !nonEmptyStr(step.file) || !Number.isInteger(step.line) || step.line < 1 || !nonEmptyStr(step.note)) {
          errors.push(`${at}.trace[${j}]: requires file, positive integer line, and note`);
        } else if (repo) {
          checkRepoLocation(repo, repoReal, step.file, step.line, lineCache, errors, `${at}.trace[${j}]`);
        }
      });
    } else if (rec.status === "rejected") {
      if (rec.severity !== null) errors.push(`${at}.severity: must be null for rejected`);
      if (!nonEmptyStr(rec.rejection_reason)) errors.push(`${at}.rejection_reason: required non-empty string`);
    } else {
      errors.push(`${at}.status: must be confirmed, needs_validation, or rejected`);
    }
  });
  return errors;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`validate-findings: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node validate-findings.cjs [--repo <dir>] [--unsafe-open] <path-to-findings.json>\n");
    return 0;
  }
  let raw;
  try { raw = readRegularUtf8(opts.file, { label: "findings.json", unsafeOpen: opts.unsafeOpen }); }
  catch (e) { process.stderr.write(`validate-findings: ${e instanceof SafeOpenError ? e.message : `cannot read ${opts.file}: ${e.message}`}\n`); return 2; }
  let data;
  try { data = JSON.parse(raw); } catch (e) { process.stderr.write(`validate-findings: invalid JSON (${e.message})\n`); return 1; }
  const errors = validateFindings(data, { repo: opts.repo });
  if (errors.length) {
    for (const err of errors) process.stderr.write(`${err}\n`);
    return 1;
  }
  process.stdout.write(`OK: ${data.length} findings valid\n`);
  return 0;
}

module.exports = { FINGERPRINT_RE, main, validateFindings };

if (require.main === module) process.exit(main());
