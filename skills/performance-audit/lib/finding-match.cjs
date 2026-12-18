"use strict";

/** When two findings are the same defect, and how findings rank. */

const vocab = require("./vocabulary.cjs");

/** @typedef {import("./types").Finding} Finding */

const DISMISSED = ["refuted", "negligible"];

/** @param {Pick<import("./types").Finding, "check">} f */
const isDismissed = (f) => Boolean(f.check && DISMISSED.includes(f.check.verdict));

/** @param {Pick<import("./types").Finding, "check">} f */
const isMultiplier = (f) => f.check?.verdict === "multiplier";

const JOIN = Object.freeze({ lines: 3, categoryLines: 15, overlap: 0.7 });

const STOP_WORDS = new Set(
  "a an and are as at be by can for from in into is it its no not of on or that the this to via when with without".split(
    " ",
  ),
);

/** @param {string} title */
const titleWords = (title) =>
  String(title || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP_WORDS.has(w));

/**
 * @param {import("./types").Finding} a
 * @param {import("./types").Finding} b
 */
function sameDefect(a, b) {
  if (a.file !== b.file) return false;
  const apart = Math.abs((a.line || 0) - (b.line || 0));
  const otherCat = Boolean(
    a.catalogue_id && b.catalogue_id && a.catalogue_id !== b.catalogue_id && a.category !== b.category,
  );
  if (apart <= JOIN.lines && !otherCat && !(a.check?.verdict === "confirmed" && b.check?.verdict === "confirmed"))
    return true;
  const wa = titleWords(a.title);
  const wb = titleWords(b.title);
  // Reviewers reuse titles ("Query without a LIMIT"), so equal titles far apart in a file are two defects.
  const samePlace = apart <= JOIN.categoryLines || (Boolean(a.function) && a.function === b.function);
  if (samePlace && wa.length && wa.join(" ") === wb.join(" ")) return true;
  const sameKind =
    (Boolean(a.catalogue_id) && a.catalogue_id === b.catalogue_id) ||
    (Boolean(a.category) && a.category === b.category);
  const near = apart <= JOIN.lines || (sameKind && apart <= JOIN.categoryLines);
  if (!near || !wa.length || !wb.length) return false;
  const sb = new Set(wb);
  const shared = new Set(wa.filter((w) => sb.has(w))).size;
  return shared / Math.min(new Set(wa).size, sb.size) >= JOIN.overlap;
}

/**
 * Replaces the content of a finding that an index already holds. Assigning over it would keep each optional field that
 * the new report lacks, such as the `holds_if` of the old one.
 * @template {Finding} T
 * @param {T} held
 * @param {T} next
 */
function replaceFinding(held, next) {
  for (const key of Object.keys(held)) if (!Object.hasOwn(next, key)) Reflect.deleteProperty(held, key);
  Object.assign(held, next);
}

/** @param {import("./types").Finding} f */
function findingRank(f) {
  const sev = f.check?.severity || f.severity;
  const tier = f.check?.impact_tier || f.impact_tier;
  return (
    vocab.SEVERITIES.indexOf(sev) * 100 +
    vocab.IMPACT_TIERS.indexOf(tier) * 10 +
    vocab.CONFIDENCES.indexOf(f.confidence)
  );
}

/**
 * Finds the earlier report of a defect. One defect is always in one file, so only findings of that file are compared:
 * with thousands of findings, comparing every pair took seconds.
 * @template {Finding} T
 * @returns {import("./types").DefectIndex<T>}
 */
function defectIndex() {
  /** @type {Map<string, T[]>} */
  const byFile = new Map();
  return {
    find: (f) => byFile.get(f.file)?.find((x) => sameDefect(x, f)),
    add(f) {
      const list = byFile.get(f.file);
      if (list) list.push(f);
      else byFile.set(f.file, [f]);
    },
  };
}

module.exports = {
  defectIndex,
  findingRank,
  isDismissed,
  isMultiplier,
  replaceFinding,
  sameDefect,
};
