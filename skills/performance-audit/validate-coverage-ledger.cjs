#!/usr/bin/env node
"use strict";

/**
 * Validates coverage-ledger.json for a deep 14-lane six-phase performance audit.
 * Usage: node validate-coverage-ledger.cjs <path-to-coverage-ledger.json>
 *        [--repo <dir>] [--findings <findings.json>] [--parent <agent-id>] [--unsafe-open]
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const { SafeOpenError, openWithoutFollowing } = require("./safe-open.cjs");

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

const STATUSES = new Set(["planned", "not_applicable", "out_of_scope", "in_progress", "covered", "candidate", "blocked", "deferred"]);
const ASSIGNED_STATUSES = new Set(["in_progress", "covered", "candidate", "blocked"]);
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FINGERPRINT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const VISIBLE = /[^\s]/;
const MAX_INPUT_BYTES = 5 * 1024 * 1024;

function parseArgs(argv) {
  const opts = { file: null, repo: null, findings: null, parent: null, unsafeOpen: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (arg === "--unsafe-open") { opts.unsafeOpen = true; continue; }
    if (["--repo", "--findings", "--parent"].includes(arg)) {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      opts[arg.slice(2)] = argv[++i];
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`unknown argument: ${arg}`);
    if (opts.file) throw new Error("expected one coverage-ledger.json path");
    opts.file = arg;
  }
  if (!opts.file) throw new Error("coverage-ledger.json path is required");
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

function nonEmptyStr(v) {
  return typeof v === "string" && VISIBLE.test(v);
}

function validateLedger(data, { repo = null, findings = null, parent = null } = {}) {
  const errors = [];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    errors.push("$: expected JSON object with units array");
    return errors;
  }
  if (!Array.isArray(data.units) || data.units.length === 0) {
    errors.push("$.units: required non-empty array");
    return errors;
  }
  const seenIds = new Set();
  const ledgerFingerprints = new Set();

  data.units.forEach((u, idx) => {
    const at = `$.units[${idx}]`;
    if (!u || typeof u !== "object" || Array.isArray(u)) { errors.push(`${at}: expected object`); return; }
    if (!nonEmptyStr(u.coverage_id)) errors.push(`${at}.coverage_id: required non-empty string`);
    else if (seenIds.has(u.coverage_id)) errors.push(`${at}.coverage_id: duplicate "${u.coverage_id}"`);
    else seenIds.add(u.coverage_id);

    if (!nonEmptyStr(u.surface)) errors.push(`${at}.surface: required`);
    if (!nonEmptyStr(u.workload_boundary)) errors.push(`${at}.workload_boundary: required`);
    if (!nonEmptyStr(u.subsystem)) errors.push(`${at}.subsystem: required`);
    if (!VALID_LANES.has(u.performance_lane)) errors.push(`${at}.performance_lane: invalid lane "${u.performance_lane}"`);
    if (!STATUSES.has(u.status)) errors.push(`${at}.status: invalid status "${u.status}"`);

    if (!Array.isArray(u.starting_paths)) errors.push(`${at}.starting_paths: required array`);
    if (!Array.isArray(u.reviewed_paths)) errors.push(`${at}.reviewed_paths: required array`);
    if (!Array.isArray(u.result_fingerprints)) errors.push(`${at}.result_fingerprints: required array`);

    if (ASSIGNED_STATUSES.has(u.status)) {
      if (typeof u.agent_id !== "string" || !AGENT_ID_RE.test(u.agent_id)) errors.push(`${at}.agent_id: required canonical agent_id for status "${u.status}"`);
      if (parent && u.agent_id === parent) errors.push(`${at}.agent_id: live unit cannot be owned by parent agent "${parent}"`);
    }
    if ((u.status === "covered" || u.status === "candidate") && (!Array.isArray(u.reviewed_paths) || u.reviewed_paths.length === 0)) {
      errors.push(`${at}.reviewed_paths: must be non-empty when status is "${u.status}"`);
    }
    if (u.status === "candidate" && (!Array.isArray(u.result_fingerprints) || u.result_fingerprints.length === 0)) {
      errors.push(`${at}.result_fingerprints: must be non-empty when status is "candidate"`);
    }
    if (Array.isArray(u.result_fingerprints)) {
      for (const fp of u.result_fingerprints) {
        if (typeof fp !== "string" || !FINGERPRINT_RE.test(fp)) errors.push(`${at}.result_fingerprints: invalid fingerprint "${fp}"`);
        else ledgerFingerprints.add(fp);
      }
    }
    if (repo) {
      for (const listName of ["starting_paths", "reviewed_paths"]) {
        for (const p of Array.isArray(u[listName]) ? u[listName] : []) {
          if (!nonEmptyStr(p) || path.isAbsolute(p) || p.split(/[\\/]/).includes("..")) {
            errors.push(`${at}.${listName}: invalid path "${p}"`);
            continue;
          }
          if (!fs.existsSync(path.join(repo, p))) errors.push(`${at}.${listName}: path "${p}" does not exist in --repo`);
        }
      }
    }
  });

  if (Array.isArray(findings)) {
    for (const f of findings) {
      if (f && f.fingerprint && !ledgerFingerprints.has(f.fingerprint)) {
        errors.push(`findings fingerprint "${f.fingerprint}" is not referenced by any coverage unit`);
      }
      if (f && f.coverage_id && !seenIds.has(f.coverage_id)) {
        errors.push(`finding "${f.id}" references unknown coverage_id "${f.coverage_id}"`);
      }
    }
  }
  return errors;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`validate-coverage-ledger: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node validate-coverage-ledger.cjs <coverage-ledger.json> [--repo <dir>] [--findings <findings.json>] [--parent <agent-id>] [--unsafe-open]\n");
    return 0;
  }
  let data;
  try {
    data = JSON.parse(readRegularUtf8(opts.file, { label: "coverage-ledger.json", unsafeOpen: opts.unsafeOpen }));
  } catch (e) {
    process.stderr.write(`validate-coverage-ledger: ${e instanceof SafeOpenError ? e.message : e.message}\n`);
    return 2;
  }
  let findings = null;
  if (opts.findings) {
    try { findings = JSON.parse(readRegularUtf8(opts.findings, { label: "findings.json", unsafeOpen: opts.unsafeOpen })); }
    catch (e) { process.stderr.write(`validate-coverage-ledger: cannot read --findings: ${e.message}\n`); return 2; }
  }
  const errors = validateLedger(data, { repo: opts.repo, findings, parent: opts.parent });
  if (errors.length) {
    for (const err of errors) process.stderr.write(`${err}\n`);
    return 1;
  }
  process.stdout.write(`OK: ${data.units.length} coverage units valid\n`);
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { VALID_LANES, main, validateLedger };
