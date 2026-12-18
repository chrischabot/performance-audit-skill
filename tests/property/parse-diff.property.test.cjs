"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const fc = require("fast-check");
const { formatDiffFile, parseDiff } = require("../../skills/performance-audit/diff-review/parse-diff.cjs");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diff-property-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const side of ["a", "b"]) fs.mkdirSync(path.join(dir, side));

/** Source lines that look like diff syntax: the parser must not take them for headers. */
const line = fc.oneof(
  fc.constantFrom(
    "++i;",
    "--i;",
    "++ /dev/null",
    "-- a/x",
    "@@ -1 +1 @@",
    "diff --git a/x b/x",
    "\\ No newline",
    "",
    " x",
  ),
  fc.string({ maxLength: 6 }).map((s) => s.replace(/[\r\n\0]/g, "")),
);
const text = fc
  .tuple(fc.array(line, { maxLength: 14 }), fc.boolean())
  .map(([l, end]) => l.join("\n") + (end ? "\n" : ""));
const name = fc.constantFrom(
  "plain.js",
  "with space.js",
  "app/[...slug].tsx",
  "tab\there.js",
  'quo"te.js',
  "é-🚀.js",
  "back\\slash.js",
);

/** @returns {string} what `git diff` prints for one file that changed from `before` to `after` */
function realDiff(file, before, now) {
  for (const [side, content] of [
    ["a", before],
    ["b", now],
  ]) {
    fs.rmSync(path.join(dir, side), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(dir, side, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, side, file), content);
  }
  try {
    execFileSync("git", ["diff", "--no-index", "--no-prefix", "-U2", "--", "a", "b"], { cwd: dir, stdio: "pipe" });
    return "";
  } catch (error) {
    return error.stdout.toString("utf8");
  }
}

describe("parseDiff on real git output", () => {
  it("prints each added and kept line with its number in the new file, for any content and any path", () => {
    fc.assert(
      fc.property(name, text, text, (file, before, now) => {
        const diff = realDiff(file, before, now);
        if (!diff) return;
        const files = parseDiff(diff);
        assert.equal(files.length, 1);
        assert.equal(files[0].path, file);
        assert.equal(files[0].deleted, false);
        const newLines = now.split("\n");
        const shown = formatDiffFile(files[0], true).split("\n").slice(files[0].headerLines.length);
        const numbered = shown.flatMap((l) => /^ *(\d+) [+ ](.*)$/.exec(l) ?? []).length;
        assert.ok(numbered > 0 || now === "");
        for (const l of shown) {
          const m = /^ *(\d+) [+ ](.*)$/.exec(l);
          if (m && l.length >= 7) assert.equal(newLines[Number(m[1]) - 1], m[2]);
        }
        const added = files[0].hunks.flatMap((h) => h.lines.slice(1)).filter((l) => l.startsWith("+")).length;
        const removed = files[0].hunks.flatMap((h) => h.lines.slice(1)).filter((l) => l.startsWith("-")).length;
        const count = (t) => (t === "" ? 0 : t.split("\n").length - (t.endsWith("\n") ? 1 : 0));
        assert.equal(count(before) - removed + added, count(now));
      }),
      { numRuns: 120 },
    );
  });
});
