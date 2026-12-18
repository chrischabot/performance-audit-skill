#!/usr/bin/env node
"use strict";

/**
 * Validates coverage-ledger.json for a deep 14-lane six-phase performance audit.
 * Usage: node validate-coverage-ledger.cjs <path-to-coverage-ledger.json>
 *        [--repo <dir>] [--findings <findings.json>] [--parent <agent-id>] [--final] [--unsafe-open]
 *
 * Node built-ins only.
 */

const fs = require("node:fs");
const path = require("node:path");
const { isRecord } = require("./lib/agent-reply.cjs");
const { cliMain, readArgs } = require("./lib/cli.cjs");
const { messageOf } = require("./lib/errors.cjs");
const { isInside, realOrResolved } = require("./lib/target-files.cjs");
const { isFingerprint, nonEmptyStr, readRegularUtf8 } = require("./lib/validator-input.cjs");

/** @type {ReadonlySet<unknown>} */
const VALID_LANES = new Set([
  "part-01-measurement",
  "part-02-algorithms",
  "part-03-data-structures",
  "part-04-memory",
  "part-05-cpu-hardware",
  "part-06-concurrency",
  "part-07-io-kernel",
  "part-08-network",
  "part-09-caching",
  "part-10-database",
  "part-11-distributed",
  "part-12-runtime-language",
  "part-13-startup-build",
  "part-14-simplification",
]);

/** @type {ReadonlySet<unknown>} */
const STATUSES = new Set([
  "planned",
  "not_applicable",
  "out_of_scope",
  "in_progress",
  "covered",
  "candidate",
  "blocked",
  "deferred",
]);

/** @type {ReadonlySet<unknown>} */
const ASSIGNED_STATUSES = new Set(["in_progress", "covered", "candidate", "blocked"]);

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: ["--repo", "--findings", "--parent"],
    flags: ["--final", "--unsafe-open"],
    positionals: 1,
  });
  const [file] = args.positionals;
  if (!file) throw new Error("coverage-ledger.json path is required");
  return {
    file,
    repo: args.value("--repo"),
    findings: args.value("--findings"),
    parent: args.value("--parent"),
    final: args.flag("--final"),
    unsafeOpen: args.flag("--unsafe-open"),
  };
}

/**
 * @param {string} repoReal
 * @param {string} targetPath
 */
function isInsideRepo(repoReal, targetPath) {
  try {
    return isInside(repoReal, fs.realpathSync(targetPath));
  } catch {
    return false;
  }
}

/**
 * @param {unknown} value
 * @returns {unknown[] | null}
 */
const listOrNull = (value) => (Array.isArray(value) ? value : null);

/**
 * @param {unknown} data
 * @param {{ repo?: string | null; findings?: unknown; parent?: string | null; final?: boolean }} [options]
 */
function validateLedger(data, { repo = null, findings = null, parent = null, final = false } = {}) {
  /** @type {string[]} */
  const errors = [];
  if (!isRecord(data)) {
    errors.push("$: expected JSON object with units array");
    return errors;
  }
  if (!Array.isArray(data.units) || data.units.length === 0) {
    errors.push("$.units: required non-empty array");
    return errors;
  }
  const repoReal = repo ? realOrResolved(repo) : null;
  /** @type {Set<unknown>} */
  const seenIds = new Set();
  /** @type {Set<unknown>} */
  const seenLanes = new Set();
  /** @type {Set<unknown>} */
  const ledgerFingerprints = new Set();

  data.units.forEach((/** @type {unknown} */ u, idx) => {
    const at = `$.units[${idx}]`;
    if (!isRecord(u)) {
      errors.push(`${at}: expected object`);
      return;
    }
    if (!nonEmptyStr(u.coverage_id)) errors.push(`${at}.coverage_id: required non-empty string`);
    else if (seenIds.has(u.coverage_id)) errors.push(`${at}.coverage_id: duplicate "${u.coverage_id}"`);
    else seenIds.add(u.coverage_id);

    if (!nonEmptyStr(u.surface)) errors.push(`${at}.surface: required`);
    if (!nonEmptyStr(u.workload_boundary)) errors.push(`${at}.workload_boundary: required`);
    if (!nonEmptyStr(u.subsystem)) errors.push(`${at}.subsystem: required`);
    if (!VALID_LANES.has(u.performance_lane))
      errors.push(`${at}.performance_lane: invalid lane "${u.performance_lane}"`);
    else seenLanes.add(u.performance_lane);
    if (!STATUSES.has(u.status)) errors.push(`${at}.status: invalid status "${u.status}"`);

    if (final && (u.status === "planned" || u.status === "in_progress")) {
      errors.push(`${at}.status: "${u.status}" is not allowed in a --final coverage ledger`);
    }
    if (final && u.status === "not_applicable" && !nonEmptyStr(u.not_applicable_reason) && !nonEmptyStr(u.reason)) {
      errors.push(`${at}.not_applicable_reason: required non-empty string when status is "not_applicable"`);
    }

    const startingPaths = listOrNull(u.starting_paths);
    const reviewedPaths = listOrNull(u.reviewed_paths);
    const resultFingerprints = listOrNull(u.result_fingerprints);
    if (!startingPaths) errors.push(`${at}.starting_paths: required array`);
    if (!reviewedPaths) errors.push(`${at}.reviewed_paths: required array`);
    if (!resultFingerprints) errors.push(`${at}.result_fingerprints: required array`);

    if (ASSIGNED_STATUSES.has(u.status)) {
      if (typeof u.agent_id !== "string" || !AGENT_ID_RE.test(u.agent_id))
        errors.push(`${at}.agent_id: required canonical agent_id for status "${u.status}"`);
      if (parent && u.agent_id === parent)
        errors.push(`${at}.agent_id: live unit cannot be owned by parent agent "${parent}"`);
    }
    if ((u.status === "covered" || u.status === "candidate") && !reviewedPaths?.length) {
      errors.push(`${at}.reviewed_paths: must be non-empty when status is "${u.status}"`);
    }
    if (u.status === "candidate" && !resultFingerprints?.length) {
      errors.push(`${at}.result_fingerprints: must be non-empty when status is "candidate"`);
    }
    for (const fp of resultFingerprints ?? []) {
      if (!isFingerprint(fp)) errors.push(`${at}.result_fingerprints: invalid fingerprint "${fp}"`);
      else ledgerFingerprints.add(fp);
    }
    if (repo && repoReal) {
      for (const listName of ["starting_paths", "reviewed_paths"]) {
        for (const p of listOrNull(u[listName]) ?? []) {
          if (!nonEmptyStr(p) || path.isAbsolute(p) || p.split(/[\\/]/).includes("..")) {
            errors.push(`${at}.${listName}: invalid path "${p}"`);
            continue;
          }
          const full = path.join(repo, p);
          if (!fs.existsSync(full)) errors.push(`${at}.${listName}: path "${p}" does not exist in --repo`);
          else if (!isInsideRepo(repoReal, full))
            errors.push(`${at}.${listName}: path "${p}" escapes --repo via symlink`);
        }
      }
    }
  });

  if (final) {
    for (const lane of VALID_LANES) {
      if (!seenLanes.has(lane)) errors.push(`$.units: missing performance_lane "${lane}" in --final coverage ledger`);
    }
  }

  if (findings !== null && findings !== undefined) {
    if (!Array.isArray(findings)) {
      errors.push("findings: expected a top-level JSON array");
    } else {
      for (const f of findings.filter(isRecord)) {
        if (f.fingerprint && !ledgerFingerprints.has(f.fingerprint)) {
          errors.push(`findings fingerprint "${f.fingerprint}" is not referenced by any coverage unit`);
        }
        if (f.coverage_id && !seenIds.has(f.coverage_id)) {
          errors.push(`finding "${f.id}" references unknown coverage_id "${f.coverage_id}"`);
        }
      }
    }
  }
  return errors;
}

/**
 * @param {string} file
 * @param {boolean} unsafeOpen
 * @returns {unknown}
 */
function readFindings(file, unsafeOpen) {
  try {
    return JSON.parse(readRegularUtf8(file, { label: "findings.json", unsafeOpen }));
  } catch (error) {
    throw new Error(`cannot read --findings: ${messageOf(error)}`);
  }
}

const main = cliMain({
  name: "validate-coverage-ledger",
  usage:
    "Usage: node validate-coverage-ledger.cjs <coverage-ledger.json> [--repo <dir>] [--findings <findings.json>] [--parent <agent-id>] [--final] [--unsafe-open]",
  parse: parseArgs,
  run(opts) {
    /** @type {unknown} */
    const data = JSON.parse(readRegularUtf8(opts.file, { label: "coverage-ledger.json", unsafeOpen: opts.unsafeOpen }));
    const findings = opts.findings ? readFindings(opts.findings, opts.unsafeOpen) : null;
    const errors = validateLedger(data, { repo: opts.repo, findings, parent: opts.parent, final: opts.final });
    if (errors.length) {
      for (const err of errors) process.stderr.write(`${err}\n`);
      return 1;
    }
    const units = isRecord(data) ? listOrNull(data.units) : null;
    process.stdout.write(`OK: ${units?.length ?? 0} coverage units valid\n`);
    return 0;
  },
});

module.exports = {
  VALID_LANES,
  main,
  validateLedger,
};

if (require.main === module) process.exit(main());
