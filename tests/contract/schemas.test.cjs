"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Ajv = require("ajv/dist/2020").default;
const fc = require("fast-check");
const { DIRECTIONS } = require("../../skills/performance-audit/lib/benchmark-stats.cjs");
const { normaliseReview } = require("../../skills/performance-audit/lib/finding-rules.cjs");
const { withParts } = require("../../skills/performance-audit/lib/prompt-templates.cjs");
const vocab = require("../../skills/performance-audit/lib/vocabulary.cjs");

const SKILL = path.join(__dirname, "../../skills/performance-audit");
const read = (rel) => fs.readFileSync(path.join(SKILL, rel), "utf8");
const compile = (rel) => new Ajv({ strict: false, allErrors: true }).compile(JSON.parse(read(rel)));

/** The JSON example of a prompt, with one value picked where the prompt lists the choices as `a | b`. */
function exampleOf(rel) {
  const text = withParts(read(rel), { MARKER: "=== DATA ===", BUDGET: 1 });
  const example = JSON.parse(/```json\n([\s\S]*?)\n\s*```/.exec(text)[1]);
  const pick = (v) => {
    if (Array.isArray(v)) return v.map(pick);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pick(x)]));
    if (typeof v === "string" && /Part\.Entry/.test(v)) return "2.2";
    return typeof v === "string" && /^[\w-]+( \| [\w-]+)+$/.test(v) ? v.split(" | ")[0] : v;
  };
  return pick(example);
}

describe("schemas, prompts and scripts agree", () => {
  it("shows examples in the prompts that the schemas accept", () => {
    for (const [prompt, schema] of [
      ["diff-review/instructions.md", "diff-review/review-schema.json"],
      ["apply/instructions.md", "apply-schema.json"],
    ]) {
      const validate = compile(schema);
      assert.ok(validate(exampleOf(prompt)), `${prompt}: ${JSON.stringify(validate.errors, null, 1)}`);
    }
  });

  it("accepts a review in the script exactly when the schema accepts it", () => {
    const validate = compile("diff-review/review-schema.json");
    const good = exampleOf("diff-review/instructions.md");
    const [example] = good.findings;
    const field = fc.constantFrom(...Object.keys(example));
    const value = fc.oneof(fc.constant(undefined), fc.constantFrom("", "high", "13.17", "2.2", 0, -1, 7, null, []));
    fc.assert(
      fc.property(field, value, (key, v) => {
        const review = { ...good, findings: [{ ...example, line: 3, [key]: v }] };
        const schemaOk = validate(JSON.parse(JSON.stringify(review)));
        let scriptOk = true;
        try {
          normaliseReview(review);
        } catch {
          scriptOk = false;
        }
        // The schema may be stricter, because it steers the model. It may not accept what the script then rejects.
        // Paths outside the repository are the exception: that rule needs a lookahead, which model providers refuse.
        assert.ok(!schemaOk || scriptOk, `${key}=${JSON.stringify(v)} passes the schema and fails in the script`);
      }),
      { numRuns: 400 },
    );
  });

  it("lists exactly the words that the scripts accept", () => {
    const sorted = (list) => [...list].sort();
    const review = JSON.parse(read("diff-review/review-schema.json")).properties.findings.items.properties;
    const deep = JSON.parse(read("report-schema.json")).items.oneOf.map((o) => o.properties);
    const apply = JSON.parse(read("apply-schema.json"));
    for (const [actual, wanted] of [
      [review.severity.enum, vocab.SEVERITIES],
      [review.confidence.enum, vocab.CONFIDENCES],
      [review.change.enum, vocab.CHANGES],
      [review.impact_tier.enum, vocab.IMPACT_TIERS],
      [deep[0].severity.enum, [...vocab.SEVERITIES, "informational"]],
      [deep[0].impact_tier.enum, vocab.IMPACT_TIERS],
      [deep[1].impact_tier.enum, vocab.IMPACT_TIERS],
      [apply.$defs.measurement.properties.direction.enum, DIRECTIONS],
    ])
      assert.deepEqual(sorted(actual), sorted(wanted));
  });

  it("uses one pattern for check IDs in every schema", () => {
    const wanted = vocab.catalogueIdPattern();
    for (const schema of ["diff-review/review-schema.json", "apply-schema.json", "report-schema.json"])
      assert.ok(read(schema).includes(JSON.stringify(wanted)), schema);
  });
});
