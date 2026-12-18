"use strict";

/** Finds and parses the PERFORMANCE-PROFILE.md of an audited repository. */

const path = require("node:path");

const PROFILE_PATHS = [
  "PERFORMANCE-PROFILE.md",
  "PERFORMANCE_PROFILE.md",
  "performance-profile.md",
  "PERF-PROFILE.md",
  "perf-profile.md",
  "docs/PERFORMANCE-PROFILE.md",
  "docs/performance-profile.md",
  "docs/performance/profile.md",
  ".performance-audit/profile.md",
  ".github/PERFORMANCE-PROFILE.md",
  ".gitlab/PERFORMANCE-PROFILE.md",
];

const PROFILE_NAME = /^(?:performance|perf)[-_ ]?profile\.(md|markdown|txt)$/i;

const PROFILE_SKIP = /(^|\/)(node_modules|vendor|third_party|test|tests|__tests__|fixtures)\//;

/**
 * @param {string[]} tracked
 * @returns {string | null}
 */
function findProfilePath(tracked) {
  const set = new Set(tracked);
  for (const p of PROFILE_PATHS) if (set.has(p)) return p;
  const matches = tracked.filter((p) => !PROFILE_SKIP.test(p) && PROFILE_NAME.test(path.basename(p)));
  matches.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  return matches[0] || null;
}

/** @param {string} glob */
function globToRegex(glob) {
  const clean = glob
    .trim()
    .replace(/^`+|`+$/g, "")
    .replace(/^\.\//, "");
  if (!clean) return null;
  let re = "^";
  for (let i = 0; i < clean.length; i += 1) {
    const c = clean.charAt(i);
    if (c === "*" && clean[i + 1] === "*") {
      if (clean[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`);
}

/** @param {string} text */
function parseProfile(text) {
  /** @type {import("./types").HotPath[]} */
  const sections = [];
  /** @type {import("./types").HotPath | null} */
  let cur = null;
  for (const line of text.split("\n")) {
    const name = /^###\s+(HP\d+\b.*)$/.exec(line.trim())?.[1];
    if (name) {
      cur = { name: name.trim(), paths: [], rawPaths: [] };
      sections.push(cur);
      continue;
    }
    if (line.startsWith("## ")) {
      cur = null;
      continue;
    }
    if (cur && /^\s*-\s*paths:\s*(.+)$/i.test(line)) {
      const vals = line
        .replace(/^\s*-\s*paths:\s*/i, "")
        .split(",")
        .map((s) => s.trim().replace(/^`+|`+$/g, ""))
        .filter(Boolean);
      for (const v of vals) {
        const rx = globToRegex(v);
        if (rx) {
          cur.paths.push(rx);
          cur.rawPaths.push(v);
        }
      }
    }
  }
  return { hotPaths: sections };
}

/**
 * @param {string} text
 * @param {string[]} filePaths
 */
function focusProfile(text, filePaths) {
  const parsed = parseProfile(text);
  const matched = [];
  for (const hp of parsed.hotPaths) {
    if (filePaths.some((p) => hp.paths.some((rx) => rx.test(p)))) matched.push(hp.name);
  }
  return { matched, parsed };
}

/**
 * The profile without the hot paths that hold none of the files. A profile of a large system can be longer than the
 * code under review, and each hot path is only about its own files.
 * @param {string} text
 * @param {string[]} filePaths
 */
function focusText(text, filePaths) {
  const { matched } = focusProfile(text, filePaths);
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const left = [];
  let skipping = false;
  for (const line of text.trim().split("\n")) {
    const name = /^###\s+(HP\d+\b.*)$/.exec(line.trim())?.[1]?.trim();
    if (name) {
      skipping = !matched.includes(name);
      if (skipping) left.push(name);
    } else if (/^##? /.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  if (left.length) kept.push("", `Hot paths without a file of this review, left out here: ${left.join("; ")}.`);
  return kept.join("\n");
}

module.exports = {
  findProfilePath,
  focusProfile,
  focusText,
  parseProfile,
};
