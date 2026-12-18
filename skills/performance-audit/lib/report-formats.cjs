"use strict";

/** SARIF 2.1.0 and GitLab Code Quality output. */

const crypto = require("node:crypto");
const findingRules = require("./finding-rules.cjs");

/** @param {import("./types").Finding[]} findings */
function toSarif(findings) {
  const reportable = findings.filter(findingRules.isReportable);
  const rules = new Map();
  for (const f of reportable) {
    const ruleId = `perf-${f.catalogue_id}-${f.category}`;
    if (!rules.has(ruleId)) {
      rules.set(ruleId, {
        id: ruleId,
        name: f.category,
        shortDescription: { text: `[${f.catalogue_id}] ${f.category}` },
        properties: { tags: ["performance", `check-${f.catalogue_id}`, f.impact_tier] },
      });
    }
  }
  /** @param {import("./types").Severity} s */
  const levelOf = (s) => (s === "critical" || s === "high" ? "error" : s === "medium" ? "warning" : "note");
  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [
      {
        tool: {
          driver: {
            name: "performance-audit",
            informationUri: "https://github.com/chrischabot/performance-audit-skill",
            rules: [...rules.values()],
          },
        },
        results: reportable.map((f) => ({
          ruleId: `perf-${f.catalogue_id}-${f.category}`,
          level: levelOf(findingRules.effectiveSeverity(f)),
          message: {
            text: `${f.title}\nWhere: ${f.file}:${f.line}${f.function ? ` (${f.function})` : ""}\nWhat: [${f.catalogue_id}] ${f.category} (${f.impact_tier})\nEvidence: ${f.evidence}\nExpected gain: ${f.expected_gain}\nRisk: ${f.risk}${f.fix ? `\nFix: ${f.fix}` : ""}`,
          },
          locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }],
        })),
      },
    ],
  };
}

/** @param {import("./types").Finding[]} findings */
function toCodeQuality(findings) {
  /** @type {Record<import("./types").Severity, string>} */
  const sevMap = { critical: "blocker", high: "critical", medium: "major", low: "minor" };
  return findings.filter(findingRules.isReportable).map((f) => {
    const sev = findingRules.effectiveSeverity(f);
    return {
      description: `[${f.catalogue_id}] ${f.title} — ${f.expected_gain}`,
      check_name: `performance-audit/${f.catalogue_id}/${f.category}`,
      fingerprint: crypto
        .createHash("sha256")
        .update(`${f.file}:${f.line}:${f.catalogue_id}:${f.title}`)
        .digest("hex")
        .slice(0, 32),
      severity: sevMap[sev],
      location: { path: f.file, lines: { begin: f.line } },
    };
  });
}

module.exports = {
  toCodeQuality,
  toSarif,
};
