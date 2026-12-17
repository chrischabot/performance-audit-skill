#!/usr/bin/env node
"use strict";

/**
 * Joins unit review and all cross-unit passes (plus optional `--also` repeated runs) into one
 * ranked `FINAL-REPORT.md`, `final.json`, and combined `baseline.json`, ordered by severity and
 * Amdahl impact tier, with complete five-field records and explicit audit gap disclosure.
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const gate = require("../diff-review/gate.cjs");
const units = require("./merge-units.cjs");
const crossUnit = require("./cross-unit.cjs");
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

function readBaselineFiles(dir, unitFile) {
  const sibling = path.join(path.dirname(unitFile), "baseline.json");
  const base = readJson(sibling);
  if (base && base.files && typeof base.files === "object") return base.files;
  const plans = walk(dir, "plan.json", 0, [], ["raw", "src", "node_modules", ".git", "agents", "apply"]);
  for (const pf of plans) {
    const p = readJson(pf);
    if (p && Array.isArray(p.units)) {
      const files = {};
      for (const u of p.units) if (u.blobs) Object.assign(files, u.blobs);
      if (Object.keys(files).length) return files;
    }
  }
  return {};
}

function sameEntry(a, b) {
  const ca = Boolean(a.chain);
  const cb = Boolean(b.chain);
  if (ca !== cb) return false;
  if (ca && cb) return crossUnit.sameChain(a, b);
  return units.sameDefect(a, b);
}

function buildSingle(dir, repo) {
  const unit = unitReport(dir);
  if (!unit) throw new Error(`no merged unit review (report/findings.json) in ${dir}`);
  const passes = walk(dir, "cross-unit.json").map((file) => ({ file, data: readJson(file) })).filter((p) => p.data && Array.isArray(p.data.findings));
  const itemsFiles = walk(dir, "items.json").map(readJson).filter((i) => i && Array.isArray(i.packets));
  const scope = Array.isArray(unit.data.scope) ? unit.data.scope : [];

  const all = [];
  const add = (f, step, isChain = false) => {
    const chain = Boolean(isChain || f.chain);
    const entry = {
      id: f.id,
      step,
      ...(chain ? { chain: true } : {}),
      severity: f.severity,
      confidence: f.confidence,
      catalogue_id: f.catalogue_id,
      category: f.category,
      impact_tier: f.impact_tier || classes.tierForCatalogueId(f.catalogue_id),
      title: f.title,
      file: f.file,
      line: f.line,
      function: f.function || "",
      path: f.path || "",
      evidence: f.evidence,
      expected_gain: f.expected_gain,
      risk: f.risk,
      fix: f.fix || "",
      check: f.check || null,
      tracked: f.tracked || null,
      holds_if: f.holds_if || null,
      ...(Array.isArray(f.profile_refs) && f.profile_refs.length ? { profile_refs: f.profile_refs } : {}),
      ...(f.profile_conflict ? { profile_conflict: f.profile_conflict } : {}),
      ...(Array.isArray(f.sources) && f.sources.length ? { sources: f.sources } : {}),
      ...(f.first_seen ? { first_seen: f.first_seen } : {}),
    };
    const twin = all.find((g) => sameEntry(g, entry));
    if (!twin) { all.push({ ...entry, also: [] }); return; }
    twin.also.push(`${entry.id} (${step})`);
    if (outranks(entry, twin)) Object.assign(twin, { ...entry, also: twin.also });
  };

  for (const f of unit.data.findings) add(f, "unit review", false);

  let outOfScope = 0;
  const groups = [];
  const seenGroupKeys = new Set();
  for (const p of passes) {
    outOfScope += Number((p.data.summary && p.data.summary.out_of_scope) || 0);
    const label = (STEPS.find(([k]) => k === p.data.kind) || [null, p.data.kind || "pass"])[1];
    const isChainPass = p.data.kind === "chains";
    for (const f of p.data.findings) {
      if (scope.length && !planner.inScope(String(f.file || "").replace(/^\.\//, ""), scope)) { outOfScope += 1; continue; }
      add(f, label, isChainPass);
    }
    for (const g of Array.isArray(p.data.groups) ? p.data.groups : []) {
      if (!g || !Array.isArray(g.ids) || g.ids.length < 2) continue;
      const key = `${[...new Set(g.ids)].sort().join("|")}::${g.root_cause || ""}`;
      if (seenGroupKeys.has(key)) continue;
      seenGroupKeys.add(key);
      groups.push({ ids: [...new Set(g.ids)], root_cause: g.root_cause || "", severity: g.severity || "medium", pass: p.data.kind || "cross-unit" });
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

  // Unresolved facts for owners: key by pass+packet+id so C-1 across passes don't collide,
  // while round 2 supersedes matching round 1 items by original id.
  const factsMap = new Map();
  const orderedPasses = [...passes].sort((a, b) => (a.data.kind === "round2" ? 1 : 0) - (b.data.kind === "round2" ? 1 : 0));
  for (const p of orderedPasses) {
    const passKind = p.data.kind || "cross-unit";
    for (const r of p.data.resolutions || []) {
      const rPass = r.pass || passKind;
      const rPkt = r.packet || path.basename(path.dirname(p.file));
      if (rPass === "round2") {
        // Supersede any round1 entry with matching original id.
        for (const key of [...factsMap.keys()]) {
          const existing = factsMap.get(key);
          if (existing && (existing.pass === "round1" || !existing.pass) && existing.id === r.id) {
            factsMap.delete(key);
          }
        }
        const key = `round2:${rPkt}:${r.id}`;
        if (r.verdict === "unresolved") factsMap.set(key, { ...r, pass: rPass, packet: rPkt });
        else factsMap.delete(key);
      } else {
        const key = `${rPass}:${rPkt}:${r.id}`;
        if (r.verdict === "unresolved") factsMap.set(key, { ...r, pass: rPass, packet: rPkt });
        else factsMap.delete(key);
      }
    }
  }
  const facts = [...factsMap.values()];

  const gaps = [];
  if (unit.data.summary.units.missing > 0) gaps.push(`${unit.data.summary.units.missing} unit(s) were not reviewed.`);
  if (unit.data.summary.rejected_findings > 0) gaps.push(`unit review: ${unit.data.summary.rejected_findings} raw finding(s) failed output schema validation and were dropped.`);
  gaps.push(...planner.checkoutGaps(unit.data.checkout));
  const unchecked = findings.filter((f) => !f.check).length;
  if (unchecked > 0) gaps.push(`${unchecked} finding(s) have no second-check verdict.`);
  const badLocs = findings.filter((f) => f.location_check && f.location_check.status === "bad").length;
  if (badLocs > 0) gaps.push(`${badLocs} finding(s) cite a file or line not found in --repo.`);
  for (const p of passes) {
    if (p.data.summary && p.data.summary.missing > 0) gaps.push(`${p.data.kind}: ${p.data.summary.missing} prompt(s) missing a usable reply.`);
    if (p.data.summary && p.data.summary.rejected_findings > 0) gaps.push(`${p.data.kind}: ${p.data.summary.rejected_findings} raw finding(s) failed output schema validation and were dropped.`);
  }
  for (const it of itemsFiles) {
    if (it.flows_dropped > 0) gaps.push(`hotpath: ${it.flows_dropped} flow(s) dropped over the ${it.flows} flow limit.`);
    if (it.groups_dropped > 0) gaps.push(`entry: ${it.groups_dropped} peer group(s) dropped over the ${it.groups} group limit.`);
    if (Array.isArray(it.unreadable_inventories) && it.unreadable_inventories.length > 0) {
      gaps.push(`entry: ${it.unreadable_inventories.length} inventory file(s) could not be parsed (${it.unreadable_inventories.map((x) => x.file).join(", ")}).`);
    }
  }
  const ranKinds = new Set(passes.map((p) => p.data.kind));
  const nothingKinds = new Set(itemsFiles.filter((i) => !i.packets.length).map((i) => i.kind));
  if (!ranKinds.has("round1") && !nothingKinds.has("round1") && ((unit.data.leads || []).length || (unit.data.open || []).length)) {
    gaps.push("cross-unit pass (round1) did not run while leads or open conditions exist.");
  }
  const hasVariantEligible = findings.some((f) => f.check && f.check.verdict === "confirmed" && gate.SEVERITIES.indexOf(f.severity) >= gate.SEVERITIES.indexOf("medium"));
  if (!ranKinds.has("variants") && !nothingKinds.has("variants") && hasVariantEligible) {
    gaps.push("variant search did not run while confirmed medium+ findings exist.");
  }
  if (!ranKinds.has("chains") && !nothingKinds.has("chains") && multipliers.length >= 2) {
    gaps.push(`compounding chain pass did not run while ${multipliers.length} multiplier findings exist.`);
  }

  return {
    dir: path.resolve(dir),
    commit: unit.data.commit,
    model: unit.data.model,
    effort: unit.data.effort,
    skill_version: unit.data.skill_version,
    scope,
    profile: unit.data.profile || null,
    org_context: unit.data.org_context || null,
    files: readBaselineFiles(dir, unit.file),
    steps: { ran: [...ranKinds], nothing_to_do: [...nothingKinds] },
    findings,
    multipliers,
    groups,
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
      const twin = merged.find((g) => sameEntry(g, f));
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

  const groups = [];
  const seenGroups = new Set();
  for (const r of runs) {
    for (const g of r.groups || []) {
      const key = `${[...new Set(g.ids)].sort().join("|")}::${g.root_cause || ""}`;
      if (!seenGroups.has(key)) { seenGroups.add(key); groups.push(g); }
    }
  }

  const facts = [];
  const seenFacts = new Set();
  for (const r of runs) {
    for (const f of r.facts) {
      const k = `${f.pass || ""}|${f.id}|${f.evidence}|${f.decides}`;
      if (!seenFacts.has(k)) { seenFacts.add(k); facts.push(f); }
    }
  }
  const gaps = [];
  const commits = new Set(runs.map((r) => r.commit).filter(Boolean));
  if (commits.size > 1) gaps.push(`Repeated runs audited different commits: ${[...commits].join(", ")}.`);
  runs.forEach((r, i) => r.gaps.forEach((g) => gaps.push(`Run ${i + 1}: ${g}`)));

  const files = {};
  for (const r of runs) Object.assign(files, r.files || {});

  return {
    ...runs[0],
    files,
    multi: true,
    runs: runs.map((r, i) => ({ run: i + 1, dir: r.dir, commit: r.commit, model: r.model, skill_version: r.skill_version, steps: r.steps })),
    found_by: {
      all_runs: findings.filter((f) => f.runs.length === runs.length).length,
      single_run: findings.filter((f) => f.runs.length === 1).length,
    },
    findings,
    multipliers,
    groups,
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
    const chainTag = f.chain ? " [CHAIN]" : "";
    const badLoc = f.location_check && f.location_check.status === "bad" ? " [LOCATION UNVERIFIED]" : "";
    lines.push(`### ${gate.codeSpan(f.id)} [${f.severity.toUpperCase()} | ${f.impact_tier}] [${f.catalogue_id}] ${gate.escapeMd(f.title)}${chainTag}${condTag}${badLoc}`);
    lines.push(`- **Where:** ${gate.codeSpan(`${f.file}:${f.line}`)}${f.function ? ` (${gate.codeSpan(f.function)})` : ""} (from ${f.step})`);
    lines.push(`- **What:** Check ${gate.codeSpan(f.catalogue_id)} (${gate.codeSpan(f.category)}) | Confidence: ${gate.codeSpan(f.confidence)} | Second check: ${gate.codeSpan(verdictTag)}`);
    if (f.path) lines.push(`- **Path:** ${gate.escapeMd(f.path)}`);
    lines.push(`- **Evidence:** ${gate.escapeMd(f.evidence)}`);
    lines.push(`- **Expected gain:** ${gate.escapeMd(f.expected_gain)}`);
    lines.push(`- **Risk:** ${gate.escapeMd(f.risk)}`);
    if (f.fix) lines.push(`- **Fix:** ${gate.escapeMd(f.fix)}`);
    if (f.holds_if) lines.push(`- **Holds if:** ${gate.escapeMd(f.holds_if)}`);
    if (f.tracked) lines.push(`- **Tracked:** ${gate.escapeMd(f.tracked)}`);
    if (f.profile_conflict) lines.push(`- **Profile conflict:** ${gate.escapeMd(f.profile_conflict)}`);
    if (f.sources && f.sources.length) lines.push(`- **Sources:** ${f.sources.map(gate.codeSpan).join(", ")}`);
    if (f.check && f.check.reason) lines.push(`- **Second-check note:** ${gate.escapeMd(f.check.reason)}${f.check.evidence ? ` (${gate.codeSpan(f.check.evidence)})` : ""}`);
    if (f.also && f.also.length) lines.push(`- **Also reported as:** ${f.also.join(", ")}`);
    lines.push("");
  }

  if (finalData.groups && finalData.groups.length) {
    lines.push(`## Root-cause groups (${finalData.groups.length})`, "");
    for (const g of finalData.groups) {
      lines.push(`- **${gate.escapeMd(g.root_cause || "Shared root cause")}** (${g.severity}): ${g.ids.map(gate.codeSpan).join(", ")}`);
    }
    lines.push("");
  }

  lines.push(`## 2. Multipliers (${finalData.multipliers.length})`, "");
  if (!finalData.multipliers.length) lines.push("None.", "");
  for (const m of finalData.multipliers) {
    lines.push(`- ${gate.codeSpan(m.id)} ([${m.catalogue_id}]) ${gate.codeSpan(`${m.file}:${m.line}`)} — **${gate.escapeMd(m.title)}** | Needs: ${gate.escapeMd((m.check && m.check.would_need) || "hot loop/caller")} | Gives: ${gate.escapeMd((m.check && m.check.would_give) || m.expected_gain)}`);
  }

  lines.push("", `## 3. Facts for the owners (${finalData.facts.length})`, "");
  if (!finalData.facts.length) lines.push("None.", "");
  for (const fact of finalData.facts) {
    const passTag = fact.pass ? ` [${fact.pass}]` : "";
    lines.push(`- ${gate.codeSpan(fact.id)}${passTag} (${gate.codeSpan(fact.evidence || "unknown")}): ${gate.escapeMd(fact.decides || fact.reason)}${fact.claim ? ` — _${gate.escapeMd(fact.claim)}_` : ""}`);
  }

  lines.push("", `## 4. Refuted and negligible (${finalData.dismissed.length})`, "");
  if (!finalData.dismissed.length) lines.push("None.", "");
  for (const d of finalData.dismissed) {
    lines.push(`- ${gate.codeSpan(d.id)} (${d.check.verdict}, [${d.catalogue_id}]) ${gate.codeSpan(`${d.file}:${d.line}`)} — ${gate.escapeMd(d.title)}: ${gate.escapeMd(d.check.reason)}`);
  }

  lines.push("", "---", "_Note: Read-only audit findings are source-grounded candidates. Follow `MEASUREMENT-AND-METHOD.md` and `APPLY-OPTIMIZATIONS.md` in the skill directory to benchmark baselines and verify every optimisation before merging._");
  return `${lines.join("\n").trim()}\n`;
}

function buildCombinedBaseline(merged) {
  const allFindings = [...merged.findings, ...merged.multipliers, ...merged.dismissed];
  return {
    version: units.BASELINE_VERSION,
    skill_version: merged.skill_version,
    commit: merged.commit,
    scope: merged.scope,
    profile: merged.profile || null,
    org_context: merged.org_context || null,
    files: merged.files || {},
    findings: allFindings.map((f) => Object.fromEntries(units.BASELINE_FIELDS.filter((k) => f[k] !== undefined && f[k] !== null).map((k) => [k, f[k]]))),
  };
}

function build(opts) {
  const dirs = [opts.out, ...opts.also];
  const runs = dirs.map((d) => buildSingle(d, opts.repo));
  const merged = mergeRuns(runs);
  const outDir = path.resolve(opts.out);
  const finalJson = { ...merged };
  delete finalJson.files;
  fs.writeFileSync(path.join(outDir, "final.json"), `${JSON.stringify(finalJson, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "FINAL-REPORT.md"), renderMarkdown(finalJson), "utf8");
  fs.writeFileSync(path.join(outDir, "baseline.json"), `${JSON.stringify(buildCombinedBaseline(merged), null, 2)}\n`, "utf8");
  return { exit: merged.gaps.length ? EXIT_GAPS : 0, data: finalJson };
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

module.exports = { EXIT_GAPS, STEPS, build, main, parseArgs };

if (require.main === module) process.exit(main());
