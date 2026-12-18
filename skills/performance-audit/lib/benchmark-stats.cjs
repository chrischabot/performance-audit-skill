"use strict";

/** Decides from raw samples whether a change is an improvement, a regression, or noise. */

/** @typedef {"lower_is_better" | "higher_is_better"} Direction */
/** @typedef {{ verdict: "improved" | "regressed" | "noise"; before: number; after: number; change: number | null; p: number | null }} Comparison */
/** @typedef {{ before: readonly number[]; after: readonly number[]; direction: Direction; deterministic?: boolean; minChange?: number }} Samples */

const DIRECTIONS = Object.freeze(/** @type {const} */ (["lower_is_better", "higher_is_better"]));
/** With 5 samples on each side, the most extreme order has p = 1/252, so 0.01 is reachable but not by luck. */
const MIN_SAMPLES = 5;
const ALPHA = 0.01;
/** A win needs strong proof. A regression needs only suspicion: missing one costs the user more than a second look. */
const SUSPECT_ALPHA = 0.1;
const SUSPECT_CHANGE = 0.05;
/** How much worse the worst samples may get while the median improves. */
const TAIL_SLACK = 0.25;
/** The largest sample count for the exact distribution; larger sets use the normal approximation. */
const EXACT_SAMPLES = 25;

/** @param {readonly number[]} values */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const high = sorted[mid] ?? Number.NaN;
  return sorted.length % 2 ? high : ((sorted[mid - 1] ?? Number.NaN) + high) / 2;
}

/**
 * The rank of each value among all of them, times two so that the shared rank of tied values is a whole number.
 * @param {readonly number[]} all
 * @returns {Map<number, number>}
 */
function doubledRanks(all) {
  const sorted = [...all].sort((a, b) => a - b);
  /** @type {Map<number, number>} */
  const ranks = new Map();
  for (const v of sorted) if (!ranks.has(v)) ranks.set(v, sorted.indexOf(v) + 1 + sorted.lastIndexOf(v) + 1);
  return ranks;
}

/**
 * The share of all ways to pick `low.length` of the samples whose ranks add up to no more than those of `low`.
 * @param {readonly number[]} low
 * @param {readonly number[]} high
 */
function exactProbability(low, high) {
  const all = [...low, ...high];
  const ranks = doubledRanks(all);
  /** @param {readonly number[]} list */
  const sumOf = (list) => list.reduce((sum, v) => sum + (ranks.get(v) ?? 0), 0);
  const total = sumOf(all);
  // ways[k][s]: how many sets of k samples have the rank sum s.
  const ways = Array.from({ length: low.length + 1 }, () => new Array(total + 1).fill(0));
  const [none] = ways;
  if (none) none[0] = 1;
  for (const v of all) {
    const rank = ranks.get(v) ?? 0;
    for (let k = low.length; k >= 1; k -= 1)
      for (let s = total; s >= rank; s -= 1) {
        const row = ways[k];
        if (row) row[s] += ways[k - 1]?.[s - rank];
      }
  }
  const sums = ways[low.length] ?? [];
  const add = (/** @type {number} */ a, /** @type {number} */ b) => a + b;
  return sums.slice(0, sumOf(low) + 1).reduce(add, 0) / sums.reduce(add, 0);
}

/** @param {number} z */
function normalTail(z) {
  // Abramowitz and Stegun 26.2.17, absolute error below 7.5e-8.
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = (Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)) * poly;
  return z >= 0 ? tail : 1 - tail;
}

/**
 * One-sided Mann-Whitney test: the probability of samples this far below `high`, when both come from one distribution.
 * It compares ranks, so one slow outlier cannot make or hide a result.
 * @param {readonly number[]} low
 * @param {readonly number[]} high
 */
function probabilityLower(low, high) {
  const n = low.length;
  const m = high.length;
  if (n <= EXACT_SAMPLES && m <= EXACT_SAMPLES) return exactProbability(low, high);
  let u = 0;
  for (const a of low) for (const b of high) u += a > b ? 1 : a === b ? 0.5 : 0;
  /** @type {Map<number, number>} */
  const groups = new Map();
  for (const v of [...low, ...high]) groups.set(v, (groups.get(v) ?? 0) + 1);
  const all = n + m;
  const tieTerm = [...groups.values()].reduce((sum, t) => sum + (t ** 3 - t), 0) / (all * (all - 1));
  const sd = Math.sqrt(((n * m) / 12) * (all + 1 - tieTerm));
  return sd === 0 ? 1 : normalTail(((n * m) / 2 - u - 0.5) / sd);
}

/**
 * Compares samples of one metric before and after a change.
 *
 * A timing needs MIN_SAMPLES on each side, a rank test below ALPHA, and a median change of at least `minChange`.
 * A deterministic metric (query count, bytes, allocations) needs no rank test, only
 * values that agree with each other and the same minimum change.
 * @param {Samples} samples
 * @returns {Comparison}
 */
function compareSamples({ before, after, direction, deterministic = false, minChange = 0.02 }) {
  if (![...before, ...after].every((v) => Number.isFinite(v) && v >= 0))
    throw new Error("samples must be finite numbers that are not negative");
  const needed = deterministic ? 1 : MIN_SAMPLES;
  if (before.length < needed || after.length < needed)
    throw new Error(`needs at least ${needed} sample(s) before and after (has ${before.length} and ${after.length})`);
  if (deterministic && (new Set(before).size > 1 || new Set(after).size > 1))
    throw new Error("the samples of a deterministic metric must all be equal: record it as a timing instead");
  const b = median(before);
  const a = median(after);
  const change = b === 0 ? null : (a - b) / b;
  const better = direction === "lower_is_better" ? a < b : a > b;
  const verdict = better ? "improved" : "regressed";
  if (a === b) return { verdict: "noise", before: b, after: a, change, p: null };
  const large = change === null || Math.abs(change) >= minChange;
  if (deterministic) return { verdict: large ? verdict : "noise", before: b, after: a, change, p: null };
  const p = a < b ? probabilityLower(after, before) : probabilityLower(before, after);
  return { verdict: p < ALPHA && large ? verdict : "noise", before: b, after: a, change, p };
}

/**
 * Whether a metric may have got worse, for metrics that the change was not meant to improve.
 * @param {Comparison} result
 * @param {Direction} direction
 */
function mayBeWorse({ before, after, change, p }, direction) {
  if (direction === "lower_is_better" ? after <= before : after >= before) return false;
  if (change === null || p === null) return true;
  return Math.abs(change) >= SUSPECT_CHANGE || p < SUSPECT_ALPHA;
}

/**
 * The slow end of the samples: the 95th percentile, which is the worst sample when there are fewer than 20.
 * @param {readonly number[]} values
 * @param {Direction} direction
 */
function worstOf(values, direction) {
  const worstFirst = [...values].sort((a, b) => (direction === "lower_is_better" ? b - a : a - b));
  return worstFirst[Math.floor(values.length * 0.05)] ?? Number.NaN;
}

/**
 * Whether the slow end got clearly worse. A median can halve while one request in twenty takes fifty times longer.
 * @param {Samples} samples
 */
function tailGotWorse({ before, after, direction }) {
  const b = worstOf(before, direction);
  const a = worstOf(after, direction);
  return direction === "lower_is_better" ? a > b * (1 + TAIL_SLACK) : a < b * (1 - TAIL_SLACK);
}

module.exports = { DIRECTIONS, compareSamples, mayBeWorse, probabilityLower, tailGotWorse, worstOf };
