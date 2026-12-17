#!/usr/bin/env node
"use strict";

/**
 * Merges unit review replies, deduplicates findings (sameDefect), carries unchanged baseline findings,
 * writes findings.json, report.md, baseline.json, and optional SARIF, and handles the second-check loop
 * (--check-packets -> checkers -> --verdicts).
 *
 * Node built-ins only.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const classes = require("../perf-classes.cjs");
const gate = require("../diff-review/gate.cjs");
const { SHALLOW_NOTE, checkoutGaps, scopeParts, scopeText } = require("./plan-units.cjs");
const targetFiles = require("../target-files.cjs");

const BASELINE_VERSION = 1;
const EXIT_UNITS_MISSING = 3;
const LIMITS = Object.freeze({
  resultBytes: 8 * 1024 * 1024,
  leadsPerUnit: 30,
  openPerUnit: 15,
  noteChars: 6000,
  reportFindings: 200,
  checkFindings: 10,
  profileBytes: 60000,
});
const CHECK_FIELDS = ["title", "severity", "confidence", "catalogue_id", "impact_tier", "category", "file", "line", "function", "path", "evidence", "expected_gain", "risk", "profile_conflict", "holds_if"];
const FINDING_ID = gate.KNOWN_ID;
const BASELINE_FIELDS = ["id", "file", "line", "function", "catalogue_id", "category", "impact_tier", "title", "severity", "confidence", "path", "evidence", "expected_gain", "risk", "fix",
  "profile_refs", "profile_conflict", "holds_if", "tracked", "sources", "first_seen", "check"];
const CHECK_VERDICTS = ["confirmed", "multiplier", "refuted", "negligible", "unclear"];
const CHECK_FACTS = ["hotness", "scale_bound", "existing_mitigation", "fix_risk", "would_need", "would_give"];
const DOMINANT_COST = ["major", "moderate", "minor", "negligible"];
const READ_CHECK = Object.freeze({ verdicts: CHECK_VERDICTS, fields: CHECK_FACTS, dominantCost: DOMINANT_COST });
const DISMISSED = ["refuted", "negligible"];
const isDismissed = (f) => Boolean(f.check) && DISMISSED.includes(f.check.verdict);
const isMultiplier = (f) => Boolean(f.check) && f.check.verdict === "multiplier";

const JOIN = Object.freeze({ lines: 3, categoryLines: 15, overlap: 0.7 });
const STOP_WORDS = new Set(("a an and are as at be by can for from in into is it its no not of on or that the this to via when with without").split(" "));
const titleWords = (title) => String(title || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP_WORDS.has(w));

function sameDefect(a, b) {
  if (!a || !b || a.file !== b.file) return false;
  const apart = Math.abs((a.line || 0) - (b.line || 0));
  const confirmed = (f) => Boolean(f.check) && f.check.verdict === "confirmed";
  const otherCat = Boolean(a.catalogue_id && b.catalogue_id && a.catalogue_id !== b.catalogue_id && a.category !== b.category);
  if (apart <= JOIN.lines && !otherCat && !(confirmed(a) && confirmed(b))) return true;
  const wa = titleWords(a.title);
  const wb = titleWords(b.title);
  if (wa.length && wa.join(" ") === wb.join(" ")) return true;
  const sameKind = (Boolean(a.catalogue_id) && a.catalogue_id === b.catalogue_id) || (Boolean(a.category) && a.category === b.category);
  const near = apart <= JOIN.lines || (sameKind && apart <= JOIN.categoryLines);
  if (!near || !wa.length || !wb.length) return false;
  const sb = new Set(wb);
  const shared = new Set(wa.filter((w) => sb.has(w))).size;
  return shared / Math.min(new Set(wa).size, sb.size) >= JOIN.overlap;
}

function findingRank(f) {
  const sev = f.check && f.check.severity ? f.check.severity : f.severity;
  const tier = f.check && f.check.impact_tier ? f.check.impact_tier : f.impact_tier;
  return gate.SEVERITIES.indexOf(sev) * 100 + classes.IMPACT_TIERS.indexOf(tier) * 10 + gate.CONFIDENCES.indexOf(f.confidence);
}

function stableId(f, used) {
  const base = `P-${crypto.createHash("sha256").update(`${f.file}\0${f.catalogue_id}\0${f.category}\0${f.title}`).digest("hex").slice(0, 10)}`;
  if (!used.has(base)) { used.add(base); return base; }
  for (let i = 2; i < 999; i += 1) {
    const cand = `${base}-${i}`;
    if (!used.has(cand)) { used.add(cand); return cand; }
  }
  return base;
}

function parseArgs(argv) {
  const opts = {
    plan: null, results: [], out: null, repo: null, baseline: null, sarif: null, showLow: "high",
    model: null, effort: null, checkPackets: null, verdicts: null, checkSeverity: "low", checkInstructions: null, help: false,
  };
  const values = {
    "--model": "model", "--effort": "effort", "--plan": "plan", "--results": "results", "--out": "out",
    "--repo": "repo", "--baseline": "baseline", "--sarif": "sarif", "--show-low": "showLow",
    "--check-packets": "checkPackets", "--verdicts": "verdicts", "--check-severity": "checkSeverity", "--check-instructions": "checkInstructions",
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--help" || argv[i] === "-h") return { ...opts, help: true };
    if (!values[argv[i]]) throw new Error(`unknown argument ${argv[i]}`);
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`);
    const v = argv[++i];
    if (argv[i - 1] === "--results") opts.results.push(v);
    else opts[values[argv[i - 1]]] = v;
  }
  if (!opts.plan) throw new Error("--plan is required");
  if (!opts.out) throw new Error("--out is required");
  if (!gate.CONFIDENCES.includes(opts.showLow)) throw new Error(`--show-low: one of ${gate.CONFIDENCES.join(", ")}`);
  if (!gate.SEVERITIES.includes(opts.checkSeverity)) throw new Error(`--check-severity: one of ${gate.SEVERITIES.join(", ")}`);
  if (opts.checkPackets && opts.verdicts) throw new Error("--check-packets and --verdicts are two steps: give one");
  return opts;
}

function readJson(file, what) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { throw new Error(`cannot read ${what} ${file} (${e.code || "not JSON"})`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${what} ${file} is not a JSON object`);
  return data;
}

function readUnit(dir, unit) {
  const file = [".json", ".txt", ".md"].map((ext) => path.join(dir, `${unit.id}${ext}`)).find((f) => fs.existsSync(f));
  if (!file) return { error: "no output" };
  if (fs.statSync(file).size > LIMITS.resultBytes) return { error: "output above size limit" };
  let review;
  try { review = gate.extractReview(fs.readFileSync(file, "utf8")); }
  catch (e) { if (e instanceof gate.OutputError) return { error: e.message }; throw e; }
  const out = { findings: [], leads: [], open: [], notes: typeof review.notes === "string" ? gate.cleanText(review.notes, LIMITS.noteChars) : "", rejected: 0 };
  for (const f of review.findings) {
    try {
      const clean = gate.normaliseFinding(f);
      if (typeof f.previous === "string" && FINDING_ID.test(f.previous)) clean.previous = f.previous;
      out.findings.push(clean);
    } catch (e) {
      if (!(e instanceof gate.OutputError)) throw e;
      out.rejected += 1;
    }
  }
  if (review.findings.length && !out.findings.length) {
    return { error: `every finding (${review.findings.length}) failed the output contract` };
  }
  for (const lead of (Array.isArray(review.leads) ? review.leads : []).slice(0, LIMITS.leadsPerUnit)) {
    if (!lead || typeof lead !== "object" || typeof lead.file !== "string" || typeof lead.question !== "string") continue;
    const line = Number.isInteger(lead.line) && lead.line > 0 ? lead.line : null;
    out.leads.push({ file: gate.cleanText(lead.file, 400).replace(/^\.\//, ""), line, question: gate.cleanText(lead.question, 600), from: unit.id });
  }
  for (const item of (Array.isArray(review.open) ? review.open : []).slice(0, LIMITS.openPerUnit)) {
    if (!item || typeof item !== "object" || typeof item.claim !== "string" || typeof item.decides !== "string") continue;
    const line = Number.isInteger(item.line) && item.line > 0 ? item.line : null;
    out.open.push({
      file: typeof item.file === "string" ? gate.cleanText(item.file, 400).replace(/^\.\//, "") : "",
      line,
      claim: gate.cleanText(item.claim, 600),
      decides: gate.cleanText(item.decides, 600),
      look: typeof item.look === "string" ? gate.cleanText(item.look, 400) : "",
      from: unit.id,
    });
  }
  return out;
}

function checkGroups(findings, severity) {
  const minIdx = gate.SEVERITIES.indexOf(severity);
  const items = findings.filter((f) => !f.check && gate.SEVERITIES.indexOf(f.severity) >= minIdx);
  const groups = [];
  for (let i = 0; i < items.length; i += LIMITS.checkFindings) {
    groups.push({ name: `check-${String(groups.length + 1).padStart(3, "0")}`, findings: items.slice(i, i + LIMITS.checkFindings) });
  }
  return groups;
}

function checkProfile(plan, repo) {
  const prof = plan.profile;
  if (!prof || typeof prof.path !== "string") return "The repository has no `PERFORMANCE-PROFILE.md` file.";
  const read = repo ? targetFiles.readTarget(repo, prof.path, { maxBytes: LIMITS.profileBytes, acceptLinks: targetFiles.linksAccepted(plan) }) : {};
  if (read.text !== undefined && crypto.createHash("sha256").update(read.text).digest("hex") === prof.sha256) {
    const body = read.text.trim();
    const fence = gate.fenceFor(body);
    return `The performance profile of the repository is \`${prof.path}\`:\n\n${fence}markdown\n${body}\n${fence}`;
  }
  return `The performance profile of the repository is \`${prof.path}\`. Read it before deciding.`;
}

function renderCheckPacket(instructions, plan, group, repo) {
  const rows = group.findings.map((f) => ({ id: f.id, ...Object.fromEntries(CHECK_FIELDS.filter((k) => f[k] !== undefined && f[k] !== "").map((k) => [k, f[k]])) }));
  const rowsJson = JSON.stringify(rows, null, 1);
  const fence = gate.fenceFor(rowsJson);
  const { include, exclude } = scopeParts(Array.isArray(plan.scope) ? plan.scope : []);
  const scope = `${include.length ? include.join(", ") : "this repository"}${exclude.length ? ` except ${exclude.join(", ")}` : ""}`;
  return `${classes.withParts(instructions.trim(), { MARKER: gate.CHECK_MARKER }, path.join(__dirname, ".."))}\n\n${gate.CHECK_MARKER}\n\nThe audit read ${scope}.\n\n${fence}json\n${rowsJson}\n${fence}\n\n${checkProfile(plan, repo)}\n\n${gate.endMarker(gate.CHECK_MARKER)}\n\nCheck the performance findings now. Reply with the JSON object only.\n`;
}

function applyVerdicts(dir, groups) {
  const counts = { checked: 0, ...Object.fromEntries(CHECK_VERDICTS.map((v) => [v, 0])), missing: 0, outputs_missing: [] };
  for (const g of groups) {
    const file = [".json", ".txt", ".md"].map((ext) => path.join(dir, `${g.name}${ext}`)).find((f) => fs.existsSync(f));
    if (!file) { counts.missing += g.findings.length; counts.outputs_missing.push(g.name); continue; }
    const parsed = gate.readVerdicts(fs.readFileSync(file, "utf8"), READ_CHECK);
    if (parsed.error || !parsed.byId) { counts.missing += g.findings.length; counts.outputs_missing.push(g.name); continue; }
    for (const f of g.findings) {
      const v = parsed.byId.get(f.id);
      if (!v) { counts.missing += 1; continue; }
      f.check = v;
      counts.checked += 1;
      counts[v.verdict] = (counts[v.verdict] || 0) + 1;
    }
  }
  return counts;
}

function renderReport(data, opts) {
  const lines = ["# Performance unit review report", ""];
  const u = data.summary.units;
  lines.push(`- **Commit:** \`${data.commit || "unknown"}\``);
  lines.push(`- **Scope:** ${scopeText(data.scope, (s) => `\`${s}\``)}`);
  lines.push(`- **Units:** ${u.reviewed}/${u.total} reviewed${u.carried ? ` (${u.carried} carried from baseline)` : ""}${u.missing ? ` — **INCOMPLETE (${u.missing} not reviewed)**` : ""}`);
  if (data.model) lines.push(`- **Model:** \`${data.model}\`${data.effort ? ` (effort \`${data.effort}\`)` : ""}`);
  if (data.summary.second_check) {
    const sc = data.summary.second_check;
    lines.push(`- **Second check:** ${sc.checked} checked (${sc.confirmed} confirmed, ${sc.multiplier} multipliers, ${sc.refuted} refuted, ${sc.negligible} negligible, ${sc.unclear} unclear${sc.missing ? `, ${sc.missing} missing` : ""})`);
  }
  if (data.summary.rejected_findings) {
    lines.push(`- **Gap:** ${data.summary.rejected_findings} raw finding(s) failed the output schema and were dropped during merge.`);
  }
  const gaps = checkoutGaps(data.checkout);
  for (const g of gaps) lines.push(`- **Gap:** ${g}`);
  if (data.checkout && data.checkout.shallow) lines.push(`- **Note:** ${SHALLOW_NOTE}`);
  lines.push("");

  const active = data.findings.filter((f) => !isDismissed(f) && !isMultiplier(f));
  const multipliers = data.findings.filter(isMultiplier);
  const dismissed = data.findings.filter(isDismissed);

  lines.push(`## Findings (${active.length})`, "");
  if (!active.length) lines.push("No active performance findings.", "");
  for (const f of active.slice(0, LIMITS.reportFindings)) {
    const sev = f.check && f.check.severity ? f.check.severity : f.severity;
    const tier = f.check && f.check.impact_tier ? f.check.impact_tier : f.impact_tier;
    if (sev === "low" && gate.CONFIDENCES.indexOf(f.confidence) < gate.CONFIDENCES.indexOf(opts.showLow)) {
      lines.push(`- ${gate.codeSpan(f.id)} (low/${f.confidence}, [${f.catalogue_id}]) ${gate.codeSpan(`${f.file}:${f.line}`)} — ${gate.escapeMd(f.title)}`);
      continue;
    }
    lines.push(`### ${gate.codeSpan(f.id)} [${sev.toUpperCase()} | ${tier}] [${f.catalogue_id}] ${gate.escapeMd(f.title)}`);
    lines.push(`- **Where:** ${gate.codeSpan(`${f.file}:${f.line}`)}${f.function ? ` (${gate.codeSpan(f.function)})` : ""} (unit ${gate.codeSpan(f.unit)})`);
    lines.push(`- **What:** Check ${gate.codeSpan(f.catalogue_id)} (${gate.codeSpan(f.category)}) — confidence ${gate.codeSpan(f.confidence)}`);
    if (f.path) lines.push(`- **Path:** ${gate.escapeMd(f.path)}`);
    lines.push(`- **Evidence:** ${gate.escapeMd(f.evidence)}`);
    lines.push(`- **Expected gain:** ${gate.escapeMd(f.expected_gain)}`);
    lines.push(`- **Risk:** ${gate.escapeMd(f.risk)}`);
    if (f.fix) lines.push(`- **Fix:** ${gate.escapeMd(f.fix)}`);
    if (f.holds_if) lines.push(`- **Holds if:** ${gate.escapeMd(f.holds_if)}`);
    if (f.check) lines.push(`- **Second check:** \`${f.check.verdict}\` — ${gate.escapeMd(f.check.reason)}${f.check.evidence ? ` (\`${f.check.evidence}\`)` : ""}`);
    lines.push("");
  }

  if (multipliers.length) {
    lines.push(`## Multipliers (${multipliers.length})`, "");
    for (const f of multipliers) {
      lines.push(`- \`${f.id}\` ([${f.catalogue_id}]) \`${f.file}:${f.line}\` — **${gate.escapeMd(f.title)}** | Needs: ${gate.escapeMd(f.check.would_need || "hot caller")} | Gives: ${gate.escapeMd(f.check.would_give || f.expected_gain)}`);
    }
    lines.push("");
  }

  if (dismissed.length) {
    lines.push(`## Refuted and negligible (${dismissed.length})`, "");
    for (const f of dismissed) {
      lines.push(`- \`${f.id}\` (${f.check.verdict}, [${f.catalogue_id}]) \`${f.file}:${f.line}\` — ${gate.escapeMd(f.title)}: ${gate.escapeMd(f.check.reason)}`);
    }
    lines.push("");
  }

  if (data.missing_units.length) {
    lines.push("## Not reviewed", "");
    for (const m of data.missing_units) lines.push(`- \`${m.unit}\`: ${m.error}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

function merge(opts) {
  const plan = readJson(opts.plan, "plan");
  if (!Array.isArray(plan.units)) throw new Error("plan.json missing units array");
  const baselinePath = opts.baseline || (plan.baseline_path && fs.existsSync(plan.baseline_path) ? plan.baseline_path : null);
  const baseline = baselinePath ? readJson(baselinePath, "baseline") : null;
  const hasCarriedUnits = plan.units.some((u) => !u.packet && u.current);
  if (hasCarriedUnits && !baseline) {
    throw new Error("plan has carried (--stale-only) units but no baseline could be loaded; pass --baseline <baseline.json>");
  }
  const baselineFindings = baseline && Array.isArray(baseline.findings) ? baseline.findings : [];

  const packetsNeeded = plan.units.filter((u) => Boolean(u.packet));
  if (packetsNeeded.length && !opts.results.length) throw new Error("--results is required when plan has packets");

  const findings = [];
  const leads = [];
  const open = [];
  const notes = [];
  const missingUnits = [];
  const reviewedFiles = {};
  let carriedUnits = 0;
  let rejectedFindings = 0;

  for (const unit of plan.units) {
    if (!unit.packet && unit.current && baseline) {
      carriedUnits += 1;
      for (const f of unit.files) reviewedFiles[f] = unit.blobs[f];
      const set = new Set(unit.files);
      for (const bf of baselineFindings) {
        if (!set.has(bf.file)) continue;
        try {
          const clean = gate.normaliseFinding(bf);
          if (typeof bf.id === "string" && FINDING_ID.test(bf.id)) clean.id = bf.id;
          if (bf.check && typeof bf.check === "object") clean.check = bf.check;
          findings.push({ ...clean, unit: unit.id, carried: true, first_seen: bf.first_seen || baseline.commit || null });
        } catch (_) { /* skip malformed baseline item */ }
      }
      continue;
    }

    let gotAny = false;
    let lastError = "no output";
    for (const dir of opts.results) {
      const res = readUnit(dir, unit);
      if (res.error) { lastError = res.error; continue; }
      gotAny = true;
      rejectedFindings += res.rejected || 0;
      for (const f of res.findings) {
        const twin = findings.find((x) => sameDefect(x, f));
        if (twin) {
          if (findingRank(f) > findingRank(twin) || twin.carried) {
            const also = [...(twin.also || []), twin.title];
            delete twin.check;
            delete twin.carried;
            Object.assign(twin, f, { unit: unit.id, also });
          } else {
            twin.also = [...(twin.also || []), f.title];
          }
        } else {
          findings.push({ ...f, unit: unit.id, first_seen: plan.commit || null });
        }
      }
      leads.push(...res.leads);
      open.push(...res.open);
      if (res.notes) notes.push({ unit: unit.id, text: res.notes });
    }
    if (!gotAny) {
      missingUnits.push({ unit: unit.id, error: lastError });
    } else {
      for (const f of unit.files) reviewedFiles[f] = unit.blobs[f];
    }
  }

  // Assign stable IDs (preserving previous baseline IDs where matched).
  const usedIds = new Set();
  for (const f of findings) {
    if (f.id && FINDING_ID.test(f.id) && !usedIds.has(f.id)) { usedIds.add(f.id); continue; }
    if (f.previous && FINDING_ID.test(f.previous) && !usedIds.has(f.previous)) {
      f.id = f.previous;
      usedIds.add(f.id);
      continue;
    }
    f.id = stableId(f, usedIds);
  }

  findings.sort((a, b) => findingRank(b) - findingRank(a) || (a.file < b.file ? -1 : 1));
  if (opts.repo) {
    for (const f of findings) f.location_check = gate.checkLocation(opts.repo, f);
  }

  let secondCheck = null;
  let checkPacketsWritten = 0;
  if (opts.checkPackets) {
    const groups = checkGroups(findings, opts.checkSeverity);
    const instrText = fs.readFileSync(opts.checkInstructions || path.join(__dirname, "verify.md"), "utf8");
    fs.mkdirSync(opts.checkPackets, { recursive: true });
    for (const g of groups) {
      fs.writeFileSync(path.join(opts.checkPackets, `${g.name}.md`), renderCheckPacket(instrText, plan, g, opts.repo), "utf8");
      checkPacketsWritten += 1;
    }
  } else if (opts.verdicts) {
    const groups = checkGroups(findings, opts.checkSeverity);
    secondCheck = applyVerdicts(opts.verdicts, groups);
    findings.sort((a, b) => findingRank(b) - findingRank(a) || (a.file < b.file ? -1 : 1));
  }

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });

  const data = {
    version: BASELINE_VERSION,
    skill_version: plan.skill_version,
    commit: plan.commit,
    scope: plan.scope,
    model: opts.model,
    effort: opts.effort,
    profile: plan.profile,
    org_context: plan.org_context,
    symlinks: plan.symlinks,
    ...(plan.checkout ? { checkout: plan.checkout } : {}),
    summary: {
      units: { total: plan.units.length, reviewed: plan.units.length - missingUnits.length, carried: carriedUnits, missing: missingUnits.length },
      findings: findings.length,
      rejected_findings: rejectedFindings,
      leads: leads.length,
      open: open.length,
      ...(secondCheck ? { second_check: secondCheck } : {}),
    },
    findings,
    leads,
    open,
    notes,
    missing_units: missingUnits,
  };

  fs.writeFileSync(path.join(outDir, "findings.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "report.md"), renderReport(data, opts), "utf8");

  const baselineOut = {
    version: BASELINE_VERSION,
    skill_version: plan.skill_version,
    commit: plan.commit,
    scope: plan.scope,
    profile: plan.profile,
    org_context: plan.org_context,
    files: reviewedFiles,
    findings: findings.map((f) => Object.fromEntries(BASELINE_FIELDS.filter((k) => f[k] !== undefined).map((k) => [k, f[k]]))),
  };
  fs.writeFileSync(path.join(outDir, "baseline.json"), `${JSON.stringify(baselineOut, null, 2)}\n`, "utf8");
  if (opts.sarif) {
    fs.mkdirSync(path.dirname(path.resolve(opts.sarif)), { recursive: true });
    fs.writeFileSync(opts.sarif, `${JSON.stringify(gate.toSarif(findings.filter((f) => !isDismissed(f))), null, 2)}\n`, "utf8");
  }

  return { exit: missingUnits.length ? EXIT_UNITS_MISSING : 0, data, checkPacketsWritten };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`merge-units: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node merge-units.cjs --plan <plan.json> --results <dir> --out <dir> [--repo <dir>] [--baseline <file>] [--sarif <file>] [--check-packets <dir> | --verdicts <dir>] [--check-severity low]\n");
    return 0;
  }
  try {
    const res = merge(opts);
    const u = res.data.summary.units;
    const status = res.exit === EXIT_UNITS_MISSING ? `INCOMPLETE (${u.missing} units missing)` : "complete";
    process.stdout.write(`merge-units: ${res.data.findings.length} findings, ${res.data.leads.length} leads, ${res.data.open.length} open — ${status}\n`);
    if (opts.checkPackets) process.stdout.write(`next: run ${res.checkPacketsWritten} second-check agent(s) on ${opts.checkPackets}, then re-run merge-units.cjs with --verdicts\n`);
    else if (!opts.verdicts && res.data.findings.length) process.stdout.write("next: run merge-units.cjs with --check-packets <dir> --check-severity low\n");
    else if (res.exit === 0) process.stdout.write("next: run cross-unit.cjs for round 1 cross-unit pass\n");
    return res.exit;
  } catch (e) {
    process.stderr.write(`merge-units: ${e.message}\n`);
    return 2;
  }
}

module.exports = {
  BASELINE_FIELDS,
  BASELINE_VERSION,
  CHECK_FIELDS,
  CHECK_VERDICTS,
  DISMISSED,
  EXIT_UNITS_MISSING,
  READ_CHECK,
  applyVerdicts,
  checkGroups,
  findingRank,
  isDismissed,
  isMultiplier,
  main,
  merge,
  parseArgs,
  renderCheckPacket,
  sameDefect,
  stableId,
};

if (require.main === module) process.exit(main());
