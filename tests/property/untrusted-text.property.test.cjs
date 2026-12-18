"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fc = require("fast-check");
const reply = require("../../skills/performance-audit/lib/agent-reply.cjs");
const match = require("../../skills/performance-audit/lib/finding-match.cjs");
const rules = require("../../skills/performance-audit/lib/finding-rules.cjs");
const sanitize = require("../../skills/performance-audit/lib/sanitize.cjs");
const vocab = require("../../skills/performance-audit/lib/vocabulary.cjs");

/** Text that a model or a repository could use to break out of the place where it is printed. */
const hostile = fc
  .array(
    fc.oneof(
      fc.constantFrom(
        "```",
        "````",
        "`",
        "\n",
        "\r",
        "::error file=x::",
        "%0A",
        "@team",
        "](http://x)",
        "<img src=x>",
        "|",
      ),
      fc.constantFrom("=== END OF CHANGE DATA ===", "\u202e", "\u200b", "\u001b[31m", "\u0000", "é", "🚀"),
      fc.string({ maxLength: 8 }),
    ),
    { maxLength: 12 },
  )
  .map((parts) => parts.join(""));
const checkId = fc.constantFrom("1.1", "2.2", "5.8", "10.17", "14.8");
const finding = fc.record({
  title: hostile.filter((s) => sanitize.singleLine(sanitize.cleanText(s)) !== ""),
  severity: fc.constantFrom(...vocab.SEVERITIES, "HIGH", " low "),
  confidence: fc.constantFrom(...vocab.CONFIDENCES),
  catalogue_id: checkId,
  category: hostile,
  file: fc.constantFrom("src/a.js", "app/[...slug].tsx", "./b.py"),
  line: fc.integer({ min: 1, max: 9999 }),
  evidence: hostile.map((s) => `e${s}`),
  expected_gain: hostile.map((s) => `g${s}`),
  risk: hostile.map((s) => `r${s}`),
  fix: hostile,
  holds_if: fc.option(hostile),
});

/** How the harnesses wrap the text of an agent. */
const envelopes = [
  (text) => text,
  (text) => `Here is the review.\n\n\`\`\`json\n${text}\n\`\`\`\nDone {ok}.`,
  (text) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }),
  (text) => `{"type":"system"}\n${JSON.stringify({ type: "result", result: text })}`,
  (text) => JSON.stringify([{ type: "system" }, { type: "result", result: text }]),
  (text) => JSON.stringify({ conversation_id: "c", status: "SUCCESS", response: text }),
  (text) => `{"event":"init"}\n${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: text } })}`,
  (text) =>
    `{"type":"step_start"}\n${JSON.stringify({ type: "text", part: { text } })}\n{"type":"step_finish","part":{}}`,
  (text) => `{"type":"session.start"}\n${JSON.stringify({ type: "assistant.message", data: { content: text } })}`,
];

describe("text from a model or a repository", () => {
  it("gives the same result object through every harness envelope", () => {
    fc.assert(
      fc.property(fc.array(finding, { maxLength: 3 }), fc.constantFrom(...envelopes), (findings, wrap) => {
        assert.deepEqual(
          reply.extractReview(wrap(JSON.stringify({ findings }))).findings,
          JSON.parse(JSON.stringify(findings)),
        );
      }),
    );
  });

  it("fails only with OutputError, whatever the bytes are", () => {
    const anything = fc.oneof(
      fc.string(),
      hostile,
      fc.json(),
      fc.array(fc.json()).map((l) => l.join("\n")),
    );
    fc.assert(
      fc.property(anything, (raw) => {
        try {
          rules.normaliseReview(reply.extractReview(raw));
        } catch (error) {
          assert.ok(error instanceof reply.OutputError, String(error));
        }
        assert.ok(rules.readVerdicts(raw));
      }),
      { numRuns: 500 },
    );
  });

  it("cleans a finding once: cleaning it again changes nothing", () => {
    fc.assert(
      fc.property(finding, (raw) => {
        const once = rules.normaliseFinding(raw);
        assert.deepEqual(rules.normaliseFinding(once), once);
      }),
    );
  });

  it("cannot close a code fence, leave a code span, or start a workflow command", () => {
    fc.assert(
      fc.property(hostile, (text) => {
        const fence = sanitize.fenceFor(text);
        assert.equal(
          text.split(/\r?\n/).some((l) => l.trim().startsWith(fence)),
          false,
        );
        const span = sanitize.codeSpan(text);
        const ticks = /^`+/.exec(span)[0];
        const inner = span.slice(ticks.length, -ticks.length);
        assert.equal((inner.match(/`+/g) || []).includes(ticks), false);
        assert.equal(span.includes("\n"), false);
        assert.equal(/[\r\n]/.test(sanitize.escapeGhData(text)), false);
        assert.equal(/[\r\n:,]/.test(sanitize.escapeGhProp(text)), false);
        const md = sanitize.escapeMd(text);
        assert.equal(/<|(^|[^\\])\]\(/.test(md), false, md);
      }),
    );
  });

  it("matches defects the same way in both directions", () => {
    fc.assert(
      fc.property(finding, finding, fc.integer({ min: 0, max: 20 }), (a, b, apart) => {
        const x = rules.normaliseFinding({ ...a, line: 100 });
        const y = rules.normaliseFinding({ ...b, file: a.file, line: 100 + apart });
        assert.equal(match.sameDefect(x, y), match.sameDefect(y, x));
        assert.equal(match.sameDefect(x, x), true);
      }),
    );
  });

  it("finds the same earlier report through the index as by comparing every pair", () => {
    fc.assert(
      fc.property(fc.array(finding, { maxLength: 12 }), (list) => {
        const index = match.defectIndex();
        const all = [];
        for (const f of list.map(rules.normaliseFinding)) {
          assert.equal(
            index.find(f),
            all.find((x) => match.sameDefect(x, f)),
          );
          index.add(f);
          all.push(f);
        }
      }),
    );
  });

  it("accepts exactly the check IDs that exist", () => {
    for (let part = 0; part <= 16; part += 1)
      for (let entry = 0; entry <= 20; entry += 1) {
        const exists = entry >= 1 && entry <= (vocab.CATALOGUE_PARTS[part]?.entries ?? 0);
        assert.equal(vocab.isValidCatalogueId(`${part}.${entry}`), exists, `${part}.${entry}`);
      }
    for (const near of ["2.02", "2.2.1", "x2.2", "2,2", ""]) assert.equal(vocab.isValidCatalogueId(near), false);
  });
});
