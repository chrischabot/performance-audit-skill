#!/usr/bin/env node
"use strict";

/**
 * Advises which performance audit workflow and passes to run on a repository, estimates agents and wall time,
 * inspects Part 1 measurement/benchmark readiness, detects domain signals across Parts 4–13, and ranks units
 * for an optional second pass (--second-pass).
 *
 * Reads the repository only; executes zero target code and makes zero network requests. Node built-ins only.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cliMain, readArgs } = require("./lib/cli.cjs");
const measurementTools = require("./lib/measurement-tools.cjs");
const repoFiles = require("./lib/repo-files.cjs");
const targetFiles = require("./lib/target-files.cjs");
const timeBudget = require("./lib/time-budget.cjs");
const planner = require("./unit-review/plan-units.cjs");
const repoEvidence = require("./unit-review/repo-evidence.cjs");

const COST = Object.freeze({
  // From an audit of 212 units: 396 agents, 2.8 findings and 3.2 leads or open items for a unit.
  itemsPerUnit: 3.6,
  findingsPerUnit: 2.8,
  /** Findings that the cross-unit passes add, for each finding of the units. */
  crossFindings: 0.5,
  crossItemsPerPrompt: 40,
  hotpathFlows: 14,
  unitsPerVariant: 5,
  sixPhaseAgentsPerUnit: 2.2,
});

const DB_WORDS =
  /\b(select|insert|update|delete|prisma|drizzle|sequelize|typeorm|knex|sqlalchemy|gorm|sqlx|diesel|rusqlite|pg|postgres|mysql|sqlite|mongo|transaction|create_index|query)\b/gi;

const CACHE_WORDS = /\b(redis|memcached|valkey|lru|lfu|cache|memoize|ttl|singleflight|invalidate|evict)\b/gi;

const ASYNC_WORDS =
  /\b(async|await|promise\.all|tokio|mutex|rwlock|channel|goroutine|semaphore|worker|threadpool|spawn)\b/gi;

const NET_WORDS = /\b(fetch|axios|reqwest|httpx|grpc|websocket|sse|keepalive|retry|backoff|protobuf|graphql)\b/gi;

const LLM_WORDS =
  /\b(openai|anthropic|gemini|chat\.completions|messages\.create|prompt_cache|cache_control|tool_call|tool_use|system_prompt|embedding)\b/gi;

const FRONTEND_WORDS =
  /\b(react|usememo|useeffect|getboundingclientrect|offsetheight|virtualiz|next\/|vite|requestanimationframe)\b/gi;

const ROUTE_WORDS =
  /\b(?:router|app|r|mux|e|api|group|srv|server)\.(?:get|post|put|patch|delete|all|route|handle)\s*\(|@(?:Get|Post|Put|Patch|Delete)Mapping|@(?:app|router)\.(?:route|get|post|put|delete)\b/gi;

const READ_BYTES = 400000;

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: ["--repo", "--request", "--second-pass", "--plan", "--minutes", "--parallel"],
    lists: ["--scope", "--exclude"],
    flags: ["--json", "--accept-symlinks", "--skip-symlinks"],
  });
  const opts = {
    repo: path.resolve(args.value("--repo") ?? process.cwd()),
    request: args.choice("--request", ["audit", "change", "deep", "apply"], "audit"),
    scope: args.list("--scope"),
    exclude: args.list("--exclude"),
    minutes: args.integer("--minutes", 60, 0),
    parallel: args.integer("--parallel", 8),
    json: args.flag("--json"),
    secondPass: args.value("--second-pass"),
    plan: args.value("--plan"),
    acceptSymlinks: args.flag("--accept-symlinks"),
    skipSymlinks: args.flag("--skip-symlinks"),
  };
  targetFiles.checkLinkChoice(opts);
  if (Boolean(opts.secondPass) !== Boolean(opts.plan)) throw new Error("--second-pass and --plan go together");
  return opts;
}

/**
 * @param {string} repo
 * @param {string[]} files
 * @param {boolean} acceptLinks
 */
function scanSignals(repo, files, acceptLinks) {
  const counts = { db: 0, cache: 0, async: 0, net: 0, llm: 0, frontend: 0, routes: 0 };
  let hotFiles = 0;
  for (const file of files) {
    const { text } = targetFiles.readTarget(repo, file, { maxBytes: READ_BYTES, acceptLinks });
    if (text === undefined) continue;
    /** @param {RegExp} words */
    const hits = (words) => (text.match(words) ?? []).length;
    const db = hits(DB_WORDS);
    const cache = hits(CACHE_WORDS);
    const asyncC = hits(ASYNC_WORDS);
    const net = hits(NET_WORDS);
    const llm = hits(LLM_WORDS);
    counts.db += db;
    counts.cache += cache;
    counts.async += asyncC;
    counts.net += net;
    counts.llm += llm;
    counts.frontend += hits(FRONTEND_WORDS);
    counts.routes += hits(ROUTE_WORDS);
    if (db + cache + asyncC + net + llm >= 12) hotFiles += 1;
  }
  return { ...counts, hotFiles };
}

/** @typedef {{ findings?: import("./lib/types").Finding[]; leads?: { from: string }[]; open?: { from: string }[] }} UnitFindings */

/**
 * @param {string} findingsFile
 * @param {string} planFile
 */
function rankSecondPass(findingsFile, planFile) {
  const findings = /** @type {UnitFindings} */ (JSON.parse(fs.readFileSync(findingsFile, "utf8")));
  const plan = /** @type {import("./lib/types").Plan} */ (JSON.parse(fs.readFileSync(planFile, "utf8")));
  const scores = new Map(plan.units.map((u) => [u.id, 0]));
  /**
   * @param {string | undefined} unit
   * @param {number} points
   */
  const add = (unit, points) => {
    const score = unit === undefined ? undefined : scores.get(unit);
    if (unit !== undefined && score !== undefined) scores.set(unit, score + points);
  };
  for (const l of findings.leads || []) add(l.from, 2);
  for (const o of findings.open || []) add(o.from, 3);
  for (const f of findings.findings || [])
    add(f.unit, (f.confidence === "high" ? 1 : 3) + (f.severity === "critical" || f.severity === "high" ? 2 : 0));
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const pickCount = Math.max(1, Math.ceil(ranked.length / 3));
  return { ranked: ranked.slice(0, pickCount).map(([id, score]) => ({ id, score })), total: ranked.length };
}

/** @param {ReturnType<typeof parseArgs>} opts */
function advise(opts) {
  if (opts.secondPass && opts.plan) return { mode: "second-pass", ...rankSecondPass(opts.secondPass, opts.plan) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-advise-"));
  let plan;
  try {
    const args = [
      "--repo",
      opts.repo,
      "--out",
      tmp,
      ...opts.scope.flatMap((s) => ["--scope", s]),
      ...opts.exclude.flatMap((s) => ["--exclude", s]),
      ...targetFiles.linkFlag(opts.acceptSymlinks, opts.skipSymlinks),
    ];
    plan = planner.build({ ...planner.parseArgs(args), ...(opts.request === "change" ? { linkStop: false } : {}) });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const units = plan.units.length;
  const files = plan.units.flatMap((u) => u.files);
  const allListed = repoFiles.listFiles(opts.repo).files;
  const sig = scanSignals(opts.repo, files, opts.acceptSymlinks);
  const meas = measurementTools.detectMeasurementTools(opts.repo, allListed);
  const history =
    opts.request === "change" ? { commits: 0, seeds: [], reason: "not asked" } : repoEvidence.historySeeds(opts.repo);
  const invariants =
    opts.request === "change"
      ? 0
      : repoEvidence.statedInvariants(opts.repo, { acceptLinks: opts.acceptSymlinks }).length;

  /** @type {{ name: string; agents: number; detail: string }[]} */
  const steps = [];
  /** @type {string[]} */
  const questions = [];
  /** @type {string[]} */
  const warnings = [];

  if (!plan.profile) {
    questions.push(
      "No PERFORMANCE-PROFILE.md found: what are the dominant workloads, realistic production input sizes, and target latency/memory/cost budgets? (Or should we draft PERFORMANCE-PROFILE.md first?)",
    );
  }
  if (!meas.benchFiles.length) {
    warnings.push(
      "No benchmark files detected: reading code produces candidates only — plan to create minimal reproducible benchmarks (Part 1.2) before applying fixes.",
    );
  }

  let totalAgents = 0;
  if (opts.request === "change") {
    steps.push({
      name: "Diff performance review",
      agents: 1,
      detail: "Single read-only pass over changed hunks + optional second check on blocking regressions",
    });
    totalAgents = 1;
  } else if (opts.request === "deep") {
    const a = Math.max(8, Math.round(units * COST.sixPhaseAgentsPerUnit));
    steps.push({
      name: "Deep 14-lane six-phase audit",
      agents: a,
      detail:
        "Reconnaissance (Part 1 + workloads), lane hunting waves (Parts 2–14), coverage critics, and measured verification",
    });
    totalAgents = a;
  } else {
    const unitAgents = units + Math.max(1, Math.ceil((units * COST.findingsPerUnit) / 10));
    steps.push({
      name: "Unit review + second check",
      agents: unitAgents,
      detail: `${units} read-only unit reviewer(s) + independent skeptic checks`,
    });
    totalAgents += unitAgents;

    const crossAgents = Math.max(1, Math.ceil((units * COST.itemsPerUnit) / COST.crossItemsPerPrompt));
    steps.push({
      name: "Cross-unit pass (round 1)",
      agents: crossAgents,
      detail: `Resolves leads, open scale conditions, low/medium confidence findings, and ${invariants} stated performance invariant(s)`,
    });
    totalAgents += crossAgents;

    if (sig.db >= 20 || sig.cache >= 15 || sig.net >= 20 || sig.async >= 30 || sig.llm >= 10) {
      const hp = 1 + Math.min(COST.hotpathFlows, Math.max(3, Math.ceil(sig.hotFiles / 2)));
      steps.push({
        name: "Hot-path / request-flow pass",
        agents: hp,
        detail:
          "Traces cross-unit N+1, duplicate work (14.3), repeated serialisation (8.5/14.2), sequential awaits (6.7), backpressure (11.1), and cache invalidation (9.4)",
      });
      totalAgents += hp;
    }
    if (sig.routes >= 10 || sig.db >= 40) {
      const ep = Math.max(1, Math.ceil(units / 15)) + Math.min(15, 3 + Math.ceil(sig.routes / 10));
      steps.push({
        name: "Entry-point / query-surface pass",
        agents: ep,
        detail:
          "Finds outlier routes/queries missing LIMIT/keyset pagination, batching, timeouts, caching, or streaming",
      });
      totalAgents += ep;
    }
    if (history.seeds.length) {
      const hAgents = Math.min(3, Math.ceil(history.seeds.length / 5));
      steps.push({
        name: "Performance history lens",
        agents: hAgents,
        detail: `${history.seeds.length} past performance-fix commit(s) inspected for sibling occurrences`,
      });
      totalAgents += hAgents;
    }
    const vAgents = Math.min(10, Math.max(1, Math.ceil(units / COST.unitsPerVariant)));
    steps.push({
      name: "Variant search",
      agents: vAgents,
      detail: "Searches for other occurrences of confirmed medium/high/critical bottlenecks",
    });
    totalAgents += vAgents;
    steps.push({
      name: "Compounding chain pass (conditional)",
      agents: 1,
      detail: "Runs when second check yields >= 2 multiplier findings; traces multiplicative hot-path chains",
    });
    totalAgents += 1;
    const checkAgents = Math.ceil((units * COST.findingsPerUnit * COST.crossFindings) / 10);
    steps.push({
      name: "Second check of the cross-unit findings",
      agents: checkAgents,
      detail: "Independent skeptic checks of what the passes above add",
    });
    totalAgents += checkAgents;
    steps.push({
      name: "Final ranked report",
      agents: 0,
      detail: "final-report.cjs -> FINAL-REPORT.md + final.json + combined baseline.json",
    });
    if (opts.request === "apply") {
      steps.push({
        name: "Apply mode",
        agents: 6,
        detail:
          "Agents fix separate files at the same time, then one build, one test run and one benchmark for everything (about an hour)",
      });
    }
  }

  return {
    mode: opts.request,
    repo: opts.repo,
    units,
    files: files.length,
    profile: plan.profile?.path ?? null,
    measurement: meas,
    signals: sig,
    history_seeds: history.seeds.length,
    stated_invariants: invariants,
    steps,
    estimate: {
      agents: totalAgents,
      hours: timeBudget.hoursOf(totalAgents, opts.parallel),
      minutes: opts.minutes,
      parallel: opts.parallel,
      units_in_time: Math.min(units, timeBudget.unitsThatFit(opts.minutes, opts.parallel) ?? units),
    },
    warnings,
    questions,
  };
}

/** @param {Exclude<ReturnType<typeof advise>, { ranked: unknown }>} a */
function timeLines({ mode, units, estimate: e }) {
  const all = `${e.agents} agents (~${e.hours} h at ${e.parallel} parallel)`;
  if (mode === "change" || mode === "deep" || !e.minutes || e.units_in_time === units) return [`Estimate: ${all}`];
  return [
    `With the time limit of ${e.minutes} minutes: the ${e.units_in_time} most important of ${units} units, and the passes that find the most`,
    `Everything: ${all}. Only when the user asks for it: run-audit.cjs --minutes 0`,
  ];
}

/** @param {ReturnType<typeof advise>} a */
function renderAdvice(a) {
  if ("ranked" in a) {
    const ids = a.ranked.map((r) => r.id).join(" ");
    return `Second-pass ranking (${a.ranked.length} of ${a.total} units):\n${a.ranked.map((r) => `  ${r.id} (score ${r.score})`).join("\n")}\n\nFlags: ${a.ranked.map((r) => `--only ${r.id}`).join(" ")}\n# units: ${ids}\n`;
  }
  const lines = [
    `# Performance Audit Plan (${a.mode})`,
    `Repository: ${a.repo}`,
    `Scope: ${a.files} reviewable files in ${a.units} unit(s) | Profile: ${a.profile || "none (recommended to draft)"}`,
    ...timeLines(a),
    `Signals: db=${a.signals.db}, cache=${a.signals.cache}, async=${a.signals.async}, net=${a.signals.net}, llm=${a.signals.llm}, frontend=${a.signals.frontend}, routes=${a.signals.routes}`,
    `Part 1 tooling detected: ${a.measurement.tools.join(", ") || "none detected"} (${a.measurement.benchFiles.length} benchmark file(s))`,
    "",
    "Recommended steps:",
    ...a.steps.map((s, i) => `  ${i + 1}. ${s.name} (${s.agents} agent${s.agents === 1 ? "" : "s"}): ${s.detail}`),
  ];
  if (a.warnings.length) lines.push("", "Warnings:", ...a.warnings.map((w) => `  - ${w}`));
  if (a.questions.length) lines.push("", "Questions for the user:", ...a.questions.map((q) => `  - ${q}`));
  return `${lines.join("\n")}\n`;
}

const main = cliMain({
  name: "advise",
  usage:
    "Usage: node advise.cjs --repo <dir> [--request audit|change|deep|apply] [--minutes 60] [--parallel 8] [--scope <path>] [--exclude <path>] [--second-pass <findings.json> --plan <plan.json>] [--json] [--accept-symlinks | --skip-symlinks]",
  parse: parseArgs,
  run(opts) {
    try {
      const out = advise(opts);
      process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : renderAdvice(out));
      return 0;
    } catch (error) {
      if (!(error instanceof targetFiles.LinksFound)) throw error;
      process.stderr.write(targetFiles.linkStop("advise", error.links));
      return targetFiles.EXIT_SYMLINKS;
    }
  },
});

module.exports = {
  main,
};

if (require.main === module) process.exit(main());
