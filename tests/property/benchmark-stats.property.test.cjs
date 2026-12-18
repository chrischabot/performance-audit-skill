"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fc = require("fast-check");
const { compareSamples, probabilityLower } = require("../../skills/performance-audit/lib/benchmark-stats.cjs");

const samples = fc.array(fc.double({ min: 0.001, max: 1e6, noNaN: true }), { minLength: 5, maxLength: 12 });
const direction = fc.constantFrom("lower_is_better", "higher_is_better");
const opposite = { improved: "regressed", regressed: "improved", noise: "noise" };

describe("benchmark-stats", () => {
  it("gives the exact Mann-Whitney probabilities of published tables", () => {
    // U = 0 for n = m = 5 is 1 of C(10,5) = 252 orders; U = 1 adds one more.
    assert.equal(probabilityLower([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]), 1 / 252);
    assert.equal(probabilityLower([1, 2, 3, 4, 6], [5, 7, 8, 9, 10]), 2 / 252);
    // U = 13 is the tabled critical value for n = m = 8 at 0.05 two-sided: P(U <= 13) = 0.0249.
    const low = [1, 2, 3, 4, 5, 9, 11, 14];
    const high = [6, 7, 8, 10, 12, 13, 15, 16];
    assert.equal(probabilityLower(low, high).toFixed(4), "0.0249");
  });

  it("agrees with counting every order by hand on small samples", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 6, maxLength: 6 }), (values) => {
        const u = (picked) =>
          picked.reduce((n, i) => n + values.filter((v, j) => !picked.includes(j) && values[i] > v).length, 0) +
          picked.reduce((n, i) => n + values.filter((v, j) => !picked.includes(j) && values[i] === v).length, 0) / 2;
        const observed = u([0, 1, 2]);
        let atMost = 0;
        let total = 0;
        for (let i = 0; i < 6; i += 1)
          for (let j = i + 1; j < 6; j += 1)
            for (let k = j + 1; k < 6; k += 1) {
              total += 1;
              if (u([i, j, k]) <= observed) atMost += 1;
            }
        assert.ok(Math.abs(probabilityLower(values.slice(0, 3), values.slice(3)) - atMost / total) < 1e-12);
      }),
    );
  });

  it("stays exact when values are tied, as they are with a coarse timer", () => {
    // C(6,1) of C(10,5) picks have a rank sum as low: 6 / 252. The normal approximation gives 0.00998 and calls it a win.
    const after = [10, 10, 10, 10, 100];
    const before = [100, 100, 100, 100, 100];
    assert.ok(Math.abs(probabilityLower(after, before) - 6 / 252) < 1e-12);
    assert.equal(compareSamples({ before, after, direction: "lower_is_better" }).verdict, "noise");
  });

  it("reverses the verdict when before and after swap, and when the direction swaps", () => {
    fc.assert(
      fc.property(samples, samples, direction, (before, after, dir) => {
        const forward = compareSamples({ before, after, direction: dir, minChange: 0 }).verdict;
        assert.equal(
          compareSamples({ before: after, after: before, direction: dir, minChange: 0 }).verdict,
          opposite[forward],
        );
        const other = dir === "lower_is_better" ? "higher_is_better" : "lower_is_better";
        assert.equal(compareSamples({ before, after, direction: other, minChange: 0 }).verdict, opposite[forward]);
      }),
    );
  });

  it("never calls identical samples a change, and does not depend on sample order or unit", () => {
    fc.assert(
      fc.property(samples, samples, direction, (before, after, dir) => {
        assert.equal(compareSamples({ before, after: before, direction: dir }).verdict, "noise");
        const base = compareSamples({ before, after, direction: dir }).verdict;
        assert.equal(
          compareSamples({ before: [...before].reverse(), after: [...after].sort(), direction: dir }).verdict,
          base,
        );
        const scale = (list) => list.map((v) => v * 1024);
        assert.equal(compareSamples({ before: scale(before), after: scale(after), direction: dir }).verdict, base);
      }),
    );
  });

  it("accepts pure noise as an improvement in fewer than 2% of trials", () => {
    let accepted = 0;
    fc.assert(
      fc.property(fc.array(fc.double({ min: 90, max: 110, noNaN: true }), { minLength: 20, maxLength: 20 }), (v) => {
        const verdict = compareSamples({
          before: v.slice(0, 10),
          after: v.slice(10),
          direction: "lower_is_better",
        }).verdict;
        if (verdict === "improved") accepted += 1;
      }),
      { numRuns: 2000, seed: 7 },
    );
    assert.ok(accepted < 40, `${accepted} of 2000`);
  });
});
