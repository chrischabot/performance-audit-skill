#!/usr/bin/env node
"use strict";

/**
 * Cross-unit orchestrator for unit review mode:
 * - Round 1 & Round 2 (`--unresolved`, `--context`)
 * - Hot-path / request-flow pass (`--hotpath-inventory`, `--hotpath-flows`)
 * - Entry-point / query-surface outlier pass (`--entry-inventory`, `--entry-groups`)
 * - Performance git-history lens (`--history`)
 * - Variant search (`--variants`)
 * - Compounding / multiplier chain pass (`--chains`)
 * - Second-check prompt generation and verdict merge (`--check-packets`, `--verdicts`)
 *
 * Node built-ins only. Executes zero repository code.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { gitTarget, rethrowRefused } = require("../safe-git.cjs");
const gate = require("../diff-review/gate.cjs");
const units = require("./merge-units.cjs");
const classes = require("../perf-classes.cjs");
const planner = require("./plan-units.cjs");
const orgContext = require("../org-context.cjs");
const targetFiles = require("../target-files.cjs");

const DATA_MARKER = "=== CROSS-UNIT DATA ===";
const HOTPATH_MARKER = "=== HOTPATH DATA ===";
const ENTRY_MARKER = "=== ENTRY DATA ===";
const EXIT_MISSING = 3;
const VERDICTS = ["defect", "no-defect", "unresolved"];
const MAX_HOTPATH_FLOWS = 25;
const MAX_ENTRY_GROUPS = 25;

// Commits naming past performance fixes for --history lens.
const PERF_COMMIT_RE = /\b(perf|performance|optimi[sz]\w*|speedup|speed[- ]up|faster|slow\w*|latency|throughput|n\+1|quadratic|o\(n\^?2\)|memory leak|memleak|oom|allocat\w*|gc pause|cach(?:e|ing)\b|stampede|(?:missing|add|composite|db|sql)\s+index|table scan|connection pool|backpressure|event loop|bottleneck|bundle size|cold[- ]start|batch(?:ing|ed)?|timeout|pool(?:ing)?|stream(?:ing)?)\b/i;
const PERF_INVARIANT_RE = /\b(must|never|always|only|invariant|guarantee|budget|slo|sla|under \d+\s?(ms|mb|kb|s)|p99|p95|zero[- ]alloc|bounded)\b/i;
const PERF_TOPIC_RE = /\b(latency|throughput|memory|heap|rss|alloc|query|queries|index|cache|timeout|queue|backpressure|bundle|startup|cold[- ]start|event loop|lock|pool|p99|p95|ms|mb|kb|o\(n|n\+1|streaming)\b/i;
const HISTORY_SNIPPET_BYTES = 2000;

function parseArgs(argv) {
  const opts = {
    report: null, plan: null, out: null, repo: null, context: [], budget: 60, maxItems: 40, maxBytes: 60000,
    unresolved: null, hotpathInventory: false, hotpathFlows: null, entryInventory: false, entryUnits: 15, entryGroups: null,
    variants: false, variantSeverity: "medium", maxVariants: 10, history: false, chains: false,
    checkPackets: null, checkSeverity: "low", verdicts: null, known: [], orgContext: null, instructions: null,
    packets: null, replies: null, help: false,
  };
  const values = {
    "--report": "report", "--plan": "plan", "--out": "out", "--repo": "repo", "--context": "context", "--budget": "budget",
    "--max-items": "maxItems", "--max-bytes": "maxBytes", "--unresolved": "unresolved", "--hotpath-flows": "hotpathFlows",
    "--entry-units": "entryUnits", "--entry-groups": "entryGroups", "--variant-severity": "variantSeverity",
    "--max-variants": "maxVariants", "--check-packets": "checkPackets", "--check-severity": "checkSeverity",
    "--verdicts": "verdicts", "--known": "known", "--org-context": "orgContext", "--instructions": "instructions",
    "--packets": "packets", "--replies": "replies",
  };
  const flags = {
    "--hotpath-inventory": "hotpathInventory", "--entry-inventory": "entryInventory",
    "--variants": "variants", "--history": "history", "--chains": "chains",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { ...opts, help: true };
    if (flags[a]) { opts[flags[a]] = true; continue; }
    if (!values[a]) throw new Error(`unknown argument ${a}`);
    if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
    const v = argv[++i];
    if (a === "--context" || a === "--known") opts[values[a]].push(v);
    else opts[values[a]] = v;
  }
  for (const [flag, k] of [["--budget", "budget"], ["--max-items", "maxItems"], ["--max-bytes", "maxBytes"], ["--entry-units", "entryUnits"], ["--max-variants", "maxVariants"]]) {
    const n = Number(opts[k]);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
    opts[k] = n;
  }
  if (!gate.SEVERITIES.includes(opts.variantSeverity)) throw new Error(`--variant-severity: one of ${gate.SEVERITIES.join(", ")}`);
  if (!gate.SEVERITIES.includes(opts.checkSeverity)) throw new Error(`--check-severity: one of ${gate.SEVERITIES.join(", ")}`);
  if (!opts.report) throw new Error("--report is required");
  if (!opts.out) throw new Error("--out is required");
  return opts;
}

function readJson(file, what) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Extracts up to 15 past performance-fix commits from git history (for --history lens & advise.cjs). */
function historySeeds(repo, max = 15) {
  let shallow = false;
  try { shallow = gitTarget(repo, ["rev-parse", "--is-shallow-repository"]).toString("utf8").trim() === "true"; }
  catch (e) { rethrowRefused(e); return { commits: 0, seeds: [], reason: "no git history" }; }
  let raw;
  try {
    raw = gitTarget(repo, ["log", "-n", "300", "--no-merges", "--format=%H%x1f%s%x1e"]).toString("utf8");
  } catch (e) { rethrowRefused(e); return { commits: 0, seeds: [], reason: "no git history" }; }
  const rows = raw.split("\x1e").map((r) => r.trim()).filter(Boolean).map((r) => {
    const [sha, subject] = r.split("\x1f");
    return { sha, subject: subject || "" };
  });
  if (rows.length <= 1) return { commits: rows.length, seeds: [], reason: shallow ? "shallow clone" : "single commit" };
  const seeds = [];
  for (const row of rows) {
    if (!PERF_COMMIT_RE.test(row.subject)) continue;
    if (/^(bump|chore\(deps\)|update dependency|merge )/i.test(row.subject)) continue;
    let diff = "";
    try { diff = gitTarget(repo, ["show", "--stat", "--patch", "-U2", row.sha], { maxBuffer: 4 * 1024 * 1024 }).toString("utf8"); }
    catch (_) { continue; }
    const outLines = [];
    let snippetBytes = 0;
    for (const line of diff.split("\n")) {
      const lb = Buffer.byteLength(line) + 1;
      if (outLines.length > 0 && snippetBytes + lb > HISTORY_SNIPPET_BYTES) break;
      outLines.push(line);
      snippetBytes += lb;
    }
    seeds.push({ id: `H-${String(seeds.length + 1).padStart(3, "0")}`, sha: row.sha.slice(0, 12), subject: row.subject, snippet: outLines.join("\n") });
    if (seeds.length >= max) break;
  }
  return { commits: rows.length, seeds, reason: seeds.length ? null : (shallow ? "shallow clone (no matching perf commit)" : "no performance-fix commits found") };
}

/** Extracts up to 30 stated performance invariants/budgets from docs & profile files (for round 1 & advise.cjs). */
function statedInvariants(repo, { acceptLinks = false, max = 30 } = {}) {
  const listed = planner.listFiles(repo).files;
  const docFiles = listed.filter((f) => /(^|\/)(README|PERFORMANCE-PROFILE|PERF|ARCHITECTURE|DESIGN|SLO|AGENTS|CLAUDE)[^/]*\.md$|^docs\/.*\.md$/i.test(f)).slice(0, 40);
  const out = [];
  let bytes = 0;
  for (const file of docFiles) {
    const read = targetFiles.readTarget(repo, file, { maxBytes: 120000, acceptLinks });
    if (read.text === undefined) continue;
    const lines = read.text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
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

function findingsIndex(report, knownFiles) {
  const all = [...(report.findings || [])];
  for (const kf of knownFiles) {
    const d = readJson(kf, "known");
    if (Array.isArray(d.findings)) all.push(...d.findings);
  }
  return all;
}

function indexMarkdown(allFindings) {
  if (!allFindings.length) return "No prior findings recorded yet.";
  return allFindings.map((f) => `- \`${f.id}\` (${f.severity}, [${f.catalogue_id}] ${f.category}) \`${f.file}:${f.line}\` — ${f.title}`).join("\n");
}

function writePackets(opts) {
  const skillDir = path.join(__dirname, "..");
  const report = readJson(opts.report, "report");
  const plan = opts.plan ? readJson(opts.plan, "plan") : null;
  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });

  const knownPaths = [...opts.known, ...(opts.unresolved ? [opts.unresolved] : [])];
  const allKnown = findingsIndex(report, knownPaths);
  const org = orgContext.readContext(opts.repo, opts.orgContext, { acceptLinks: targetFiles.linksAccepted(plan) });
  const scope = Array.isArray(report.scope) ? report.scope : [];

  const contextBlock = opts.context.length
    ? ["## Context repositories", ...opts.context.map((d) => `- \`${path.basename(path.resolve(d))}\`: \`${path.resolve(d)}\``)].join("\n")
    : "";

  const writeItemsMeta = (meta) => fs.writeFileSync(path.join(outDir, "items.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

  // 1. Hot-path inventory
  if (opts.hotpathInventory) {
    const instr = classes.withParts(fs.readFileSync(path.join(__dirname, "hotpath-inventory.md"), "utf8"), { MARKER: HOTPATH_MARKER, BUDGET: opts.budget }, skillDir);
    const unitList = (plan ? plan.units : []).map((u) => `- \`${u.id}\`: ${u.files.join(", ")}`).join("\n");
    const prompt = `${instr.trim()}\n\n${HOTPATH_MARKER}\n\n## Scope\n${planner.scopeText(scope)}\n\n## Units\n${unitList}\n\n## Index of findings\n${indexMarkdown(allKnown)}\n\n${gate.endMarker(HOTPATH_MARKER)}\n`;
    fs.writeFileSync(path.join(outDir, "h000.md"), prompt, "utf8");
    writeItemsMeta({ kind: "hotpath-inventory", packets: ["h000.md"] });
    return { kind: "hotpath-inventory", packets: 1 };
  }

  // 2. Hot-path flow audits
  if (opts.hotpathFlows) {
    const obj = gate.extractObject(fs.readFileSync(opts.hotpathFlows, "utf8"), "flows", "hotpath-inventory");
    const totalFlows = obj.flows.length;
    const flows = obj.flows.slice(0, MAX_HOTPATH_FLOWS);
    const flowsDropped = Math.max(0, totalFlows - flows.length);
    const instr = classes.withParts(fs.readFileSync(path.join(__dirname, "hotpath-flow.md"), "utf8"), { MARKER: HOTPATH_MARKER, BUDGET: opts.budget }, skillDir);
    const hotClasses = `## Hot-path performance classes\n\n${classes.render(classes.HOTPATH, skillDir)}`;
    const candRules = classes.candidateRules(skillDir);
    const packets = [];
    flows.forEach((flow, idx) => {
      const name = `f${String(idx + 1).padStart(3, "0")}.md`;
      const flowJson = JSON.stringify(flow, null, 2);
      const fence = gate.fenceFor(flowJson);
      const prompt = `${instr.trim()}\n\n${candRules}\n\n${hotClasses}\n\n${HOTPATH_MARKER}\n\n## Assigned hot path\n${fence}json\n${flowJson}\n${fence}\n\n## Index of findings\n${indexMarkdown(allKnown)}\n\n${gate.endMarker(HOTPATH_MARKER)}\n`;
      fs.writeFileSync(path.join(outDir, name), prompt, "utf8");
      packets.push(name);
    });
    writeItemsMeta({ kind: "hotpath", packets, flows: flows.length, flows_total: totalFlows, ...(flowsDropped ? { flows_dropped: flowsDropped } : {}) });
    return { kind: "hotpath", packets: packets.length };
  }

  // 3. Entry-point inventory
  if (opts.entryInventory) {
    const allUnits = plan ? plan.units : [];
    const instr = classes.withParts(fs.readFileSync(path.join(__dirname, "entry-inventory.md"), "utf8"), { MARKER: ENTRY_MARKER, BUDGET: opts.budget }, skillDir);
    const packets = [];
    for (let i = 0; i < allUnits.length; i += opts.entryUnits) {
      const slice = allUnits.slice(i, i + opts.entryUnits);
      const name = `e${String(packets.length + 1).padStart(3, "0")}.md`;
      const body = slice.map((u) => `- \`${u.id}\`: ${u.files.join(", ")}`).join("\n");
      fs.writeFileSync(path.join(outDir, name), `${instr.trim()}\n\n${ENTRY_MARKER}\n\n## Units to inventory\n${body}\n\n${gate.endMarker(ENTRY_MARKER)}\n`, "utf8");
      packets.push(name);
    }
    writeItemsMeta({ kind: "entry-inventory", packets });
    return { kind: "entry-inventory", packets: packets.length };
  }

  // 4. Entry-point peer groups
  if (opts.entryGroups) {
    const stat = fs.statSync(opts.entryGroups);
    const files = stat.isDirectory()
      ? fs.readdirSync(opts.entryGroups).filter((f) => /\.(json|txt|md)$/.test(f) && !/^run-agents\./.test(f)).sort().map((f) => path.join(opts.entryGroups, f))
      : [opts.entryGroups];
    const entries = [];
    const unreadable = [];
    for (const f of files) {
      try {
        const obj = gate.extractObject(fs.readFileSync(f, "utf8"), "entries", "entry-inventory");
        entries.push(...obj.entries);
      } catch (err) {
        unreadable.push({ file: path.basename(f), error: err.message });
      }
    }
    const byKind = new Map();
    for (const e of entries) {
      const k = String(e.kind || "other");
      if (!byKind.has(k)) byKind.set(k, []);
      byKind.get(k).push(e);
    }
    const instr = classes.withParts(fs.readFileSync(path.join(__dirname, "entry-group.md"), "utf8"), { MARKER: ENTRY_MARKER, BUDGET: opts.budget }, skillDir);
    const candRules = classes.candidateRules(skillDir);
    const ordinary = classes.reviewerSection(skillDir);
    const packets = [];
    const totalGroups = byKind.size;
    const groupsDropped = Math.max(0, totalGroups - MAX_ENTRY_GROUPS);
    for (const [kind, group] of [...byKind.entries()].slice(0, MAX_ENTRY_GROUPS)) {
      const safeguardCounts = new Map();
      for (const e of group) for (const s of (e.safeguards || [])) safeguardCounts.set(s, (safeguardCounts.get(s) || 0) + 1);
      const commonSafeguards = [...safeguardCounts.entries()].filter(([, c]) => c > group.length / 2).map(([s]) => s);
      const flagged = group.filter((e) => (e.cost_flags && e.cost_flags.length) || commonSafeguards.some((s) => !(e.safeguards || []).includes(s)));
      if (!flagged.length) continue;
      const name = `g${String(packets.length + 1).padStart(3, "0")}.md`;
      const payload = { kind, total_peers: group.length, common_safeguards: commonSafeguards, outliers_and_flagged: flagged, all_peers: group };
      const payloadJson = JSON.stringify(payload, null, 2);
      const fence = gate.fenceFor(payloadJson);
      fs.writeFileSync(path.join(outDir, name), `${instr.trim()}\n\n${candRules}\n\n${ordinary}\n\n${ENTRY_MARKER}\n\n## Peer group\n${fence}json\n${payloadJson}\n${fence}\n\n## Index of findings\n${indexMarkdown(allKnown)}\n\n${gate.endMarker(ENTRY_MARKER)}\n`, "utf8");
      packets.push(name);
    }
    writeItemsMeta({
      kind: "entry",
      packets,
      groups: packets.length,
      groups_total: totalGroups,
      ...(groupsDropped ? { groups_dropped: groupsDropped } : {}),
      ...(unreadable.length ? { unreadable_inventories: unreadable } : {}),
      reason: packets.length ? null : "no entry-point outliers or cost flags",
    });
    return { kind: "entry", packets: packets.length };
  }

  // 5. History lens
  if (opts.history) {
    if (!opts.repo) throw new Error("--history requires --repo");
    const hist = historySeeds(opts.repo);
    const packets = [];
    if (hist.seeds.length) {
      const instr = classes.withParts(fs.readFileSync(path.join(__dirname, "variant.md"), "utf8"), { MARKER: DATA_MARKER, BUDGET: opts.budget }, skillDir);
      const candRules = classes.candidateRules(skillDir);
      const ordinary = classes.reviewerSection(skillDir);
      for (let i = 0; i < hist.seeds.length && packets.length < 3; i += 5) {
        const batch = hist.seeds.slice(i, i + 5);
        const name = `h${String(packets.length + 1).padStart(3, "0")}.md`;
        const batchJson = JSON.stringify(batch, null, 2);
        const fence = gate.fenceFor(batchJson);
        fs.writeFileSync(path.join(outDir, name), `${instr.trim()}\n\n${candRules}\n\n${ordinary}\n\n${DATA_MARKER}\n\n## Your bottleneck (past performance fixes)\n${fence}json\n${batchJson}\n${fence}\n\n## Index of findings\n${indexMarkdown(allKnown)}\n\n${gate.endMarker(DATA_MARKER)}\n`, "utf8");
        packets.push(name);
      }
    }
    writeItemsMeta({ kind: "history", packets, history: { seeds: hist.seeds.length, commits: hist.commits, reason: hist.reason } });
    return { kind: "history", packets: packets.length };
  }

  // 6. Variant search
  if (opts.variants) {
    const minSev = gate.SEVERITIES.indexOf(opts.variantSeverity);
    const eligible = allKnown.filter((f) => {
      if (f.check) return f.check.verdict === "confirmed" && gate.SEVERITIES.indexOf(f.check.severity || f.severity) >= minSev;
      return gate.SEVERITIES.indexOf(f.severity) >= gate.SEVERITIES.indexOf("high");
    }).sort((a, b) => units.findingRank(b) - units.findingRank(a)).slice(0, opts.maxVariants);

    const packets = [];
    if (eligible.length) {
      const instr = classes.withParts(fs.readFileSync(path.join(__dirname, "variant.md"), "utf8"), { MARKER: DATA_MARKER, BUDGET: opts.budget }, skillDir);
      const candRules = classes.candidateRules(skillDir);
      const ordinary = classes.reviewerSection(skillDir);
      eligible.forEach((seed, idx) => {
        const name = `v${String(idx + 1).padStart(3, "0")}.md`;
        const seedJson = JSON.stringify(seed, null, 2);
        const fence = gate.fenceFor(seedJson);
        fs.writeFileSync(path.join(outDir, name), `${instr.trim()}\n\n${candRules}\n\n${ordinary}\n\n${DATA_MARKER}\n\n## Your bottleneck\n${fence}json\n${seedJson}\n${fence}\n\n## Index of findings\n${indexMarkdown(allKnown)}\n\n${gate.endMarker(DATA_MARKER)}\n`, "utf8");
        packets.push(name);
      });
    }
    writeItemsMeta({ kind: "variants", packets, reason: packets.length ? null : "no eligible confirmed findings for variant search" });
    return { kind: "variants", packets: packets.length };
  }

  // 7. Compounding / multiplier chain step
  if (opts.chains) {
    const multipliers = allKnown.filter(units.isMultiplier);
    const confirmed = allKnown.filter((f) => f.check && f.check.verdict === "confirmed");
    const packets = [];
    if (multipliers.length >= 2) {
      const instr = classes.withParts(fs.readFileSync(path.join(__dirname, "chain.md"), "utf8"), { MARKER: DATA_MARKER, BUDGET: opts.budget }, skillDir);
      const name = "c001.md";
      const multJson = JSON.stringify(multipliers, null, 2);
      const confJson = JSON.stringify(confirmed, null, 2);
      const mFence = gate.fenceFor(multJson);
      const cFence = gate.fenceFor(confJson);
      fs.writeFileSync(path.join(outDir, name), `${instr.trim()}\n\n${DATA_MARKER}\n\n## Multipliers\n${mFence}json\n${multJson}\n${mFence}\n\n## Confirmed findings\n${cFence}json\n${confJson}\n${cFence}\n\n## Index of findings\n${indexMarkdown(allKnown)}\n\n${gate.endMarker(DATA_MARKER)}\n`, "utf8");
      packets.push(name);
    }
    writeItemsMeta({ kind: "chains", packets, multipliers: multipliers.length, reason: packets.length ? null : "fewer than 2 multiplier findings" });
    return { kind: "chains", packets: packets.length };
  }

  // 8. Round 1 or Round 2 cross-unit pass
  const items = [];
  let invariantsCount = 0;
  const kind = opts.unresolved ? "round2" : "round1";

  if (opts.unresolved) {
    const prev = readJson(opts.unresolved, "unresolved");
    for (const r of (prev.resolutions || [])) {
      if (r.verdict === "unresolved") {
        items.push({ id: r.id, kind: "unresolved", earlier_round: r });
      }
    }
  } else {
    (report.leads || []).forEach((l, i) => items.push({ id: `L-${String(i + 1).padStart(3, "0")}`, kind: "lead", ...l }));
    (report.open || []).forEach((o, i) => items.push({ id: `O-${String(i + 1).padStart(3, "0")}`, kind: "open", ...o }));
    (report.findings || []).filter((f) => f.confidence !== "high" && !units.isDismissed(f)).forEach((f) => items.push({ id: f.id, kind: "finding", file: f.file, line: f.line, title: f.title, catalogue_id: f.catalogue_id, evidence: f.evidence, path: f.path }));
    if (opts.repo) {
      const invs = statedInvariants(opts.repo, { acceptLinks: targetFiles.linksAccepted(plan) });
      invariantsCount = invs.length;
      for (const inv of invs) items.push({ ...inv, kind: "invariant" });
    }
    (report.notes || []).forEach((n) => {
      if (/\b(if|depends on|outside the unit|not confirmed|unknown|no evidence|could not read)\b/i.test(n.text)) {
        items.push({ id: `N-${n.unit}`, kind: "note", unit: n.unit, text: n.text });
      }
    });
  }

  const instr = classes.withParts(fs.readFileSync(opts.instructions || path.join(__dirname, "cross-unit.md"), "utf8"), { MARKER: DATA_MARKER, BUDGET: opts.budget }, skillDir);
  const candRules = classes.candidateRules(skillDir);
  const packets = [];

  // Batch items respecting BOTH --max-items AND --max-bytes (at least 1 item per packet).
  const batches = [];
  let curBatch = [];
  let curBytes = 0;
  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item, null, 2)) + 4;
    if (curBatch.length && (curBatch.length >= opts.maxItems || curBytes + itemBytes > opts.maxBytes)) {
      batches.push(curBatch);
      curBatch = [];
      curBytes = 0;
    }
    curBatch.push(item);
    curBytes += itemBytes;
  }
  if (curBatch.length) batches.push(curBatch);

  for (const batch of batches) {
    const name = `x${String(packets.length + 1).padStart(3, "0")}.md`;
    const batchJson = JSON.stringify(batch, null, 2);
    const fence = gate.fenceFor(batchJson);
    const orgSec = orgContext.contextSection([{ path: "items.json", text: batchJson }], org, "prompt");
    const prompt = [
      instr.trim(),
      candRules,
      DATA_MARKER,
      ...(orgSec.text ? [orgSec.text] : []),
      ...(contextBlock ? [contextBlock] : []),
      `## Scope\n${planner.scopeText(scope)}`,
      `## Index of findings\n${indexMarkdown(allKnown)}`,
      `## Items of this packet (${batch.length})\n${fence}json\n${batchJson}\n${fence}`,
      gate.endMarker(DATA_MARKER),
    ].join("\n\n");
    fs.writeFileSync(path.join(outDir, name), `${prompt}\n`, "utf8");
    packets.push(name);
  }
  writeItemsMeta({
    kind,
    packets,
    items: items.length,
    invariants: invariantsCount,
    context: opts.context.map((d) => ({ name: path.basename(path.resolve(d)), dir: path.resolve(d) })),
    reason: packets.length ? null : "no cross-unit items to resolve",
  });
  return { kind, packets: packets.length };
}

function sameChain(a, b) {
  const sa = Array.isArray(a.sources) && a.sources.length ? [...new Set(a.sources)].sort().join("|") : null;
  const sb = Array.isArray(b.sources) && b.sources.length ? [...new Set(b.sources)].sort().join("|") : null;
  if (sa && sb) return sa === sb;
  return units.sameDefect(a, b);
}

function mergeReplies(opts) {
  const report = readJson(opts.report, "report");
  const itemsMeta = readJson(path.join(opts.packets, "items.json"), "items.json");
  const known = findingsIndex(report, opts.known);
  const scope = Array.isArray(report.scope) ? report.scope : [];
  const passKind = itemsMeta.kind || "round1";
  const isChains = passKind === "chains";

  const resolutions = [];
  const groups = [];
  const findings = [];
  const missing = [];
  let outOfScope = 0;
  let rejectedFindings = 0;

  for (const pkt of itemsMeta.packets || []) {
    const base = pkt.replace(/\.md$/, "");
    const replyFile = [".json", ".txt", ".md"].map((ext) => path.join(opts.replies, `${base}${ext}`)).find((f) => fs.existsSync(f));
    if (!replyFile) { missing.push({ packet: pkt, error: "no output" }); continue; }
    let obj;
    try { obj = gate.extractObject(fs.readFileSync(replyFile, "utf8"), "findings", "cross-unit"); }
    catch (e) { missing.push({ packet: pkt, error: e.message }); continue; }
    if (Array.isArray(obj.resolutions)) {
      for (const r of obj.resolutions) {
        if (!r || typeof r !== "object" || typeof r.id !== "string" || !VERDICTS.includes(r.verdict)) continue;
        resolutions.push({
          id: gate.cleanText(r.id, 60),
          pass: passKind,
          packet: pkt,
          claim: gate.cleanText(r.claim || "", 400),
          verdict: r.verdict,
          reason: gate.cleanText(r.reason || "", 600),
          evidence: gate.cleanText(r.evidence || "", 240),
          decides: gate.cleanText(r.decides || "", 400),
          finding: gate.cleanText(r.finding || "", 200),
        });
      }
    }
    if (Array.isArray(obj.groups)) {
      for (const g of obj.groups) {
        if (!g || !Array.isArray(g.ids) || g.ids.length < 2) continue;
        groups.push({ ids: g.ids.map(String), root_cause: gate.cleanText(g.root_cause || "", 400), severity: gate.SEVERITIES.includes(g.severity) ? g.severity : "medium" });
      }
    }
    for (const raw of obj.findings || []) {
      let clean;
      try { clean = gate.normaliseFinding(raw); } catch (e) {
        if (e instanceof gate.OutputError) { rejectedFindings += 1; continue; }
        throw e;
      }
      if (scope.length && !planner.inScope(clean.file, scope)) { outOfScope += 1; continue; }
      if (isChains) {
        clean.chain = true;
        if (findings.some((x) => sameChain(x, clean))) continue;
      } else {
        if (known.some((k) => units.sameDefect(k, clean)) || findings.some((x) => units.sameDefect(x, clean))) continue;
      }
      findings.push(clean);
    }
  }

  const usedIds = new Set(known.map((k) => k.id).filter(Boolean));
  for (const f of findings) {
    const h = crypto.createHash("sha256").update(`${f.file}\0${f.catalogue_id}\0${f.title}`).digest("hex").slice(0, 10);
    let id = `X-${h}`;
    let n = 2;
    while (usedIds.has(id)) { id = `X-${h}-${n++}`; }
    usedIds.add(id);
    f.id = id;
    if (opts.repo) f.location_check = gate.checkLocation(opts.repo, f);
  }

  findings.sort((a, b) => units.findingRank(b) - units.findingRank(a));

  let secondCheck = null;
  let checkPacketsWritten = 0;
  if (opts.checkPackets && findings.length) {
    const plan = { scope, profile: report.profile, symlinks: report.symlinks };
    const grps = units.checkGroups(findings, opts.checkSeverity);
    const instrText = fs.readFileSync(path.join(__dirname, "verify.md"), "utf8");
    fs.mkdirSync(opts.checkPackets, { recursive: true });
    for (const g of grps) {
      fs.writeFileSync(path.join(opts.checkPackets, `${g.name}.md`), units.renderCheckPacket(instrText, plan, g, opts.repo), "utf8");
      checkPacketsWritten += 1;
    }
  } else if (opts.verdicts && findings.length) {
    const grps = units.checkGroups(findings, opts.checkSeverity);
    secondCheck = units.applyVerdicts(opts.verdicts, grps);
    findings.sort((a, b) => units.findingRank(b) - units.findingRank(a));
  }

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  const data = {
    kind: passKind,
    summary: {
      packets: (itemsMeta.packets || []).length,
      missing: missing.length,
      findings: findings.length,
      rejected_findings: rejectedFindings,
      resolutions: resolutions.length,
      unresolved: resolutions.filter((r) => r.verdict === "unresolved").length,
      groups: groups.length,
      out_of_scope: outOfScope,
      ...(secondCheck ? { second_check: secondCheck } : {}),
    },
    findings,
    resolutions,
    groups,
    missing,
  };
  fs.writeFileSync(path.join(outDir, "cross-unit.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");

  const md = [`# Cross-unit pass (${data.kind})`, "", `- Findings: ${findings.length} | Resolutions: ${resolutions.length} (unresolved: ${data.summary.unresolved}) | Groups: ${groups.length}${rejectedFindings ? ` | Rejected: ${rejectedFindings}` : ""}`, ""];
  if (findings.length) {
    md.push("## New findings", "");
    for (const f of findings) md.push(`- \`${f.id}\` (${f.severity}, [${f.catalogue_id}]) \`${f.file}:${f.line}\` — **${gate.escapeMd(f.title)}**: ${gate.escapeMd(f.expected_gain)}`);
    md.push("");
  }
  const unres = resolutions.filter((r) => r.verdict === "unresolved");
  if (unres.length) {
    md.push("## Unresolved items", "");
    for (const r of unres) md.push(`- \`${r.id}\`: ${gate.escapeMd(r.decides || r.reason)} (\`${r.evidence}\`)`);
    md.push("");
  }
  fs.writeFileSync(path.join(outDir, "cross-unit.md"), `${md.join("\n").trim()}\n`, "utf8");
  return { exit: missing.length ? EXIT_MISSING : 0, data, checkPacketsWritten };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`cross-unit: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node cross-unit.cjs --report <findings.json> --plan <plan.json> --out <dir> [--repo <dir>] [--unresolved <f>] [--hotpath-inventory | --hotpath-flows <f>] [--entry-inventory | --entry-groups <dir>] [--history] [--variants] [--chains]\n       node cross-unit.cjs --report <findings.json> --packets <dir> --replies <dir> --out <dir> [--repo <dir>] [--check-packets <dir> | --verdicts <dir>]\n");
    return 0;
  }
  try {
    if (opts.packets && opts.replies) {
      const res = mergeReplies(opts);
      process.stdout.write(`cross-unit (${res.data.kind}): ${res.data.findings.length} new findings, ${res.data.summary.unresolved} unresolved\n`);
      if (res.data.findings.length && !opts.verdicts && !opts.checkPackets) {
        process.stdout.write("next: run second check on these new findings (--check-packets <dir> --check-severity low)\n");
      }
      return res.exit;
    }
    const res = writePackets(opts);
    process.stdout.write(`cross-unit (${res.kind}): wrote ${res.packets} prompt(s) to ${path.resolve(opts.out)}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`cross-unit: ${e.message}\n`);
    return 2;
  }
}

module.exports = {
  DATA_MARKER,
  ENTRY_MARKER,
  EXIT_MISSING,
  HOTPATH_MARKER,
  PERF_COMMIT_RE,
  historySeeds,
  main,
  mergeReplies,
  parseArgs,
  sameChain,
  statedInvariants,
  writePackets,
};

if (require.main === module) process.exit(main());
