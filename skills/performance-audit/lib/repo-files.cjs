"use strict";

/** Lists the files of an audited repository and answers scope and checkout questions about them. */

const fs = require("node:fs");
const path = require("node:path");
const { codeOf } = require("./errors.cjs");
const { gitTarget, rethrowRefused } = require("./safe-git.cjs");

/** Files read by the directory walk that replaces `git ls-files` outside a git checkout. */
const WALK_FILES = 200000;

const WALK_SKIP = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".tox",
  ".gradle",
  ".idea",
  "target",
  "dist",
  "build",
]);

const SHALLOW_NOTE =
  "The checkout is shallow: the history lens saw only the fetched commits. Run `git fetch --unshallow` for full history.";

const warned = new Set();

/**
 * @param {unknown} error
 * @param {string} who
 */
function gitStartWarning(error, who) {
  const code = codeOf(error);
  if (!/^(EPERM|EACCES|ENOENT|EAGAIN)$/.test(code)) return false;
  const text = `${who}: WARNING: git could not start (${code}): results needing git (tracked files, history, commit) may be partial.\n`;
  if (!warned.has(text)) {
    warned.add(text);
    process.stderr.write(text);
  }
  return true;
}

/**
 * @param {string} repo
 * @returns {{ files: string[]; source: "git" | "walk" }}
 */
function listFiles(repo) {
  try {
    const out = gitTarget(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      maxBuffer: 256 * 1024 * 1024,
    });
    const names = out.toString("utf8").split("\0").filter(Boolean);
    if (names.length) return { files: [...new Set(names)], source: "git" };
  } catch (error) {
    rethrowRefused(error);
    gitStartWarning(error, "plan-units");
  }
  /** @type {string[]} */
  const files = [];
  /** @param {string} rel */
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(repo, rel), { withFileTypes: true })) {
      if (files.length >= WALK_FILES) return;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!WALK_SKIP.has(entry.name)) walk(child);
      } else if (entry.isFile()) files.push(child);
    }
  };
  walk("");
  return { files, source: "walk" };
}

/** @param {string} repo */
function commitOf(repo) {
  try {
    return gitTarget(repo, ["rev-parse", "HEAD"]).toString().trim() || null;
  } catch (error) {
    rethrowRefused(error);
    return null;
  }
}

/** @param {string} repo */
function checkoutState(repo) {
  /** @param {string[]} args */
  const ask = (args) => {
    try {
      return gitTarget(repo, args, { maxBuffer: 256 * 1024 * 1024 }).toString("utf8");
    } catch (error) {
      rethrowRefused(error);
      return "";
    }
  };
  const hidden = ask(["ls-files", "-t", "-z"])
    .split("\0")
    .filter((e) => e.startsWith("S "))
    .map((e) => e.slice(2));
  return { shallow: ask(["rev-parse", "--is-shallow-repository"]).trim() === "true", skipWorktree: new Set(hidden) };
}

/** @param {import("./types").Checkout | null | undefined} checkout */
function checkoutGaps(checkout) {
  const { sparse = 0, lfs_pointers: pointers = 0, cold = 0, later = 0 } = checkout || {};
  const gaps = [];
  if (sparse > 0)
    gaps.push(`${sparse} tracked file${sparse === 1 ? " is" : "s are"} not in the worktree (sparse checkout).`);
  if (pointers > 0)
    gaps.push(
      `${pointers} file${pointers === 1 ? " is a Git LFS pointer" : "s are Git LFS pointers"}, not full content.`,
    );
  if (cold > 0)
    gaps.push(
      `${cold} file(s) outside the hot paths of the profile were not reviewed (--hot-only). A leak or a missing limit there is not in this report.`,
    );
  if (later > 0)
    gaps.push(
      `${later} file(s) did not fit into the time limit and were not reviewed. To go on with them, run the audit again into a new directory with --baseline <this directory>/baseline.json.`,
    );
  return gaps;
}

/**
 * Splits scope entries into included paths and `!`-prefixed excluded paths.
 * @param {string[]} scopes
 */
function scopeParts(scopes) {
  return {
    include: scopes.filter((s) => !s.startsWith("!")),
    exclude: scopes.filter((s) => s.startsWith("!")).map((s) => s.slice(1)),
  };
}

/**
 * @param {string} file
 * @param {string[]} scopes
 */
function inScope(file, scopes) {
  /** @param {string} s */
  const match = (s) => s === "." || s === "" || file === s || file.startsWith(`${s}/`);
  const { include, exclude } = scopeParts(scopes);
  return (!include.length || include.some(match)) && !exclude.some(match);
}

/**
 * @param {string[]} scopes
 * @param {(path: string) => string} [fmt]
 */
function scopeText(scopes, fmt = (s) => s) {
  const { include, exclude } = scopeParts(scopes);
  return `${include.length ? include.map(fmt).join(", ") : "the repository"}${exclude.length ? ` except ${exclude.map(fmt).join(", ")}` : ""}`;
}

module.exports = {
  SHALLOW_NOTE,
  checkoutGaps,
  checkoutState,
  commitOf,
  inScope,
  listFiles,
  scopeParts,
  scopeText,
};
