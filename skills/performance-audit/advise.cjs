#!/usr/bin/env node
"use strict";

/**
 * Advises which performance audit workflow and passes to run on a repository, estimates agents and wall time,
 * inspects Part 1 measurement/benchmark readiness, detects domain signals across Parts 4–13, and ranks units
 * for an optional second pass (--second-pass).
 *
 * Reads the repository only; executes zero target code and makes zero network requests. Node built-ins only.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const planner = require("./unit-review/plan-units.cjs");
const crossUnit = require("./unit-review/cross-unit.cjs");
const targetFiles = require("./target-files.cjs");

const COST = Object.freeze({
  agentMinutes: 4.0,
  fixedMinutes: 8,
  parallel: 4,
  itemsPerUnit: 2.2,
  findingsPerUnit: 0.9,
  crossItemsPerPrompt: 40,
  hotpathFlows: 14,
  unitsPerVariant: 5,
  sixPhaseAgentsPerUnit: 2.2,
  sixPhaseMinutes: 5.5,
});
const hoursOf = (agents) => Math.round(((agents * COST.agentMinutes) / COST.parallel / 60) * 10) / 10;

const DB_WORDS = /\b(select|insert|update|delete|prisma|drizzle|sequelize|typeorm|knex|sqlalchemy|gorm|sqlx|diesel|rusqlite|pg|postgres|mysql|sqlite|mongo|transaction|create_index|query)\b/gi;
const CACHE_WORDS = /\b(redis|memcached|valkey|lru|lfu|cache|memoize|ttl|singleflight|invalidate|evict)\b/gi;
const ASYNC_WORDS = /\b(async|await|promise\.all|tokio|mutex|rwlock|channel|goroutine|semaphore|worker|threadpool|spawn)\b/gi;
const NET_WORDS = /\b(fetch|axios|reqwest|httpx|grpc|websocket|sse|keepalive|retry|backoff|protobuf|graphql)\b/gi;
const LLM_WORDS = /\b(openai|anthropic|gemini|chat\.completions|messages\.create|prompt_cache|cache_control|tool_call|tool_use|system_prompt|embedding)\b/gi;
const FRONTEND_WORDS = /\b(react|usememo|useeffect|getboundingclientrect|offsetheight|virtualiz|next\/|vite|requestanimationframe)\b/gi;
const ROUTE_WORDS = /\b(?:router|app|r|mux|e|api|group|srv|server)\.(?:get|post|put|patch|delete|all|route|handle)\s*\(|@(?:Get|Post|Put|Patch|Delete)Mapping|@(?:app|router)\.(?:route|get|post|put|delete)\b/gi;
const BENCH_FILES = /(^|\/)(bench|benches|benchmarks?|perf|k6|loadtest|lighthouse)[^/]*\.(js|ts|rs|go|py|sh|json|ya?ml)$|\.bench\.[cm]?[jt]sx?$|_bench\.go$/i;
const READ_BYTES = 400000;

function parseArgs(argv) {
  const opts = { repo: process.cwd(), request: "audit", scope: [], exclude: [], json: false, help: false, secondPass: null, plan: null, acceptSymlinks: false, skipSymlinks: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ...opts, help: true };
    if (arg === "--json") { opts.json = true; continue; }
    if (arg === "--accept-symlinks") { opts.acceptSymlinks = true; continue; }
    if (arg === "--skip-symlinks") { opts.skipSymlinks = true; continue; }
    if (!["--repo", "--request", "--scope", "--exclude", "--second-pass", "--plan"].includes(arg)) throw new Error(`unknown argument ${arg}`);
    if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
    const val = argv[++i];
    if (arg === "--scope") opts.scope.push(val);
    else if (arg === "--exclude") opts.exclude.push(val);
    else if (arg === "--second-pass") opts.secondPass = val;
    else opts[arg.slice(2)] = val;
  }
  if (!["audit", "change", "deep", "apply"].includes(opts.request)) throw new Error("--request: audit, change, deep, or apply");
  targetFiles.checkLinkChoice(opts);
  if (Boolean(opts.secondPass) !== Boolean(opts.plan)) throw new Error("--second-pass and --plan go together");
  opts.repo = path.resolve(opts.repo);
  return opts;
}

function detectMeasurementTools(repo, allListed) {
  const has = (p) => fs.existsSync(path.join(repo, p));
  const benchFiles = allListed.filter((f) => BENCH_FILES.test(f)).slice(0, 15);
  const tools = [];
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const scripts = pkg.scripts || {};
      if (Object.keys(scripts).some((k) => /bench|perf|profile|lighthouse|size/i.test(k))) tools.push("npm bench/perf scripts");
      for (const lib of ["vitest", "tinybench", "mitata", "benchmark", "autocannon", "size-limit", "@next/bundle-analyzer"]) {
        if (deps[lib]) tools.push(lib);
      }
      if (scripts.test) tools.push(`test: npm test (${scripts.test})`);
    } catch (_) { /* ignore */ }
  }
  if (has("Cargo.toml")) {
    const cargo = fs.readFileSync(path.join(repo, "Cargo.toml"), "utf8");
    if (/criterion|divan|\[\[bench\]\]/.test(cargo)) tools.push("cargo bench (criterion/divan)");
    else tools.push("cargo test / cargo bench");
  }
  if (has("go.mod")) tools.push("go test -bench=. -benchmem / pprof");
  if (has("pyproject.toml") || has("requirements.txt")) tools.push("pytest / pytest-benchmark / py-spy");
  return { benchFiles, tools };
}

function scanSignals(repo, files, acceptLinks = false) {
  const counts = { db: 0, cache: 0, async: 0, net: 0, llm: 0, frontend: 0, routes: 0 };
  const hotFiles = new Set();
  for (const file of files) {
    const read = targetFiles.readTarget(repo, file, { maxBytes: READ_BYTES, acceptLinks });
    if (read.text === undefined) continue;
    const t = read.text;
    const db = (t.match(DB_WORDS) || []).length;
    const cache = (t.match(CACHE_WORDS) || []).length;
    const asyncC = (t.match(ASYNC_WORDS) || []).length;
    const net = (t.match(NET_WORDS) || []).length;
    const llm = (t.match(LLM_WORDS) || []).length;
    const fe = (t.match(FRONTEND_WORDS) || []).length;
    const routes = (t.match(ROUTE_WORDS) || []).length;
    counts.db += db; counts.cache += cache; counts.async += asyncC; counts.net += net; counts.llm += llm; counts.frontend += fe; counts.routes += routes;
    if (db + cache + asyncC + net + llm >= 12) hotFiles.add(file);
  }
  return { ...counts, hotFiles: hotFiles.size };
}

function rankSecondPass(findingsFile, planFile) {
  const findings = JSON.parse(fs.readFileSync(findingsFile, "utf8"));
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const scores = new Map(plan.units.map((u) => [u.id, 0]));
  for (const l of findings.leads || []) if (scores.has(l.from)) scores.set(l.from, scores.get(l.from) + 2);
  for (const o of findings.open || []) if (scores.has(o.from)) scores.set(o.from, scores.get(o.from) + 3);
  for (const f of findings.findings || []) {
    if (!scores.has(f.unit)) continue;
    let pts = f.confidence === "high" ? 1 : 3;
    if (f.severity === "critical" || f.severity === "high") pts += 2;
    scores.set(f.unit, scores.get(f.unit) + pts);
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const pickCount = Math.max(1, Math.ceil(ranked.length / 3));
  return { ranked: ranked.slice(0, pickCount).map(([id, score]) => ({ id, score })), total: ranked.length };
}

function advise(opts) {
  if (opts.secondPass) return { mode: "second-pass", ...rankSecondPass(opts.secondPass, opts.plan) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-advise-"));
  let plan;
  try {
    const args = ["--repo", opts.repo, "--out", tmp, ...opts.scope.flatMap((s) => ["--scope", s]), ...opts.exclude.flatMap((s) => ["--exclude", s]), ...targetFiles.linkFlag(opts.acceptSymlinks, opts.skipSymlinks)];
    plan = planner.build({ ...planner.parseArgs(args), ...(opts.request === "change" ? { linkStop: false } : {}) });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  const units = plan.units.length;
  const files = plan.units.flatMap((u) => u.files);
  const allListed = planner.listFiles(opts.repo).files;
  const sig = scanSignals(opts.repo, files, opts.acceptSymlinks);
  const meas = detectMeasurementTools(opts.repo, allListed);
  const history = opts.request === "change" ? { commits: 0, seeds: [], reason: "not asked" } : crossUnit.historySeeds(opts.repo);
  const invariants = opts.request === "change" ? 0 : crossUnit.statedInvariants(opts.repo, { acceptLinks: opts.acceptSymlinks }).length;

  const steps = [];
  const questions = [];
  const warnings = [];

  if (!plan.profile) {
    questions.push("No PERFORMANCE-PROFILE.md found: what are the dominant workloads, realistic production input sizes, and target latency/memory/cost budgets? (Or should we draft PERFORMANCE-PROFILE.md first?)");
  }
  if (!meas.benchFiles.length) {
    warnings.push("No benchmark files detected: reading code produces candidates only — plan to create minimal reproducible benchmarks (Part 1.2) before applying fixes.");
  }

  let totalAgents = 0;
  if (opts.request === "change") {
    steps.push({ name: "Diff performance review", agents: 1, detail: "Single read-only pass over changed hunks + optional second check on blocking regressions" });
    totalAgents = 1;
  } else if (opts.request === "deep") {
    const a = Math.max(8, Math.round(units * COST.sixPhaseAgentsPerUnit));
    steps.push({ name: "Deep 14-lane six-phase audit", agents: a, detail: "Reconnaissance (Part 1 + workloads), lane hunting waves (Parts 2–14), coverage critics, and measured verification" });
    totalAgents = a;
  } else {
    const unitAgents = units + Math.max(1, Math.ceil((units * COST.findingsPerUnit) / 10));
    steps.push({ name: "Unit review + second check", agents: unitAgents, detail: `${units} read-only unit reviewer(s) + independent skeptic checks` });
    totalAgents += unitAgents;

    const crossAgents = Math.max(1, Math.ceil((units * COST.itemsPerUnit) / COST.crossItemsPerPrompt));
    steps.push({ name: "Cross-unit pass (round 1)", agents: crossAgents, detail: `Resolves leads, open scale conditions, low/medium confidence findings, and ${invariants} stated performance invariant(s)` });
    totalAgents += crossAgents;

    if (sig.db >= 20 || sig.cache >= 15 || sig.net >= 20 || sig.async >= 30 || sig.llm >= 10) {
      const hp = 1 + Math.min(COST.hotpathFlows, Math.max(3, Math.ceil(sig.hotFiles / 2)));
      steps.push({ name: "Hot-path / request-flow pass", agents: hp, detail: "Traces cross-unit N+1, duplicate work (14.3), repeated serialisation (8.5/14.2), sequential awaits (6.7), backpressure (11.1), and cache invalidation (9.4)" });
      totalAgents += hp;
    }
    if (sig.routes >= 10 || sig.db >= 40) {
      const ep = Math.max(1, Math.ceil(units / 15)) + Math.min(15, 3 + Math.ceil(sig.routes / 10));
      steps.push({ name: "Entry-point / query-surface pass", agents: ep, detail: "Finds outlier routes/queries missing LIMIT/keyset pagination, batching, timeouts, caching, or streaming" });
      totalAgents += ep;
    }
    if (history.seeds.length) {
      const hAgents = Math.min(3, Math.ceil(history.seeds.length / 5));
      steps.push({ name: "Performance history lens", agents: hAgents, detail: `${history.seeds.length} past performance-fix commit(s) inspected for sibling occurrences` });
      totalAgents += hAgents;
    }
    const vAgents = Math.min(10, Math.max(1, Math.ceil(units / COST.unitsPerVariant)));
    steps.push({ name: "Variant search", agents: vAgents, detail: "Searches for other occurrences of confirmed medium/high/critical bottlenecks" });
    totalAgents += vAgents;
    steps.push({ name: "Compounding chain pass (conditional)", agents: 1, detail: "Runs when second check yields >= 2 multiplier findings; traces multiplicative hot-path chains" });
    totalAgents += 1;
    steps.push({ name: "Final ranked report", agents: 0, detail: "final-report.cjs -> FINAL-REPORT.md + final.json + combined baseline.json" });
    if (opts.request === "apply") {
      steps.push({ name: "Apply mode (measured batches)", agents: 1, detail: "apply/plan-apply.cjs -> Part 1 baseline -> sequential test+benchmark-verified patches -> apply/record-apply.cjs" });
    }
  }

  return {
    mode: opts.request,
    repo: opts.repo,
    units,
    files: files.length,
    profile: plan.profile ? plan.profile.path : null,
    measurement: meas,
    signals: sig,
    history_seeds: history.seeds.length,
    stated_invariants: invariants,
    steps,
    estimate: { agents: totalAgents, hours: hoursOf(totalAgents) },
    warnings,
    questions,
  };
}

function renderAdvice(a) {
  if (a.mode === "second-pass") {
    const ids = a.ranked.map((r) => r.id).join(" ");
    return `Second-pass ranking (${a.ranked.length} of ${a.total} units):\n${a.ranked.map((r) => `  ${r.id} (score ${r.score})`).join("\n")}\n\nFlags: ${a.ranked.map((r) => `--only ${r.id}`).join(" ")}\n# units: ${ids}\n`;
  }
  const lines = [
    `# Performance Audit Plan (${a.mode})`,
    `Repository: ${a.repo}`,
    `Scope: ${a.files} reviewable files in ${a.units} unit(s) | Profile: ${a.profile || "none (recommended to draft)"}`,
    `Estimated agents: ${a.estimate.agents} (~${a.estimate.hours} h at 4 parallel)`,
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

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`advise: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node advise.cjs --repo <dir> [--request audit|change|deep|apply] [--scope <path>] [--exclude <path>] [--second-pass <findings.json> --plan <plan.json>] [--json] [--accept-symlinks | --skip-symlinks]\n");
    return 0;
  }
  try {
    const out = advise(opts);
    process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : renderAdvice(out));
    return 0;
  } catch (e) {
    if (e instanceof targetFiles.LinksFound) {
      process.stderr.write(targetFiles.linkStop("advise", e.links));
      return targetFiles.EXIT_SYMLINKS;
    }
    process.stderr.write(`advise: ${e.message}\n`);
    return 2;
  }
}

module.exports = { advise, detectMeasurementTools, main, parseArgs, rankSecondPass, renderAdvice };

if (require.main === module) process.exit(main());
