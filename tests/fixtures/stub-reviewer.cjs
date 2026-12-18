#!/usr/bin/env node
"use strict";

/**
 * Stands in for the model in the end-to-end journey: it answers each kind of packet about evals/cases/shop-api with a
 * fixed, valid reply. It tests the pipeline around the reviewers. It says nothing about how well a model reviews; the
 * evals measure that.
 */

const fs = require("node:fs");

const prompt = fs.readFileSync(process.argv[2], "utf8");
const packet = fs.readFileSync(/task is the file `([^`]+)`/.exec(prompt)[1], "utf8");
const data = packet.slice(packet.lastIndexOf("\n=== ", packet.lastIndexOf("=== END OF ") - 2));
const jsonBlocks = [...data.matchAll(/^(`{3,})json\n([\s\S]*?)\n\1$/gm)].map((m) => JSON.parse(m[2]));

const finding = (file, line, catalogue_id, severity, title, more = {}) => ({
  title,
  severity,
  confidence: "high",
  catalogue_id,
  category: "planted",
  file,
  line,
  function: "",
  path: `src/server.js -> ${file}:${line}`,
  evidence: `${file}:${line} runs for every request`,
  expected_gain: "measure with the repository benchmark",
  risk: "result order",
  fix: "see the check",
  ...more,
});
const FINDINGS = [
  finding("src/orders.js", 11, "10.1", "high", "One query for each order"),
  finding("src/catalog.js", 9, "2.2", "high", "Every row scans the whole result"),
  finding("src/pricing.js", 5, "9.3", "medium", "Price cache has no bound", { confidence: "medium" }),
  finding("src/shipping.js", 11, "2.1", "medium", "Nested loop over countries"),
];

function reply() {
  if (packet.includes("\n=== FINDINGS TO CHECK ===\n"))
    return {
      verdicts: jsonBlocks[0].map((f) => {
        const refuted = f.file === "src/shipping.js";
        return {
          id: f.id,
          verdict: refuted ? "refuted" : "confirmed",
          severity: f.severity,
          reason: refuted ? "nine fixed entries" : "the path is hot and has no mitigation",
          evidence: `${f.file}:${f.line}`,
        };
      }),
    };
  if (packet.includes("\n=== CROSS-UNIT DATA ===\n") && packet.includes("## Items of this packet"))
    return {
      resolutions: jsonBlocks[0].map((item) => ({
        id: item.id,
        verdict: item.kind === "open" ? "unresolved" : "no-defect",
        reason: "read the caller",
        evidence: "src/server.js:16",
        decides: item.kind === "open" ? "how many product IDs are asked for in a day" : "",
      })),
      groups: [],
      findings: [],
    };
  if (packet.includes("\n=== CROSS-UNIT DATA ===\n"))
    return { resolutions: [], groups: [], findings: [], notes: "no variant" };
  const flow = [{ name: "order list", steps: ["src/server.js:16", "src/orders.js:11"] }];
  const entry = {
    kind: "route",
    name: "GET /orders",
    file: "src/server.js",
    line: 16,
    safeguards: [],
    cost_flags: ["n+1"],
  };
  if (packet.includes("## Units\n")) return { flows: flow };
  if (packet.includes("## Units to inventory")) return { entries: [entry] };
  if (/\n=== (HOTPATH|ENTRY) DATA ===\n/.test(packet)) return { findings: [], notes: "nothing new" };
  if (packet.includes("\n=== CHANGE DATA ===\n"))
    return {
      findings: [
        finding("src/orders.js", 12, "10.1", "high", "A second query for each order", { change: "amplified" }),
      ],
      known: [],
      not_reviewed: [],
      profile_updates: [],
    };
  const files = /^- Files \(\d+\): (.*)$/m.exec(data)[1];
  const mine = FINDINGS.filter((f) => files.includes(`\`${f.file}\``));
  const pricing = files.includes("`src/pricing.js`");
  return {
    findings: mine,
    leads: files.includes("`src/server.js`") ? [{ file: "src/orders.js", line: 5, question: "How many orders?" }] : [],
    open: pricing
      ? [{ file: "src/pricing.js", line: 5, claim: "The cache grows without a limit", decides: "distinct IDs per day" }]
      : [],
    notes: "",
  };
}

process.stdout.write(`${JSON.stringify(reply())}\n`);
