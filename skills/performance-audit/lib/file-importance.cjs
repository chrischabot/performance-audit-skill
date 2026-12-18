"use strict";

/**
 * Ranks source files by how likely a serious performance problem is in them, for an audit that cannot read everything.
 *
 * The score multiplies how often a file changed, how many other files name it, and how much it loops, and prefers small
 * files a little, because the reading time is limited. It was chosen on one repository of 1,590 files that had been
 * audited completely: 36 units, a sixth of the code, held 54% of its high findings, and 60 units held 66%. The number of
 * loops alone was worse than chance. Other repositories can differ.
 */

const path = require("node:path");
const { gitTarget, rethrowRefused } = require("./safe-git.cjs");

const COMMITS = 2000;
/** A profile often calls most of the code hot, so its hot paths raise the score and do not decide alone. */
const HOT_FACTOR = 2;
const LOOPS = /\b(for|while|foreach|map|filter|reduce|loop)\b/gi;
const WORD = /[A-Za-z_]\w+/g;
/** Names that say nothing: the directory names the module. */
const GENERIC = /^(index|main|mod|lib|init|__init__|page|route|types?)$/i;

/**
 * How many of the last commits changed each file.
 * @param {string} repo
 */
function changeCounts(repo) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  let log = "";
  try {
    const args = ["log", "-n", String(COMMITS), "--name-only", "--format=", "-z"];
    log = gitTarget(repo, args, { maxBuffer: 256 * 1024 * 1024 }).toString("utf8");
  } catch (error) {
    rethrowRefused(error);
  }
  for (const name of log.split("\0").map((s) => s.trim())) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

/** @param {string} file */
function moduleName(file) {
  const stem = path.posix.basename(file).split(".")[0] ?? "";
  return GENERIC.test(stem) ? path.posix.basename(path.posix.dirname(file)) : stem;
}

/**
 * The files, the most important first.
 * @template {{ path: string; bytes: number; text: string }} F
 * @param {string} repo
 * @param {readonly F[]} files
 * @param {readonly RegExp[]} hotPaths
 * @returns {F[]}
 */
function byImportance(repo, files, hotPaths) {
  const changes = changeCounts(repo);
  /** @type {Map<string, number>} */
  const mentions = new Map();
  for (const f of files) for (const w of new Set(f.text.match(WORD))) mentions.set(w, (mentions.get(w) ?? 0) + 1);
  /** @param {F} f */
  const score = (f) =>
    (HOT_FACTOR ** Number(hotPaths.some((p) => p.test(f.path))) *
      (1 + (changes.get(f.path) ?? 0)) *
      Math.sqrt(1 + (mentions.get(moduleName(f.path)) ?? 0)) *
      Math.sqrt(1 + (f.text.match(LOOPS)?.length ?? 0))) /
    Math.sqrt(4 + f.bytes / 1000);
  return files
    .map((file) => ({ file, score: score(file) }))
    .sort((a, b) => b.score - a.score || (a.file.path < b.file.path ? -1 : 1))
    .map((r) => r.file);
}

module.exports = { byImportance };
