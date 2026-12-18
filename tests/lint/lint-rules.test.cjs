"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { lintText } = require("../../scripts/lint/rules.cjs");
const { checkShape } = require("../../scripts/lint/shape.cjs");
const { checkText } = require("../../scripts/lint/text.cjs");

const FIXTURES = path.join(__dirname, "fixtures");
const lintAs = (dir, name) =>
  lintText(`skills/performance-audit/${name}`, fs.readFileSync(path.join(FIXTURES, dir, name), "utf8"));

describe("repository lint rules", () => {
  for (const name of fs.readdirSync(path.join(FIXTURES, "bad"))) {
    const rule = path.basename(name, ".cjs");
    it(`${rule} rejects its bad example once and says how to fix it`, () => {
      const problems = lintAs("bad", name);
      assert.deepEqual([...new Set(problems.map((p) => p.rule))], [rule]);
      assert.match(problems[0].message, /\b(Use|Move|Require|Build|Compare)\b/);
    });
  }

  it("accepts correct code", () => assert.deepEqual(lintAs("good", "clean.cjs"), []));

  it("finds hidden characters and origin-story words, and allows the catalogue_id field", () => {
    const rlo = String.fromCharCode(0x202e);
    assert.match(checkText("a.md", `x\nab${rlo}cd`)[0].message, /U\+202E at column 3/);
    assert.equal(checkText("a.md", "the 164-entry Catalogue").length, 1);
    assert.deepEqual(checkText("a.md", "Set `catalogue_id` to `2.2`."), []);
    assert.deepEqual(checkText("a.cjs", "const CATALOGUE_PARTS = 1;"), []);
  });

  it("finds silenced checks, unfinished work, long modules and stray documents", () => {
    const one = (rel, text) => checkShape(rel, text).join("\n");
    assert.match(one("skills/a.cjs", "// @ts-ignore"), /silences a check/);
    assert.match(one("skills/a.cjs", "/** @param {any} x */"), /gives up type checking/);
    assert.match(one("skills/a.cjs", `// ${"TO"}DO later`), /unfinished work/);
    assert.match(one("skills/a.cjs", "\n".repeat(800)), /801 lines, more than 800/);
    assert.match(one("skills/NOTES.txt.md", "x"), /stray document/);
    assert.match(one("notes.md", "x"), /stray document/);
    for (const [rel, text] of [
      ["skills/a.cjs", "/** @param {unknown} x */"],
      ["tests/a.test.cjs", "\n".repeat(900)],
      ["docs/a.md", "x"],
      ["skills/performance-audit/NEW-CHECKS.md", "x"],
    ])
      assert.equal(one(rel, text), "", rel);
  });
});
