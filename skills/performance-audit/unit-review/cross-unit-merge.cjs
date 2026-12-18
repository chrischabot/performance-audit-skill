"use strict";

/** Reads the replies of one cross-unit pass, drops what is already known, and writes cross-unit.json and cross-unit.md. */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const agentReply = require("../lib/agent-reply.cjs");
const { messageOf } = require("../lib/errors.cjs");
const findingMatch = require("../lib/finding-match.cjs");
const findingRules = require("../lib/finding-rules.cjs");
const repoFiles = require("../lib/repo-files.cjs");
const sanitize = require("../lib/sanitize.cjs");
const vocab = require("../lib/vocabulary.cjs");
const secondCheck = require("./second-check.cjs");

/** @typedef {import("../lib/types").Finding} Finding */
/** @typedef {import("../lib/types").IdentifiedFinding} IdentifiedFinding */
/** @typedef {import("../lib/types").UnitReport} UnitReport */
/** @typedef {import("../lib/types").CrossUnitReport} CrossUnitReport */
/** @typedef {import("../lib/types").CrossUnitItems} CrossUnitItems */
/** @typedef {import("../lib/types").Resolution} Resolution */
/** @typedef {import("../lib/types").RootCauseGroup} RootCauseGroup */

/**
 * @typedef {object} MergeOptions
 * @property {string} report
 * @property {string} out
 * @property {string | null} packets
 * @property {string | null} replies
 * @property {string | null} repo
 * @property {string[]} known
 * @property {string | null} checkPackets
 * @property {string | null} verdicts
 * @property {import("../lib/types").Severity} checkSeverity
 */

const EXIT_MISSING = 3;

const VERDICTS = ["defect", "no-defect", "unresolved"];

/**
 * @param {string} file
 * @returns {unknown}
 */
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** @param {string} file */
const readUnitReport = (file) => /** @type {UnitReport} */ (readJson(file));

/** @param {string} file */
const readCrossUnitReport = (file) => /** @type {CrossUnitReport} */ (readJson(file));

/**
 * The findings of the unit review and of every earlier pass.
 * @param {UnitReport} report
 * @param {string[]} passFiles
 */
function knownFindings(report, passFiles) {
  const all = [...(report.findings || [])];
  for (const file of passFiles) {
    const { findings } = readCrossUnitReport(file);
    if (Array.isArray(findings)) all.push(...findings);
  }
  return all;
}

/** @param {Finding} f */
const sourceKey = (f) => (f.sources?.length ? [...new Set(f.sources)].sort().join("|") : null);

/**
 * Two chains are the same when they join the same findings, wherever each is reported.
 * @param {Finding} a
 * @param {Finding} b
 */
function sameChain(a, b) {
  const sa = sourceKey(a);
  const sb = sourceKey(b);
  if (sa && sb) return sa === sb;
  return findingMatch.sameDefect(a, b);
}

/**
 * @param {unknown} raw
 * @param {string} pass
 * @param {string} packet
 * @returns {Resolution[]}
 */
function readResolutions(raw, pass, packet) {
  /** @type {Resolution[]} */
  const out = [];
  for (const r of Array.isArray(raw) ? raw.filter(agentReply.isRecord) : []) {
    if (typeof r.id !== "string" || typeof r.verdict !== "string" || !VERDICTS.includes(r.verdict)) continue;
    out.push({
      id: sanitize.cleanText(r.id, 60),
      pass,
      packet,
      claim: sanitize.cleanText(r.claim || "", 400),
      verdict: r.verdict,
      reason: sanitize.cleanText(r.reason || "", 600),
      evidence: sanitize.cleanText(r.evidence || "", 240),
      decides: sanitize.cleanText(r.decides || "", 400),
      finding: sanitize.cleanText(r.finding || "", 200),
    });
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {RootCauseGroup[]}
 */
function readGroups(raw) {
  /** @type {RootCauseGroup[]} */
  const out = [];
  for (const g of Array.isArray(raw) ? raw.filter(agentReply.isRecord) : []) {
    if (!Array.isArray(g.ids) || g.ids.length < 2) continue;
    out.push({
      ids: g.ids.map(String),
      root_cause: sanitize.cleanText(g.root_cause || "", 400),
      severity: vocab.isSeverity(g.severity) ? g.severity : "medium",
    });
  }
  return out;
}

/**
 * @param {string} dir
 * @param {string} packet
 * @returns {{ error: string } | { error?: undefined; reply: import("../lib/types").Json }}
 */
function readReply(dir, packet) {
  const base = packet.replace(/\.md$/, "");
  const file = [".json", ".txt", ".md"].map((ext) => path.join(dir, `${base}${ext}`)).find((f) => fs.existsSync(f));
  if (!file) return { error: "no output" };
  try {
    return { reply: agentReply.extractObject(fs.readFileSync(file, "utf8"), "findings", "cross-unit") };
  } catch (e) {
    return { error: messageOf(e) };
  }
}

/**
 * Returns null when the finding breaks the output contract.
 * @param {unknown} raw
 */
function readFinding(raw) {
  try {
    return findingRules.normaliseFinding(raw);
  } catch (e) {
    if (e instanceof agentReply.OutputError) return null;
    throw e;
  }
}

/**
 * @param {string} dir
 * @param {CrossUnitItems} items
 * @param {string[]} scope
 * @param {IdentifiedFinding[]} known
 */
function collectReplies(dir, items, scope, known) {
  const kind = items.kind || "round1";
  const isChains = kind === "chains";
  /** @type {Resolution[]} */
  const resolutions = [];
  /** @type {RootCauseGroup[]} */
  const groups = [];
  /** @type {Finding[]} */
  const findings = [];
  /** @type {import("../lib/types").DefectIndex<Finding>} */
  const index = findingMatch.defectIndex();
  for (const f of known) index.add(f);
  /** @type {CrossUnitReport["missing"]} */
  const missing = [];
  let outOfScope = 0;
  let rejected = 0;

  for (const packet of items.packets || []) {
    const read = readReply(dir, packet);
    if (read.error !== undefined) {
      missing.push({ packet, error: read.error });
      continue;
    }
    resolutions.push(...readResolutions(read.reply.resolutions, kind, packet));
    groups.push(...readGroups(read.reply.groups));
    for (const raw of Array.isArray(read.reply.findings) ? read.reply.findings : []) {
      const clean = readFinding(raw);
      if (!clean) {
        rejected += 1;
        continue;
      }
      if (scope.length && !repoFiles.inScope(clean.file, scope)) {
        outOfScope += 1;
        continue;
      }
      if (isChains) {
        // A chain starts at the line of a known finding, so it is compared with other chains only.
        clean.chain = true;
        if (findings.some((x) => sameChain(x, clean))) continue;
      } else {
        if (index.find(clean)) continue;
        index.add(clean);
      }
      findings.push(clean);
    }
  }
  return { kind, resolutions, groups, findings, missing, outOfScope, rejected };
}

/**
 * @param {Finding[]} findings
 * @param {Set<string>} usedIds
 */
function assignIds(findings, usedIds) {
  return findings.map((f) => {
    const h = crypto.createHash("sha256").update(`${f.file}\0${f.catalogue_id}\0${f.title}`).digest("hex").slice(0, 10);
    let id = `X-${h}`;
    for (let n = 2; usedIds.has(id); n += 1) id = `X-${h}-${n}`;
    usedIds.add(id);
    return Object.assign(f, { id });
  });
}

/** @param {CrossUnitReport} data */
function renderMarkdown({ kind, summary, findings, resolutions, groups }) {
  const rejected = summary.rejected_findings ? ` | Rejected: ${summary.rejected_findings}` : "";
  const md = [
    `# Cross-unit pass (${kind})`,
    "",
    `- Findings: ${findings.length} | Resolutions: ${resolutions.length} (unresolved: ${summary.unresolved}) | Groups: ${groups.length}${rejected}`,
    "",
  ];
  if (findings.length) {
    md.push("## New findings", "");
    for (const f of findings)
      md.push(
        `- \`${f.id}\` (${f.severity}, [${f.catalogue_id}]) \`${f.file}:${f.line}\` — **${sanitize.escapeMd(f.title)}**: ${sanitize.escapeMd(f.expected_gain)}`,
      );
    md.push("");
  }
  const unresolved = resolutions.filter((r) => r.verdict === "unresolved");
  if (unresolved.length) {
    md.push("## Unresolved items", "");
    for (const r of unresolved)
      md.push(`- \`${r.id}\`: ${sanitize.escapeMd(r.decides || r.reason)} (\`${r.evidence}\`)`);
    md.push("");
  }
  return `${md.join("\n").trim()}\n`;
}

/** @param {MergeOptions} opts */
function mergeReplies(opts) {
  if (!opts.packets || !opts.replies) throw new Error("--packets and --replies are both required to merge a pass");
  const report = readUnitReport(opts.report);
  const items = /** @type {CrossUnitItems} */ (readJson(path.join(opts.packets, "items.json")));
  const known = knownFindings(report, opts.known);
  const scope = Array.isArray(report.scope) ? report.scope : [];
  const { kind, resolutions, groups, missing, ...read } = collectReplies(opts.replies, items, scope, known);

  const findings = assignIds(read.findings, new Set(known.map((k) => k.id).filter(Boolean)));
  if (opts.repo) {
    const locate = findingRules.locationChecker(opts.repo);
    for (const f of findings) f.location_check = locate(f);
  }
  const sortFindings = () => findings.sort((a, b) => findingMatch.findingRank(b) - findingMatch.findingRank(a));
  sortFindings();

  let verdictCounts = null;
  if (opts.checkPackets && findings.length) {
    secondCheck.writeCheckPackets(opts.checkPackets, findings, {
      plan: { scope, profile: report.profile, symlinks: report.symlinks },
      severity: opts.checkSeverity,
      repo: opts.repo,
    });
  } else if (opts.verdicts && findings.length) {
    verdictCounts = secondCheck.applyVerdicts(opts.verdicts, findings, opts.checkSeverity);
    sortFindings();
  }

  /** @type {CrossUnitReport} */
  const data = {
    kind,
    summary: {
      packets: (items.packets || []).length,
      missing: missing.length,
      findings: findings.length,
      rejected_findings: read.rejected,
      resolutions: resolutions.length,
      unresolved: resolutions.filter((r) => r.verdict === "unresolved").length,
      groups: groups.length,
      out_of_scope: read.outOfScope,
      ...(verdictCounts ? { second_check: verdictCounts } : {}),
    },
    findings,
    resolutions,
    groups,
    missing,
  };
  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "cross-unit.json"), `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "cross-unit.md"), renderMarkdown(data), "utf8");
  return { exit: missing.length ? EXIT_MISSING : 0, data };
}

module.exports = { knownFindings, mergeReplies, readCrossUnitReport, readJson, readUnitReport, sameChain };
