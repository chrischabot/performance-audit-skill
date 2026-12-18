#!/usr/bin/env node
"use strict";

/**
 * Joins unit review and all cross-unit passes (plus optional `--also` repeated runs) into one
 * ranked `FINAL-REPORT.md`, `final.json`, and combined `baseline.json`, ordered by severity and
 * Amdahl impact tier, with complete five-field records and explicit audit gap disclosure.
 *
 * Node built-ins only.
 */

const fs = require("node:fs");
const path = require("node:path");
const { isRecord } = require("../lib/agent-reply.cjs");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const findingMatch = require("../lib/finding-match.cjs");
const findingRules = require("../lib/finding-rules.cjs");
const repoFiles = require("../lib/repo-files.cjs");
const sanitize = require("../lib/sanitize.cjs");
const targetFiles = require("../lib/target-files.cjs");
const vocab = require("../lib/vocabulary.cjs");
const { sameChain } = require("./cross-unit-merge.cjs");
const units = require("./merge-units.cjs");

/** @typedef {import("../lib/types").Finding} Finding */
/** @typedef {import("../lib/types").IdentifiedFinding} IdentifiedFinding */
/** @typedef {import("../lib/types").UnitReport} UnitReport */
/** @typedef {import("../lib/types").CrossUnitReport} CrossUnitReport */
/** @typedef {import("../lib/types").CrossUnitItems} CrossUnitItems */
/** @typedef {import("../lib/types").Resolution} Resolution */
/** @typedef {import("../lib/types").RootCauseGroup} RootCauseGroup */
/** @typedef {import("../lib/types").Baseline} Baseline */
/** @typedef {import("../lib/types").Plan} Plan */
/** @typedef {IdentifiedFinding & { step: string; also: string[] }} Entry */
/** @typedef {Entry & { runs: number[]; verdicts: string[] }} RepeatedEntry */
/** @typedef {{ file: string; data: CrossUnitReport }} CrossPass */
/** @typedef {ReturnType<typeof buildSingle>} SingleRun */

/**
 * @typedef {object} MergedParts
 * @property {boolean} multi
 * @property {(Pick<SingleRun, "dir" | "commit" | "model" | "skill_version" | "symlinks" | "steps"> & { run?: number })[]} runs
 * @property {{ all_runs: number; single_run: number }} [found_by] set only for repeated runs
 */
/** @typedef {SingleRun & MergedParts} MergedRun */

const EXIT_GAPS = 3;
/** Findings with a full entry in the report. The rest get one line, and final.json has the details of all. */
const FULL_FINDINGS = 50;
const REPORTED_AREAS = 10;

/** @type {Readonly<Record<string, string>>} */
const STEP_LABELS = Object.freeze({
  round1: "cross-unit pass",
  round2: "cross-unit pass, round 2",
  hotpath: "hot-path flow pass",
  entry: "entry-point / query-surface pass",
  history: "history lens",
  variants: "variant search",
  chains: "compounding chain pass",
});

const SKIP_DIRS = ["raw", "src", "node_modules", ".git", "plan", "agents", "apply"];

const USAGE =
  "Usage: node final-report.cjs --out <audit dir> [--repo <checkout>] [--also <audit dir>]... [--note <gap>]...";

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, { values: ["--out", "--repo"], lists: ["--also", "--note"] });
  const opts = {
    out: args.required("--out"),
    repo: args.value("--repo"),
    also: args.list("--also"),
    notes: args.list("--note"),
  };
  const dirs = [opts.out, ...opts.also].map((d) => path.resolve(d));
  if (new Set(dirs).size !== dirs.length) throw new Error("--out and each --also must be different directories");
  return opts;
}

/**
 * The paths of every file called `name` below `dir`.
 * @param {string} dir
 * @param {string} name
 * @param {string[]} [skip]
 * @param {number} [depth]
 * @returns {string[]}
 */
function walk(dir, name, skip = SKIP_DIRS, depth = 0) {
  if (depth > 5) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !skip.includes(e.name) && !/^[_.]/.test(e.name)) return walk(p, name, skip, depth + 1);
    return e.isFile() && e.name === name ? [p] : [];
  });
}

/**
 * @param {string} file
 * @returns {unknown}
 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * @param {unknown} v
 * @returns {v is UnitReport}
 */
const isUnitReport = (v) =>
  isRecord(v) && isRecord(v.summary) && isRecord(v.summary.units) && Array.isArray(v.findings);

/**
 * @param {unknown} v
 * @returns {v is CrossUnitReport}
 */
const isCrossUnitReport = (v) => isRecord(v) && Array.isArray(v.findings);

/**
 * @param {unknown} v
 * @returns {v is CrossUnitItems}
 */
const isCrossUnitItems = (v) => isRecord(v) && Array.isArray(v.packets);

/**
 * @param {unknown} v
 * @returns {v is Baseline}
 */
const isBaseline = (v) => isRecord(v) && isRecord(v.files);

/**
 * @param {unknown} v
 * @returns {v is Plan}
 */
const isPlan = (v) => isRecord(v) && Array.isArray(v.units);

/** @param {Finding} x */
const score = (x) => (findingMatch.isDismissed(x) ? 0 : x.check?.verdict === "confirmed" ? 2 : 1);

/**
 * @param {Finding} a
 * @param {Finding} b
 */
const outranks = (a, b) =>
  score(a) > score(b) || (score(a) === score(b) && findingMatch.findingRank(a) > findingMatch.findingRank(b));

/**
 * The most complete unit review below `dir`: an audit can hold reports of partial merges.
 * @param {string} dir
 */
function unitReport(dir) {
  const found = walk(dir, "findings.json").flatMap((file) => {
    const data = readJson(file);
    return isUnitReport(data) ? [{ file, data }] : [];
  });
  found.sort(
    (a, b) =>
      b.data.summary.units.total - a.data.summary.units.total || b.data.findings.length - a.data.findings.length,
  );
  return found[0] ?? null;
}

/**
 * @param {string} dir
 * @param {string} unitFile
 * @returns {Record<string, string>}
 */
function readBaselineFiles(dir, unitFile) {
  const base = readJson(path.join(path.dirname(unitFile), "baseline.json"));
  if (isBaseline(base)) return base.files;
  const dirsWithPlans = SKIP_DIRS.filter((d) => d !== "plan");
  for (const file of walk(dir, "plan.json", dirsWithPlans)) {
    const plan = readJson(file);
    if (!isPlan(plan)) continue;
    /** @type {Record<string, string>} */
    const files = Object.assign({}, ...plan.units.map((u) => u.blobs));
    if (Object.keys(files).length) return files;
  }
  return {};
}

/**
 * Joins reports of one defect. A chain is compared with chains only: it starts at the line of one of its own findings.
 * @template {Finding} T
 */
class EntryIndex {
  constructor() {
    /** @type {T[]} */
    this.all = [];
    /** @type {T[]} */
    this.chains = [];
    /** @type {import("../lib/types").DefectIndex<T>} */
    this.defects = findingMatch.defectIndex();
  }

  /** @param {Finding} f */
  find(f) {
    return f.chain ? this.chains.find((c) => sameChain(c, f)) : this.defects.find(f);
  }

  /** @param {T} f */
  add(f) {
    this.all.push(f);
    if (f.chain) this.chains.push(f);
    else this.defects.add(f);
  }
}

/**
 * @param {IdentifiedFinding} f
 * @param {string} step
 * @param {boolean} chain
 * @returns {Entry}
 */
function toEntry(f, step, chain) {
  return {
    id: f.id,
    step,
    ...(chain ? { chain: true } : {}),
    severity: f.severity,
    confidence: f.confidence,
    catalogue_id: f.catalogue_id,
    category: f.category,
    impact_tier: f.impact_tier || vocab.tierForCatalogueId(f.catalogue_id),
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
    ...(f.profile_refs?.length ? { profile_refs: f.profile_refs } : {}),
    ...(f.profile_conflict ? { profile_conflict: f.profile_conflict } : {}),
    ...(f.sources?.length ? { sources: f.sources } : {}),
    ...(f.first_seen ? { first_seen: f.first_seen } : {}),
    ...(f.location_check ? { location_check: f.location_check } : {}),
    also: [],
  };
}

/** @param {RootCauseGroup} g */
const groupKey = (g) => `${[...new Set(g.ids)].sort().join("|")}::${g.root_cause || ""}`;

/**
 * Joins the findings of every pass, so that each defect has one entry.
 * @param {UnitReport} unit
 * @param {CrossPass[]} passes
 * @param {string[]} scope
 */
function joinPasses(unit, passes, scope) {
  /** @type {EntryIndex<Entry>} */
  const index = new EntryIndex();
  /** @type {Map<string, RootCauseGroup>} */
  const groups = new Map();
  let outOfScope = 0;

  /** @param {Entry} entry */
  const add = (entry) => {
    const twin = index.find(entry);
    if (!twin) {
      index.add(entry);
      return;
    }
    twin.also.push(`${entry.id} (${entry.step})`);
    const { also, first_seen: firstSeen } = twin;
    if (outranks(entry, twin))
      findingMatch.replaceFinding(twin, { ...entry, also, ...(firstSeen ? { first_seen: firstSeen } : {}) });
  };

  for (const f of unit.findings) add(toEntry(f, "unit review", Boolean(f.chain)));
  for (const { data } of passes) {
    outOfScope += Number(data.summary?.out_of_scope || 0);
    const label = STEP_LABELS[data.kind] ?? (data.kind || "pass");
    for (const f of data.findings) {
      if (scope.length && !repoFiles.inScope(String(f.file || "").replace(/^\.\//, ""), scope)) {
        outOfScope += 1;
        continue;
      }
      add(toEntry(f, label, data.kind === "chains" || Boolean(f.chain)));
    }
    for (const g of Array.isArray(data.groups) ? data.groups : []) {
      if (!Array.isArray(g?.ids) || g.ids.length < 2) continue;
      const key = groupKey(g);
      if (groups.has(key)) continue;
      groups.set(key, {
        ids: [...new Set(g.ids)],
        root_cause: g.root_cause || "",
        severity: g.severity || "medium",
        pass: data.kind || "cross-unit",
      });
    }
  }
  return { all: index.all, groups: [...groups.values()], outOfScope };
}

/**
 * The questions that no pass could answer. The key has the pass and the packet because each reviewer numbers its
 * own items: two passes can both have a `C-1`. Round 2 answers items of round 1, so it replaces them by ID.
 * @param {CrossPass[]} passes
 */
function openFacts(passes) {
  /** @type {Map<string, Resolution>} */
  const facts = new Map();
  const isRound2 = (/** @type {CrossPass} */ p) => p.data.kind === "round2";
  for (const p of [...passes.filter((x) => !isRound2(x)), ...passes.filter(isRound2)]) {
    for (const r of p.data.resolutions || []) {
      const pass = r.pass || p.data.kind || "cross-unit";
      const packet = r.packet || path.basename(path.dirname(p.file));
      if (pass === "round2") {
        for (const [key, earlier] of [...facts])
          if (earlier.pass === "round1" && earlier.id === r.id) facts.delete(key);
      }
      const key = `${pass}:${packet}:${r.id}`;
      if (r.verdict === "unresolved") facts.set(key, { ...r, pass, packet });
      else facts.delete(key);
    }
  }
  return [...facts.values()];
}

/**
 * Applies the severity and the tier of the second check, and checks the location.
 * @param {Entry} f
 * @param {ReturnType<typeof findingRules.locationChecker> | null} locate
 */
function applyCheck(f, locate) {
  const copy = { ...f };
  if (f.check?.severity && f.check.severity !== f.severity) {
    copy.reported_severity = f.severity;
    copy.severity = f.check.severity;
  }
  if (f.check?.impact_tier) copy.impact_tier = f.check.impact_tier;
  if (locate) copy.location_check = locate(copy);
  return copy;
}

/**
 * Everything that makes this audit less than complete.
 * @param {object} audit
 * @param {UnitReport} audit.unit
 * @param {CrossPass[]} audit.passes
 * @param {CrossUnitItems[]} audit.items
 * @param {Set<string>} audit.ran
 * @param {Set<string>} audit.nothingToDo
 * @param {Entry[]} audit.findings
 * @param {number} audit.multipliers
 */
function auditGaps({ unit, passes, items, ran, nothingToDo, findings, multipliers }) {
  /** @type {string[]} */
  const gaps = [];
  /**
   * @param {number | undefined} n
   * @param {string} text
   */
  const count = (n, text) => {
    if (n && n > 0) gaps.push(text);
  };
  const { units: total, rejected_findings: rejected, rejected_baseline_findings: notCarried } = unit.summary;
  count(total.missing, `${total.missing} unit(s) were not reviewed.`);
  count(rejected, `unit review: ${rejected} raw finding(s) failed output schema validation and were dropped.`);
  count(
    notCarried,
    `unit review: ${notCarried} baseline finding(s) failed output schema validation and were not carried over.`,
  );
  gaps.push(...repoFiles.checkoutGaps(unit.checkout));
  const unchecked = findings.filter((f) => !f.check).length;
  count(unchecked, `${unchecked} finding(s) have no second-check verdict.`);
  const badLocations = findings.filter((f) => f.location_check?.status === "bad").length;
  count(badLocations, `${badLocations} finding(s) cite a file or line not found in the repository.`);
  for (const { data } of passes) {
    const { missing, rejected_findings: dropped } = data.summary ?? {};
    count(missing, `${data.kind}: ${missing} prompt(s) missing a usable reply.`);
    count(dropped, `${data.kind}: ${dropped} raw finding(s) failed output schema validation and were dropped.`);
  }
  for (const it of items) {
    count(it.flows_dropped, `hotpath: ${it.flows_dropped} flow(s) dropped over the ${it.flows} flow limit.`);
    count(it.groups_dropped, `entry: ${it.groups_dropped} peer group(s) dropped over the ${it.groups} group limit.`);
    const unreadable = it.unreadable_inventories ?? [];
    count(
      unreadable.length,
      `entry: ${unreadable.length} inventory file(s) could not be parsed (${unreadable.map((x) => x.file).join(", ")}).`,
    );
  }

  /** @param {string} kind */
  const skipped = (kind) => !ran.has(kind) && !nothingToDo.has(kind);
  if (skipped("round1") && (unit.leads?.length || unit.open?.length))
    gaps.push("cross-unit pass (round1) did not run while leads or open conditions exist.");
  const canHaveVariants = findings.some(
    (f) =>
      f.check?.verdict === "confirmed" && vocab.SEVERITIES.indexOf(f.severity) >= vocab.SEVERITIES.indexOf("medium"),
  );
  if (skipped("variants") && canHaveVariants)
    gaps.push("variant search did not run while confirmed medium+ findings exist.");
  if (skipped("chains") && multipliers >= 2)
    gaps.push(`compounding chain pass did not run while ${multipliers} multiplier findings exist.`);
  return gaps;
}

/**
 * @param {string} dir
 * @param {string | null} repo
 */
function buildSingle(dir, repo) {
  const unit = unitReport(dir);
  if (!unit) throw new Error(`no merged unit review (report/findings.json) in ${dir}`);
  /** @type {CrossPass[]} */
  const passes = walk(dir, "cross-unit.json").flatMap((file) => {
    const data = readJson(file);
    return isCrossUnitReport(data) ? [{ file, data }] : [];
  });
  const items = walk(dir, "items.json").map(readJson).filter(isCrossUnitItems);
  const scope = Array.isArray(unit.data.scope) ? unit.data.scope : [];

  const { all, groups, outOfScope } = joinPasses(unit.data, passes, scope);
  const multipliers = all.filter(findingMatch.isMultiplier);
  const locate = repo ? findingRules.locationChecker(repo) : null;
  const findings = all
    .filter((f) => !findingMatch.isDismissed(f) && !findingMatch.isMultiplier(f))
    .map((f) => applyCheck(f, locate));
  findings.sort((a, b) => findingMatch.findingRank(b) - findingMatch.findingRank(a) || (a.file < b.file ? -1 : 1));

  const ran = new Set(passes.map((p) => p.data.kind));
  const nothingToDo = new Set(items.filter((i) => !i.packets.length).map((i) => i.kind));
  return {
    dir: path.resolve(dir),
    commit: unit.data.commit,
    model: unit.data.model,
    effort: unit.data.effort,
    skill_version: unit.data.skill_version,
    scope,
    profile: unit.data.profile || null,
    org_context: unit.data.org_context || null,
    symlinks: unit.data.symlinks || null,
    files: readBaselineFiles(dir, unit.file),
    steps: { ran: [...ran], nothing_to_do: [...nothingToDo] },
    findings,
    multipliers,
    groups,
    facts: openFacts(passes),
    dismissed: all.filter(findingMatch.isDismissed),
    out_of_scope: outOfScope,
    gaps: auditGaps({
      unit: unit.data,
      passes,
      items,
      ran,
      nothingToDo,
      findings,
      multipliers: multipliers.length,
    }),
    shallow: Boolean(unit.data.checkout?.shallow),
  };
}

/**
 * Keeps the first item of each key.
 * @template T
 * @param {T[]} list
 * @param {(item: T) => string} keyOf
 */
function uniqueBy(list, keyOf) {
  /** @type {Map<string, T>} */
  const byKey = new Map();
  for (const item of list) {
    const key = keyOf(item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()];
}

/**
 * What a reader needs to tell repeated runs apart. The findings of the runs are merged, so they are not repeated here.
 * @param {SingleRun} r
 * @param {number} i
 */
const runInfo = (r, i) => ({
  run: i + 1,
  dir: r.dir,
  commit: r.commit,
  model: r.model,
  skill_version: r.skill_version,
  symlinks: r.symlinks,
  steps: r.steps,
});

/**
 * @param {SingleRun} first
 * @param {SingleRun[]} repeated
 * @returns {MergedRun}
 */
function mergeRuns(first, repeated) {
  if (!repeated.length) return { ...first, runs: [runInfo(first, 0)], multi: false };
  const runs = [first, ...repeated];
  /** @type {EntryIndex<RepeatedEntry>} */
  const index = new EntryIndex();
  for (const [i, r] of runs.entries()) {
    const run = i + 1;
    for (const f of [...r.findings, ...r.multipliers, ...r.dismissed]) {
      const verdict = f.check ? f.check.verdict : "unchecked";
      const twin = index.find(f);
      if (!twin) {
        index.add({ ...f, runs: [run], verdicts: [verdict] });
        continue;
      }
      if (!twin.runs.includes(run)) twin.runs.push(run);
      twin.verdicts.push(verdict);
      twin.also = [...twin.also, `${f.id} (run ${run})`];
      const { runs: foundIn, verdicts, also } = twin;
      if (outranks(f, twin)) findingMatch.replaceFinding(twin, { ...f, runs: foundIn, verdicts, also });
    }
  }
  const merged = index.all;
  const findings = merged
    .filter((f) => !findingMatch.isDismissed(f) && !findingMatch.isMultiplier(f))
    .sort((a, b) => findingMatch.findingRank(b) - findingMatch.findingRank(a));

  const commits = new Set(runs.map((r) => r.commit).filter(Boolean));
  return {
    ...first,
    files: Object.assign({}, ...runs.map((r) => r.files)),
    multi: true,
    runs: runs.map(runInfo),
    found_by: {
      all_runs: findings.filter((f) => f.runs.length === runs.length).length,
      single_run: findings.filter((f) => f.runs.length === 1).length,
    },
    findings,
    multipliers: merged.filter(findingMatch.isMultiplier),
    groups: uniqueBy(
      runs.flatMap((r) => r.groups),
      groupKey,
    ),
    facts: uniqueBy(
      runs.flatMap((r) => r.facts),
      (f) => `${f.pass || ""}|${f.id}|${f.evidence}|${f.decides}`,
    ),
    dismissed: merged.filter(findingMatch.isDismissed),
    gaps: [
      ...(commits.size > 1 ? [`Repeated runs audited different commits: ${[...commits].join(", ")}.`] : []),
      ...runs.flatMap((r, i) => r.gaps.map((g) => `Run ${i + 1}: ${g}`)),
    ],
  };
}

/**
 * Where the findings are, for a report that is too long to read in one go.
 * @param {Entry[]} findings
 */
function areaTable(findings) {
  /** @type {Map<string, { high: number; all: number }>} */
  const areas = new Map();
  for (const f of findings) {
    const dir = path.posix.dirname(f.file);
    const area = areas.get(dir) ?? { high: 0, all: 0 };
    area.all += 1;
    if (vocab.SEVERITIES.indexOf(f.severity) >= vocab.SEVERITIES.indexOf("high")) area.high += 1;
    areas.set(dir, area);
  }
  const rows = [...areas].sort(([, a], [, b]) => b.high - a.high || b.all - a.all).slice(0, REPORTED_AREAS);
  return [
    "| Directory | Critical and high | All |",
    "|---|---|---|",
    ...rows.map(([dir, { high, all }]) => `| ${sanitize.codeSpan(dir)} | ${high} | ${all} |`),
    "",
  ];
}

/** @param {Omit<MergedRun, "files">} finalData */
function renderMarkdown(finalData) {
  const lines = ["# Final Performance & Efficiency Audit Report", ""];
  lines.push(`- **Commit:** \`${finalData.commit || "unknown"}\``);
  lines.push(`- **Scope:** ${repoFiles.scopeText(finalData.scope, (s) => `\`${s}\``)}`);
  const links = new Set(finalData.runs.map((r) => targetFiles.linkReport(r.symlinks)).filter(Boolean));
  if (links.size) lines.push(`- **Symbolic links:** ${[...links].join("; ")}`);
  lines.push(`- **Passes run:** ${finalData.steps.ran.join(", ") || "unit review only"}`);
  if (finalData.steps.nothing_to_do.length)
    lines.push(`- **Ran, nothing to do:** ${finalData.steps.nothing_to_do.join(", ")}`);
  const confirmedCount = finalData.findings.filter((f) => f.check?.verdict === "confirmed").length;
  const unclearCount = finalData.findings.filter((f) => f.check?.verdict === "unclear").length;
  lines.push(
    `- **Summary:** ${finalData.findings.length} findings (${confirmedCount} confirmed, ${unclearCount} unclear), ${finalData.multipliers.length} multipliers, ${finalData.facts.length} owner questions, ${finalData.dismissed.length} refuted/negligible`,
  );
  if (finalData.found_by)
    lines.push(
      `- **Repeated runs (${finalData.runs.length}):** Found by all runs: ${finalData.found_by.all_runs}, single run only: ${finalData.found_by.single_run}`,
    );
  if (finalData.gaps.length) {
    lines.push("", "### Audit gaps", "");
    for (const g of finalData.gaps) lines.push(`- ${g}`);
  }
  if (finalData.shallow) lines.push("", `> Note: ${repoFiles.SHALLOW_NOTE}`);

  lines.push("", `## 1. Findings (${finalData.findings.length})`, "");
  if (!finalData.findings.length) lines.push("No confirmed or open performance bottlenecks found.", "");
  if (finalData.findings.length > FULL_FINDINGS) lines.push(...areaTable(finalData.findings));
  for (const f of finalData.findings.slice(0, FULL_FINDINGS)) {
    const verdictTag = f.check ? f.check.verdict : "unchecked";
    const condTag = f.holds_if ? " [CONDITIONAL]" : "";
    const chainTag = f.chain ? " [CHAIN]" : "";
    const badLoc = f.location_check?.status === "bad" ? " [LOCATION UNVERIFIED]" : "";
    lines.push(
      `### ${sanitize.codeSpan(f.id)} [${f.severity.toUpperCase()} | ${f.impact_tier}] [${f.catalogue_id}] ${sanitize.escapeMd(f.title)}${chainTag}${condTag}${badLoc}`,
    );
    lines.push(
      `- **Where:** ${sanitize.codeSpan(`${f.file}:${f.line}`)}${f.function ? ` (${sanitize.codeSpan(f.function)})` : ""} (from ${f.step})`,
    );
    lines.push(
      `- **What:** Check ${sanitize.codeSpan(f.catalogue_id)} (${sanitize.codeSpan(f.category)}) | Confidence: ${sanitize.codeSpan(f.confidence)} | Second check: ${sanitize.codeSpan(verdictTag)}`,
    );
    if (f.path) lines.push(`- **Path:** ${sanitize.escapeMd(f.path)}`);
    lines.push(`- **Evidence:** ${sanitize.escapeMd(f.evidence)}`);
    lines.push(`- **Expected gain:** ${sanitize.escapeMd(f.expected_gain)}`);
    lines.push(`- **Risk:** ${sanitize.escapeMd(f.risk)}`);
    if (f.fix) lines.push(`- **Fix:** ${sanitize.escapeMd(f.fix)}`);
    if (f.holds_if) lines.push(`- **Holds if:** ${sanitize.escapeMd(f.holds_if)}`);
    if (f.tracked) lines.push(`- **Tracked:** ${sanitize.escapeMd(f.tracked)}`);
    if (f.profile_conflict) lines.push(`- **Profile conflict:** ${sanitize.escapeMd(f.profile_conflict)}`);
    if (f.sources?.length) lines.push(`- **Sources:** ${f.sources.map(sanitize.codeSpan).join(", ")}`);
    if (f.check?.reason)
      lines.push(
        `- **Second-check note:** ${sanitize.escapeMd(f.check.reason)}${f.check.evidence ? ` (${sanitize.codeSpan(f.check.evidence)})` : ""}`,
      );
    if (f.also.length) lines.push(`- **Also reported as:** ${f.also.join(", ")}`);
    lines.push("");
  }

  const rest = finalData.findings.slice(FULL_FINDINGS);
  if (rest.length) {
    lines.push(`### The other ${rest.length} findings`, "", "In the same order. `final.json` has their details.", "");
    for (const f of rest)
      lines.push(
        `- ${sanitize.codeSpan(f.id)} (${f.severity}, [${f.catalogue_id}]${f.holds_if ? ", conditional" : ""}) ${sanitize.codeSpan(`${f.file}:${f.line}`)} — ${sanitize.escapeMd(f.title)}`,
      );
    lines.push("");
  }

  if (finalData.groups.length) {
    lines.push(`## Root-cause groups (${finalData.groups.length})`, "");
    for (const g of finalData.groups) {
      lines.push(
        `- **${sanitize.escapeMd(g.root_cause || "Shared root cause")}** (${g.severity}): ${g.ids.map(sanitize.codeSpan).join(", ")}`,
      );
    }
    lines.push("");
  }

  lines.push(`## 2. Multipliers (${finalData.multipliers.length})`, "");
  if (!finalData.multipliers.length) lines.push("None.", "");
  for (const m of finalData.multipliers) {
    lines.push(
      `- ${sanitize.codeSpan(m.id)} ([${m.catalogue_id}]) ${sanitize.codeSpan(`${m.file}:${m.line}`)} — **${sanitize.escapeMd(m.title)}** | Needs: ${sanitize.escapeMd(m.check?.would_need || "hot loop/caller")} | Gives: ${sanitize.escapeMd(m.check?.would_give || m.expected_gain)}`,
    );
  }

  lines.push("", `## 3. Facts for the owners (${finalData.facts.length})`, "");
  if (!finalData.facts.length) lines.push("None.", "");
  for (const fact of finalData.facts) {
    const passTag = fact.pass ? ` [${fact.pass}]` : "";
    lines.push(
      `- ${sanitize.codeSpan(fact.id)}${passTag} (${sanitize.codeSpan(fact.evidence || "unknown")}): ${sanitize.escapeMd(fact.decides || fact.reason)}${fact.claim ? ` — _${sanitize.escapeMd(fact.claim)}_` : ""}`,
    );
  }

  lines.push("", `## 4. Refuted and negligible (${finalData.dismissed.length})`, "");
  if (!finalData.dismissed.length) lines.push("None.", "");
  for (const d of finalData.dismissed) {
    lines.push(
      `- ${sanitize.codeSpan(d.id)} (${d.check?.verdict}, [${d.catalogue_id}]) ${sanitize.codeSpan(`${d.file}:${d.line}`)} — ${sanitize.escapeMd(d.title)}: ${sanitize.escapeMd(d.check?.reason)}`,
    );
  }

  lines.push(
    "",
    "---",
    "_Note: Read-only audit findings are source-grounded candidates. Follow `MEASUREMENT-AND-METHOD.md` and `APPLY-OPTIMIZATIONS.md` in the skill directory to benchmark baselines and verify every optimisation before merging._",
  );
  return `${lines.join("\n").trim()}\n`;
}

/** @param {MergedRun} merged */
function buildCombinedBaseline(merged) {
  return {
    version: units.BASELINE_VERSION,
    skill_version: merged.skill_version,
    commit: merged.commit,
    scope: merged.scope,
    profile: merged.profile,
    org_context: merged.org_context,
    files: merged.files,
    findings: [...merged.findings, ...merged.multipliers, ...merged.dismissed].map((f) =>
      Object.fromEntries(
        units.BASELINE_FIELDS.filter((k) => f[k] !== undefined && f[k] !== null).map((k) => [k, f[k]]),
      ),
    ),
  };
}

/** @param {ReturnType<typeof parseArgs>} opts */
function build(opts) {
  const merged = mergeRuns(
    buildSingle(opts.out, opts.repo),
    opts.also.map((d) => buildSingle(d, opts.repo)),
  );
  merged.gaps.push(...opts.notes);
  const outDir = path.resolve(opts.out);
  const { files: _files, ...data } = merged;
  const baseline = buildCombinedBaseline(merged);
  fs.writeFileSync(path.join(outDir, "final.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "FINAL-REPORT.md"), renderMarkdown(data), "utf8");
  fs.writeFileSync(path.join(outDir, "baseline.json"), `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return { exit: merged.gaps.length ? EXIT_GAPS : 0, data };
}

/** @param {ReturnType<typeof parseArgs>} opts */
function run(opts) {
  const { data, exit } = build(opts);
  process.stdout.write(
    `final-report: ${data.findings.length} findings, ${data.multipliers.length} multipliers, ${data.facts.length} owner facts, ${data.gaps.length} gap(s) -> ${path.resolve(opts.out, "FINAL-REPORT.md")}\n`,
  );
  return exit;
}

const main = cliMain({ name: "final-report", usage: USAGE, parse: parseArgs, run });

module.exports = { EXIT_GAPS, build, main, parseArgs };

if (require.main === module) process.exit(main());
