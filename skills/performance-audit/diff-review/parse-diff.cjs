"use strict";

/** Parses and prints unified git diffs with hunk-exact line numbers. */

/** @typedef {{ oldStart: number; oldCount: number; start: number; count: number; lines: string[] }} Hunk */
/**
 * @typedef {object} DiffFile
 * @property {string} oldPath
 * @property {string} path
 * @property {boolean} binary
 * @property {boolean} deleted
 * @property {string[]} headerLines the lines before the first hunk
 * @property {Hunk[]} hunks
 */

/** @type {Readonly<Record<string, number>>} */
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** @param {string} raw */
function unquoteGitPath(raw) {
  const s = raw.trim();
  if (!(s.startsWith('"') && s.endsWith('"'))) return s;
  /** @type {number[]} */
  const bytes = [];
  // Text between escapes is taken as one piece: a character outside the basic plane is two JavaScript units.
  for (const [piece, octal, letter] of s.slice(1, -1).matchAll(/\\([0-7]{3})|\\([abtnvfr"\\])|[^\\]+|\\/g)) {
    if (octal) bytes.push(Number.parseInt(octal, 8));
    else if (letter) bytes.push(ESCAPES[letter] ?? 0);
    else bytes.push(...Buffer.from(piece, "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * @param {string} p
 * @param {string} prefix
 */
function stripDiffPrefix(p, prefix) {
  const unq = unquoteGitPath(p);
  return unq.startsWith(prefix) ? unq.slice(prefix.length) : unq;
}

/** @param {string} line */
function parseDiffGitHeader(line) {
  const rest = line.slice("diff --git ".length);
  /** @type {string[]} */
  const tokens = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === " ") i += 1;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let j = i + 1;
      while (j < rest.length) {
        if (rest[j] === "\\") j += 2;
        else if (rest[j] === '"') {
          j += 1;
          break;
        } else j += 1;
      }
      tokens.push(rest.slice(i, j));
      i = j;
    } else if (tokens.length === 0) {
      // Unquoted path may contain spaces: split on " b/" or ' "b/'
      const sep = rest.indexOf(" b/", i);
      const qsep = rest.indexOf(' "b/', i);
      const cut = sep >= 0 && (qsep < 0 || sep < qsep) ? sep : qsep;
      if (cut < 0) {
        tokens.push(rest.slice(i));
        break;
      }
      tokens.push(rest.slice(i, cut));
      i = cut + 1;
    } else {
      tokens.push(rest.slice(i));
      break;
    }
  }
  return {
    oldPath: tokens[0] ? stripDiffPrefix(tokens[0], "a/") : "",
    path: tokens[1] ? stripDiffPrefix(tokens[1], "b/") : "",
  };
}

/**
 * @param {DiffFile} file
 * @param {string} line
 */
function readHeaderLine(file, line) {
  file.headerLines.push(line);
  if (line.startsWith("deleted file mode ")) file.deleted = true;
  else if (line === "+++ /dev/null" || line.startsWith("+++ /dev/null\t")) file.deleted = true;
  else if (line.startsWith("+++ ")) {
    file.path = stripDiffPrefix(line.slice(4).replace(/\t$/, ""), "b/");
  } else if (line.startsWith("--- ") && line !== "--- /dev/null" && !line.startsWith("--- /dev/null\t")) {
    file.oldPath = stripDiffPrefix(line.slice(4).replace(/\t$/, ""), "a/");
  } else if (line.startsWith("rename from ")) {
    file.oldPath = unquoteGitPath(line.slice("rename from ".length));
  } else if (line.startsWith("rename to ")) {
    file.path = unquoteGitPath(line.slice("rename to ".length));
  } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
    file.binary = true;
  }
}

/** @param {string} text */
function parseDiff(text) {
  /** @type {DiffFile[]} */
  const files = [];
  /** @type {DiffFile | null} */
  let file = null;
  /** @type {Hunk | null} */
  let hunk = null;
  let oldLeft = 0;
  let newLeft = 0;

  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  for (const line of lines) {
    // Counting the lines of the hunk keeps an added `++ b/x` or a removed `-- x` from reading as a header.
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      hunk.lines.push(line);
      if (line.startsWith("+")) newLeft -= 1;
      else if (line.startsWith("-")) oldLeft -= 1;
      else if (line.startsWith(" ")) {
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      file = { ...parseDiffGitHeader(line), binary: false, deleted: false, headerLines: [line], hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;

    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      oldLeft = Number(m[2] ?? 1);
      newLeft = Number(m[4] ?? 1);
      hunk = { oldStart: Number(m[1]), oldCount: oldLeft, start: Number(m[3]), count: newLeft, lines: [line] };
      file.hunks.push(hunk);
    } else if (hunk) {
      if (line.startsWith("\\")) hunk.lines.push(line);
    } else {
      readHeaderLine(file, line);
    }
  }
  for (const f of files) {
    if (f.deleted && (!f.path || f.path === "/dev/null") && f.oldPath) f.path = f.oldPath;
  }
  return files;
}

/**
 * @param {Hunk} hunk
 * @param {boolean} lineNumbers
 * @param {boolean} deleted
 */
function formatHunk(hunk, lineNumbers, deleted) {
  if (!lineNumbers) return hunk.lines.join("\n");
  const [header = "", ...body] = hunk.lines;
  const out = [header];
  let headLine = hunk.start;
  let oldLine = hunk.oldStart;
  for (const l of body) {
    if (l.startsWith("+")) {
      out.push(`${String(headLine).padStart(5)} ${l}`);
      headLine += 1;
    } else if (l.startsWith(" ")) {
      out.push(`${String(headLine).padStart(5)} ${l}`);
      headLine += 1;
      oldLine += 1;
    } else if (deleted && l.startsWith("-")) {
      out.push(`${String(oldLine).padStart(5)} ${l}`);
      oldLine += 1;
    } else {
      out.push(l);
      if (l.startsWith("-")) oldLine += 1;
    }
  }
  return out.join("\n");
}

/**
 * @param {DiffFile} file
 * @param {boolean} lineNumbers
 */
function formatDiffFile(file, lineNumbers) {
  return [...file.headerLines, ...file.hunks.map((h) => formatHunk(h, lineNumbers, file.deleted))].join("\n");
}

/**
 * @param {Hunk} h
 * @param {boolean} deleted
 * @returns {import("../lib/types").LineRange}
 */
function hunkRange(h, deleted) {
  if (deleted) return [h.oldStart, h.oldStart + Math.max(h.oldCount - 1, 0)];
  return [h.start, h.start + Math.max(h.count - 1, 0)];
}

module.exports = {
  formatDiffFile,
  formatHunk,
  hunkRange,
  parseDiff,
};
