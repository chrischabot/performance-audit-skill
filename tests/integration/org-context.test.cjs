"use strict";

const assert = require("node:assert/strict");
const { describe } = require("node:test");
const { it } = require("node:test");
const org = require("../../skills/performance-audit/org-context.cjs");

describe("org-context", () => {
  it("parses valid topics, skips invalid topics, and matches by code word signals", () => {
    const md = [
      "# Performance context: Acme",
      "<!-- comment ignored -->",
      "## Orders table scale",
      "Signals: orders, line_items, checkout",
      "- `orders` has 80M rows in production; any unindexed query times out.",
      "",
      "## Missing signals",
      "- This topic should be skipped.",
      "",
      "## LLM budget",
      "Signals: prompt, openai, token",
      "- Prompt cache hit rate must stay above 85%.",
    ].join("\n");

    const ctx = org.fromText(".performance-audit/context.md", md);
    assert.equal(ctx.topics.length, 2);
    assert.deepEqual(ctx.skipped, ["Missing signals"]);

    const sec = org.contextSection(
      [{ path: "src/checkout.ts", text: "function checkout(orders) { return orders.length; }" }],
      ctx,
      "unit",
    );
    assert.deepEqual(sec.chosen, ["Orders table scale"]);
    assert.match(sec.text, /80M rows/);
    assert.ok(Buffer.byteLength(sec.text) <= org.ORG_LIMITS.bytes);
  });
});
