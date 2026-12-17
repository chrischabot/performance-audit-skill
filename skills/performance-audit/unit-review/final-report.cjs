#!/usr/bin/env node
"use strict";

/**
 * Joins unit review and all cross-unit passes (plus optional `--also` repeated runs) into one
 * ranked `FINAL-REPORT.md` and `final.json`, ordered by severity and Amdahl impact tier, with
 * complete five-field catalogue records and explicit audit gap disclosure.
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const gate = require("../diff-review/gate.cjs");
const units = require("./merge-units.cjs");
const planner = require("./plan-units.cjs");
const classes = require("../perf-classes.cjs");

const EXIT_GAPS = 3;
const STEPS = [
  ["round1", "cross-unit pass", true],
  ["round2", "cross-unit pass, round 2", false],
  ["hotpath", "hot-path flow pass", false],
  ["entry", "entry-point / query-surface pass", false],
  ["history", "history lens", false],
  ["variants", "variant search", false],
  ["chains", "compounding chain pass", false],
];
const SKIP_DIRS = ["raw", "src", "node_modules", ".git", "plan", "agents", "apply"];

function parseArgs(argv) {
  const opts = { out: null, repo: null, also: [], help: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--help" || argv[i] === "-h") return { ...opts, help: true };
    const key = { "--out": "out", "--repo": "repo", "--also": "also" }[argv[i]];
    if (!key || i + 1 >= argv.length) throw new Error(`unknown argument ${argv[i]}`);
    if (key === "also") opts.also.push(argv[++i]); else opts[key] = argv[++i];
  }
  if (!opts.out) throw new Error("--out is required");
  const dirs = [opts.out, ...opts.also].map((d) => path.resolve(d));
  if (new Set(dirs).size !== dirs.length) throw new Error("--out and each --also must be different directories");
  return opts;
}

function walk(dir, name, depth = 0, out = [], skip = SKIP_DIRS) {
  if (depth > 5) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !skip.includes(e.name) && !/^[_.]/.test(e.name)) walk(p, name, depth + 1, out, skip);
    else if (e.isFile() && e.name === name) out.push(p);
  }
  return out;
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return null; } };
const score = (x) => (units.isDismissed(x) ? 0 : x.check && x.check.verdict === "confirmed" ? 2 : 1);
const outranks = (a, b) => score(a) > score(b) || (score(a) === score(b) && units.findingRank(a) > units.findingRank(b));

function unitReport(dir) {
  const files = walk(dir, "findings.json").map((f) => [f, readJson(f)]).filter(([, d]) => d && d.summary && d.summary.units && Array.isArray(d.findings));
  if (!files.length) return null;
  files.sort((a, b) => b[1].summary.units.total - a[1].summary.units.total || b[1].findings.length - a[1].findings.length);
  return { file: files[0][0], data: files[0][1] };
}

function buildSingle(dir, repo) {
  const unit = unitReport(dir);
  if (!unit) throw new Error(`no merged unit review (report/findings.json) in ${dir}`);
  const passes = walk(dir, "cross-unit.json").map((file) => ({ file, data: readJson(file) })).filter((p) => p.data && Array.isArray(p.data.findings));
  const itemsFiles = walk(dir, "items.json").map(readJson).filter((i) => i && Array.isArray(i.packets));
  const scope = Array.isArray(unit.data.scope) ? unit.data.scope : [];

  const all = [];
  const add = (f, step) => {
    const twin = all.find((g) => units.sameDefect(g, f));
    const entry = {
      id: f.id, step, severity: f.severity, confidence: f.confidence, catalogue_id: f.catalogue_id,
      category: f.category, impact_tier: f.impact_tier || classes.tierForCatalogueId(f.catalogue_id),
      title: f.title, file: f.file, line: f.line, function: f.function || "", path: f.path || "",
      evidence: f.evidence, expected_gain: f.expected_gain, risk: f.risk, fix: f.fix || "",
      check: f.check || null, tracked: f.tracked || null, holds_if: f.holds_if || null,
    };
    if (!twin) { all.push({ ...entry, also: [] }); return; }
    twin.also.push(`${entry.id} (${step})`);
    if (outranks(entry, twin)) Object.assign(twin, { ...entry, also: twin.also });
  };
  for (const f of unit.data.findings) add(f, "unit review");
  let outOfScope = 0;
  for (const p of passes) {
    outOfScope += Number((p.data.summary && p.data.summary.out_of_scope) || 0);
    const label = (STEPS.find(([k]) => k === p.data.kind) || [null, p.data.kind || "pass"])[1];
    for (const f of p.data.findings) {
      if (scope.length && !planner.inScope(String(f.file || "").replace(/^\.\//, ""), scope)) { outOfScope += 1; continue; }
      add(f, label);
    }
  }

  const dismissed = all.filter(units.isDismissed);
  const multipliers = all.filter(units.isMultiplier);
  const findings = all.filter((f) => !units.isDismissed(f) && !units.isMultiplier(f)).map((f) => {
    const copy = { ...f };
    if (f.check && f.check.severity && f.check.severity !== f.severity) { copy.reported_severity = f.severity; copy.severity = f.check.severity; }
    if (f.check && f.check.impact_tier && f.check.impact_tier !== f.impact_tier) copy.impact_tier = f.check.impact_tier;
    if (repo) copy.location_check = gate.checkLocation(repo, copy);
    return copy;
  });
  findings.sort((a, b) => units.findingRank(b) - units.findingRank(a) || (a.file < b.file ? -1 : 1));

  // Unresolved facts for owners (round 2 supersedes round 1 on matching id).
  const factsMap = new Map();
  const orderedPasses = [...passes].sort((a, b) => (a.data.kind === "round2" ? 1 : 0) - (b.data.kind === "round2" ? 1 : 0));
  for (const p of orderedPasses) {
    for (const r of p.data.resolutions || []) {
      if (r.verdict === "unresolved") factsMap.set(r.id, r);
      else factsMap.delete(r.id);
    }
  }
  const facts = [...factsMap.values()];

  const gaps = [];
  if (unit.data.summary.units.missing > 0) gaps.push(`${unit.data.summary.units.missing} unit(s) were not reviewed.`);
  gaps.push(...planner.checkoutGaps(unit.data.checkout));
  const unchecked = findings.filter((f) => !f.check).length;
  if (unchecked > 0) gaps.push(`${unchecked} finding(s) have no second-check verdict.`);
  const badLocs = findings.filter((f) => f.location_check && f.location_check.status === "bad").length;
  if (badLocs > 0) gaps.push(`${badLocs} finding(s) cite a file or line not found in --repo.`);
  for (const p of passes) {
    if (p.data.summary && p.data.summary.missing > 0) gaps.push(`${p.data.kind}: ${p.data.summary.missing} prompt(s) missing a usable reply.`);
  }
  const ranKinds = new Set(passes.map((p) => p.data.kind));
  const nothingKinds = new Set(itemsFiles.filter((i) => !i.packets.length).map((i) => i.kind));
  if (!ranKinds.has("round1") && !nothingKinds.has("round1") && ((unit.data.leads || []).length || (unit.data.open || []).length)) {
    gaps.push("cross-unit pass (round1) did not run while leads or open conditions exist.");
  }

  return {
    dir: path.resolve(dir),
    commit: unit.data.commit,
    model: unit.data.model,
    effort: unit.data.effort,
    skill_version: unit.data.skill_version,
    scope,
    steps: { ran: [...ranKinds], nothing_to_do: [...nothingKinds] },
    findings,
    multipliers,
    facts,
    dismissed,
    out_of_scope: outOfScope,
    gaps,
    shallow: Boolean(unit.data.checkout && unit.data.checkout.shallow),
  };
}

function mergeRuns(runs) {
  if (runs.length === 1) return { ...runs[0], runs: [runs[0]], multi: false };
  const merged = [];
  const addFrom = (list, runIdx) => {
    for (const f of list) {
      const twin = merged.find((g) => units.sameDefect(g, f));
      if (!twin) {
        merged.push({ ...f, runs: [runIdx + 1], verdicts: [f.check ? f.check.verdict : "unchecked"] });
      } else {
        if (!twin.runs.includes(runIdx + 1)) twin.runs.push(runIdx + 1);
        twin.verdicts.push(f.check ? f.check.verdict : "unchecked");
        twin.also = [...(twin.also || []), `${f.id} (run ${runIdx + 1})`];
        if (outranks(f, twin)) {
          const keep = { runs: twin.runs, verdicts: twin.verdicts, also: twin.also };
          Object.assign(twin, f, keep);
        }
      }
    }
  };
  runs.forEach((r, i) => {
    addFrom(r.findings, i);
    addFrom(r.multipliers, i);
    addFrom(r.dismissed, i);
  });
  const findings = merged.filter((f) => !units.isDismissed(f) && !units.isMultiplier(f)).sort((a, b) => units.findingRank(b) - units.findingRank(a));
  const multipliers = merged.filter(units.isMultiplier);
  const dismissed = merged.filter(units.isDismissed);
  const facts = [];
  const seenFacts = new Set();
  for (const r of runs) {
    for (const f of r.facts) {
      const k = `${f.evidence}|${f.decides}`;
      if (!seenFacts.has(k)) { seenFacts.add(k); facts.push(f); }
    }
  }
  const gaps = [];
  const commits = new Set(runs.map((r) => r.commit).filter(Boolean));
  if (commits.size > 1) gaps.push(`Repeated runs audited different commits: ${[...commits].join(", ")}.`);
  runs.forEach((r, i) => r.gaps.forEach((g) => gaps.push(`Run ${i + 1}: ${g}`)));
  return {
    ...runs[0],
    multi: true,
    runs: runs.map((r, i) => ({ run: i + 1, dir: r.dir, commit: r.commit, model: r.model, skill_version: r.skill_version, steps: r.steps })),
    found_by: {
      all_runs: findings.filter((f) => f.runs.length === runs.length).length,
      single_run: findings.filter((f) => f.runs.length === 1).length,
    },
    findings,
    multipliers,
    facts,
    dismissed,
    gaps,
  };
}

function renderMarkdown(finalData) {
  const lines = ["# Final Performance & Efficiency Audit Report", ""];
  lines.push(`- **Commit:** \`${finalData.commit || "unknown"}\``);
  lines.push(`- **Scope:** ${planner.scopeText(finalData.scope, (s) => `\`${s}\``)}`);
  lines.push(`- **Passes run:** ${finalData.steps.ran.join(", ") || "unit review only"}`);
  if (finalData.steps.nothing_to_do.length) lines.push(`- **Ran, nothing to do:** ${finalData.steps.nothing_to_do.join(", ")}`);
  const confirmedCount = finalData.findings.filter((f) => f.check && f.check.verdict === "confirmed").length;
  const unclearCount = finalData.findings.filter((f) => f.check && f.check.verdict === "unclear").length;
  lines.push(`- **Summary:** ${finalData.findings.length} findings (${confirmedCount} confirmed, ${unclearCount} unclear), ${finalData.multipliers.length} multipliers, ${finalData.facts.length} owner questions, ${finalData.dismissed.length} refuted/negligible`);
  if (finalData.multi) lines.push(`- **Repeated runs (${finalData.runs.length}):** Found by all runs: ${finalData.found_by.all_runs}, single run only: ${finalData.found_by.single_run}`);
  if (finalData.gaps.length) {
    lines.push("", "### Audit gaps", "");
    for (const g of finalData.gaps) lines.push(`- ${g}`);
  }
  if (finalData.shallow) lines.push("", `> Note: ${planner.SHALLOW_NOTE}`);

  lines.push("", `## 1. Findings (${finalData.findings.length})`, "");
  if (!finalData.findings.length) lines.push("No confirmed or open performance bottlenecks found.", "");
  for (const f of finalData.findings) {
    const verdictTag = f.check ? f.check.verdict : "unchecked";
    const condTag = f.holds_if ? " [CONDITIONAL]" : "";
    const badLoc = f.location_check && f.location_check.status === "bad" ? " [LOCATION UNVERIFIED]" : "";
    lines.push(`### \`${f.id}\` [${f.severity.toUpperCase()} | ${f.impact_tier}] [${f.catalogue_id}] ${gate.escapeMd(f.title)}${condTag}${badLoc}`);
    lines.push(`- **Where:** \`${f.file}:${f.line}\`${f.function ? ` (\`${gate.escapeMd(f.function)}\`)` : ""} (from ${f.step})`);
    lines.push(`- **What:** Catalogue \`${f.catalogue_id}\` (\`${f.category}\`) | Confidence: \`${f.confidence}\` | Second check: \`${verdictTag}\``);
    if (f.path) lines.push(`- **Path:** ${gate.escapeMd(f.path)}`);
    lines.push(`- **Evidence:** ${gate.escapeMd(f.evidence)}`);
    lines.push(`- **Expected gain:** ${gate.escapeMd(f.expected_gain)}`);
    lines.push(`- **Risk:** ${gate.escapeMd(f.risk)}`);
    if (f.fix) lines.push(`- **Fix:** ${gate.escapeMd(f.fix)}`);
    if (f.holds_if) lines.push(`- **Holds if:** ${gate.escapeMd(f.holds_if)}`);
    if (f.tracked) lines.push(`- **Tracked:** ${gate.escapeMd(f.tracked)}`);
    if (f.check && f.check.reason) lines.push(`- **Second-check note:** ${gate.escapeMd(f.check.reason)}${f.check.evidence ? ` (\`${f.check.evidence}\`)` : ""}`);
    if (f.also && f.also.length) lines.push(`- **Also reported as:** ${f.also.join(", ")}`);
    lines.push("");
  }

  lines.push(`## 2. Multipliers (${finalData.multipliers.length})`, "");
  if (!finalData.multipliers.length) lines.push("None.", "");
  for (const m of finalData.multipliers) {
    lines.push(`- \`${m.id}\` ([${m.catalogue_id}]) \`${m.file}:${m.line}\` — **${gate.escapeMd(m.title)}** | Needs: ${gate.escapeMd((m.check && m.check.would_need) || "hot loop/caller")} | Gives: ${gate.escapeMd((m.check && m.check.would_give) || m.expected_gain)}`);
  }

  lines.push("", `## 3. Facts for the owners (${finalData.facts.length})`, "");
  if (!finalData.facts.length) lines.push("None.", "");
  for (const fact of finalData.facts) {
    lines.push(`- \`${fact.id}\` (\`${fact.evidence || "unknown"}\`): ${gate.escapeMd(fact.decides || fact.reason)}${fact.claim ? ` — _${gate.escapeMd(fact.claim)}_` : ""}`);
  }

  lines.push("", `## 4. Refuted and negligible (${finalData.dismissed.length})`, "");
  if (!finalData.dismissed.length) lines.push("None.", "");
  for (const d of finalData.dismissed) {
    lines.push(`- \`${d.id}\` (${d.check.verdict}, [${d.catalogue_id}]) \`${d.file}:${d.line}\` — ${gate.escapeMd(d.title)}: ${gate.escapeMd(d.check.reason)}`);
  }

  lines.push("", "---", "_Note: Read-only audit findings are source-grounded candidates. Follow [MEASUREMENT-AND-METHOD.md](MEASUREMENT-AND-METHOD.md) and [APPLY-OPTIMIZATIONS.md](APPLY-OPTIMIZATIONS.md) to benchmark baselines and verify every optimisation before merging._");
  return `${lines.join("\n").trim()}\n`;
}

function build(opts) {
  const dirs = [opts.out, ...opts.also];
  const runs = dirs.map((d) => buildSingle(d, opts.repo));
  const merged = mergeRuns(runs);
  const outDir = path.resolve(opts.out);
  fs.writeFileSync(path.join(outDir, "final.json"), `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "FINAL-REPORT.md"), renderMarkdown(merged), "utf8");
  return { exit: merged.gaps.length ? EXIT_GAPS : 0, data: merged };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`final-report: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node final-report.cjs --out <audit dir> [--repo <checkout>] [--also <audit dir>]...\n");
    return 0;
  }
  try {
    const res = build(opts);
    process.stdout.write(`final-report: ${res.data.findings.length} findings, ${res.data.multipliers.length} multipliers, ${res.data.facts.length} owner facts, ${res.data.gaps.length} gap(s) -> ${path.resolve(opts.out, "FINAL-REPORT.md")}\n`);
    return res.exit;
  } catch (e) {
    process.stderr.write(`final-report: ${e.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main());

module.exports = { EXIT_GAPS, STEPS, build, main, parseArgs };
