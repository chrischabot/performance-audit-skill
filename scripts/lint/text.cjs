#!/usr/bin/env node
"use strict";

/**
 * Checks every tracked or new text file for characters that hide instructions, and the public prose for words that
 * mean nothing to a reader of this project.
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

/** @typedef {{ line: number; message: string }} TextProblem */

const ROOT = path.resolve(__dirname, "../..");
/** Bidirectional controls, zero-width characters, line separators and control characters other than tab and newline. */
const HIDDEN =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;
/** `catalogue_id` is a field name of the output format, so it is allowed. */
const JARGON = /security-audit-skill|\b14-part\b|\b164-entry\b|\bcatalogue\b(?!_)/i;

/**
 * @param {string} rel
 * @param {string} text
 * @returns {TextProblem[]}
 */
function checkText(rel, text) {
  const prose = /\.(md|ya?ml)$/.test(rel) || rel === "package.json";
  return text.split("\n").flatMap((line, i) => {
    /** @type {TextProblem[]} */
    const problems = [];
    const hidden = HIDDEN.exec(line);
    if (hidden) {
      const code = hidden[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
      problems.push({
        line: i + 1,
        message: `hidden character U+${code} at column ${hidden.index + 1}: it can conceal instructions from a reader. Delete it, or write it as an escape in code.`,
      });
    }
    const jargon = prose && JARGON.exec(line);
    if (jargon)
      problems.push({
        line: i + 1,
        message: `"${jargon[0]}" describes how the skill was made, not what it does. Say what the reader gets, for example "checks" or a check ID.`,
      });
    return problems;
  });
}

function main() {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT })
    .toString("utf8")
    .split("\0")
    .filter((f) => f && f !== "LICENSE" && !f.startsWith("tests/lint/fixtures/"));
  let failed = false;
  for (const rel of new Set(files)) {
    const full = path.join(ROOT, rel);
    if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
    for (const p of checkText(rel, fs.readFileSync(full, "utf8"))) {
      failed = true;
      process.stderr.write(`${rel}:${p.line} ${p.message}\n`);
    }
  }
  return failed ? 1 : 0;
}

module.exports = { checkText };

if (require.main === module) process.exit(main());
