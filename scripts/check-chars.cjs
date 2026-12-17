#!/usr/bin/env node
"use strict";

/**
 * Scans all text files in the repository for hidden Unicode characters that can conceal
 * prompt-injection or misleading instructions: bidirectional overrides/isolates, zero-width
 * characters, BOMs, line/paragraph separators, and unexpected control characters.
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKIP_DIRS = new Set([".git", "node_modules"]);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|otf|wasm|bin|exe|so|dylib|dll)$/i;

// Disallow bidi overrides/isolates, zero-width chars, BOM, line/paragraph sep, C0/C1 controls (except \t \n \r).
const BAD_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && !BINARY_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

function scanRepo(root = ROOT) {
  const hits = [];
  for (const file of walk(root)) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      BAD_CHAR_RE.lastIndex = 0;
      let m;
      while ((m = BAD_CHAR_RE.exec(line)) !== null) {
        const cp = m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
        hits.push({ file: rel, line: idx + 1, col: m.index + 1, codepoint: `U+${cp}` });
      }
    });
  }
  return hits;
}

function main() {
  const hits = scanRepo(ROOT);
  if (hits.length) {
    for (const h of hits) {
      process.stderr.write(`check-chars: ${h.file}:${h.line}:${h.col} forbidden character ${h.codepoint}\n`);
    }
    return 1;
  }
  process.stdout.write("check-chars: OK (no hidden or bidirectional control characters)\n");
  return 0;
}

module.exports = { BAD_CHAR_RE, main, scanRepo };

if (require.main === module) process.exit(main());
