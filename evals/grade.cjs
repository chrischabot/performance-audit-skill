"use strict";

/** Grades the merged findings of one eval case against the bottlenecks that were planted in its repository. */

const { SEVERITIES } = require("../skills/performance-audit/lib/vocabulary.cjs");

/** @typedef {import("../skills/performance-audit/lib/types").Finding} Finding */
/** @typedef {import("../skills/performance-audit/lib/types").Severity} Severity */
/** @typedef {{ what: string; file: string; lines: [number, number]; checks: string[]; min_severity: Severity }} Planted */
/** @typedef {{ about: string; must_find: Planted[]; must_not_flag: { what: string; file: string }[] }} Expected */
/** @typedef {{ case: string; found: string[]; missed: string[]; decoys_flagged: string[]; unexpected: string[] }} Grade */

const MATERIAL = SEVERITIES.indexOf("medium");

/**
 * A planted bottleneck is found by a finding in the right file, near the right lines, under one of the check IDs that
 * describe it. A material finding on a decoy file, or one that matches nothing planted, is noise for the reader.
 * @param {string} name
 * @param {Expected} expected
 * @param {readonly Finding[]} findings
 * @returns {Grade}
 */
function grade(name, expected, findings) {
  /** @param {Finding} f @param {Planted} p */
  const matches = (f, p) =>
    f.file === p.file && f.line >= p.lines[0] && f.line <= p.lines[1] && p.checks.includes(f.catalogue_id);
  /** @param {Planted} p */
  const isFound = (p) =>
    findings.some((f) => matches(f, p) && SEVERITIES.indexOf(f.severity) >= SEVERITIES.indexOf(p.min_severity));
  const material = findings.filter((f) => SEVERITIES.indexOf(f.severity) >= MATERIAL);
  const decoys = new Set(expected.must_not_flag.map((d) => d.file));
  /** @param {Finding} f */
  const label = (f) => `${f.file}:${f.line} [${f.catalogue_id}] ${f.severity}: ${f.title}`;
  return {
    case: name,
    found: expected.must_find.filter(isFound).map((p) => p.what),
    missed: expected.must_find.filter((p) => !isFound(p)).map((p) => p.what),
    decoys_flagged: material.filter((f) => decoys.has(f.file)).map(label),
    unexpected: material
      .filter((f) => !decoys.has(f.file) && !expected.must_find.some((p) => p.file === f.file && near(f, p)))
      .map(label),
  };
}

/** @param {Finding} f @param {Planted} p */
const near = (f, p) => f.line >= p.lines[0] && f.line <= p.lines[1];

/** @param {readonly Grade[]} grades */
function summarise(grades) {
  /** @param {"found" | "missed" | "decoys_flagged" | "unexpected"} key */
  const count = (key) => grades.reduce((n, g) => n + g[key].length, 0);
  const planted = count("found") + count("missed");
  return {
    planted,
    found: count("found"),
    recall: planted ? count("found") / planted : 1,
    decoys_flagged: count("decoys_flagged"),
    unexpected: count("unexpected"),
  };
}

module.exports = { grade, summarise };
