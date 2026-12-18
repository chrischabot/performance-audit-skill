"use strict";

/** Seeds for the cross-unit passes that come from the repository itself: past performance fixes and stated budgets. */

const repoFiles = require("../lib/repo-files.cjs");
const targetFiles = require("../lib/target-files.cjs");
const { gitTarget, rethrowRefused } = require("../lib/safe-git.cjs");

// Commits naming past performance fixes for --history lens.
const PERF_COMMIT_RE =
  /\b(perf|performance|optimi[sz]\w*|speedup|speed[- ]up|faster|slow\w*|latency|throughput|n\+1|quadratic|o\(n\^?2\)|memory leak|memleak|oom|allocat\w*|gc pause|cach(?:e|ing)\b|stampede|(?:missing|add|composite|db|sql)\s+index|table scan|connection pool|backpressure|event loop|bottleneck|bundle size|cold[- ]start|batch(?:ing|ed)?|timeout|pool(?:ing)?|stream(?:ing)?)\b/i;

const PERF_INVARIANT_RE =
  /\b(must|never|always|only|invariant|guarantee|budget|slo|sla|under \d+\s?(ms|mb|kb|s)|p99|p95|zero[- ]alloc|bounded)\b/i;

const PERF_TOPIC_RE =
  /\b(latency|throughput|memory|heap|rss|alloc|query|queries|index|cache|timeout|queue|backpressure|bundle|startup|cold[- ]start|event loop|lock|pool|p99|p95|ms|mb|kb|o\(n|n\+1|streaming)\b/i;

const HISTORY_SNIPPET_BYTES = 2000;

/** @typedef {{ id: string; sha: string; subject: string; snippet: string }} HistorySeed */

/**
 * Extracts past performance-fix commits from the git history.
 * @param {string} repo
 * @param {number} [max]
 * @returns {{ commits: number; seeds: HistorySeed[]; reason: string | null }}
 */
function historySeeds(repo, max = 15) {
  let shallow = false;
  try {
    shallow = gitTarget(repo, ["rev-parse", "--is-shallow-repository"]).toString("utf8").trim() === "true";
  } catch (e) {
    rethrowRefused(e);
    return { commits: 0, seeds: [], reason: "no git history" };
  }
  let raw;
  try {
    raw = gitTarget(repo, ["log", "-n", "300", "--no-merges", "--format=%H%x1f%s%x1e"]).toString("utf8");
  } catch (e) {
    rethrowRefused(e);
    return { commits: 0, seeds: [], reason: "no git history" };
  }
  const rows = raw
    .split("\x1e")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [sha = "", subject = ""] = r.split("\x1f");
      return { sha, subject };
    });
  if (rows.length <= 1) return { commits: rows.length, seeds: [], reason: shallow ? "shallow clone" : "single commit" };
  /** @type {HistorySeed[]} */
  const seeds = [];
  for (const row of rows) {
    if (!PERF_COMMIT_RE.test(row.subject)) continue;
    if (/^(bump|chore\(deps\)|update dependency|merge )/i.test(row.subject)) continue;
    let diff = "";
    try {
      diff = gitTarget(repo, ["show", "--stat", "--patch", "-U2", row.sha], { maxBuffer: 4 * 1024 * 1024 }).toString(
        "utf8",
      );
    } catch {
      continue;
    }
    const outLines = [];
    let snippetBytes = 0;
    for (const line of diff.split("\n")) {
      const lb = Buffer.byteLength(line) + 1;
      if (outLines.length > 0 && snippetBytes + lb > HISTORY_SNIPPET_BYTES) break;
      outLines.push(line);
      snippetBytes += lb;
    }
    seeds.push({
      id: `H-${String(seeds.length + 1).padStart(3, "0")}`,
      sha: row.sha.slice(0, 12),
      subject: row.subject,
      snippet: outLines.join("\n"),
    });
    if (seeds.length >= max) break;
  }
  return {
    commits: rows.length,
    seeds,
    reason: seeds.length
      ? null
      : shallow
        ? "shallow clone (no matching perf commit)"
        : "no performance-fix commits found",
  };
}

/**
 * Extracts the performance invariants and budgets that the docs and profile files state.
 * @param {string} repo
 * @param {{ acceptLinks?: boolean; max?: number }} [options]
 */
function statedInvariants(repo, { acceptLinks = false, max = 30 } = {}) {
  const listed = repoFiles.listFiles(repo).files;
  const docFiles = listed
    .filter((f) =>
      /(^|\/)(README|PERFORMANCE-PROFILE|PERF|ARCHITECTURE|DESIGN|SLO|AGENTS|CLAUDE)[^/]*\.md$|^docs\/.*\.md$/i.test(f),
    )
    .slice(0, 40);
  /** @type {{ id: string; file: string; line: number; statement: string }[]} */
  const out = [];
  let bytes = 0;
  for (const file of docFiles) {
    const read = targetFiles.readTarget(repo, file, { maxBytes: 120000, acceptLinks });
    if (read.text === undefined) continue;
    for (const [i, raw] of read.text.split("\n").entries()) {
      const line = raw.trim();
      if (line.length < 25 || line.length > 300 || line.startsWith("#") || line.startsWith("```")) continue;
      if (PERF_INVARIANT_RE.test(line) && PERF_TOPIC_RE.test(line)) {
        bytes += Buffer.byteLength(line);
        if (bytes > 4096 || out.length >= max) return out;
        out.push({ id: `I-${String(out.length + 1).padStart(3, "0")}`, file, line: i + 1, statement: line });
      }
    }
  }
  return out;
}

module.exports = {
  PERF_COMMIT_RE,
  historySeeds,
  statedInvariants,
};
