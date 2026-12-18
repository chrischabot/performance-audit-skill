#!/usr/bin/env node
"use strict";

/**
 * Says how far an audit is, what it found so far, and what it knows about a file. An audit runs for hours, often beside
 * other work in the same checkout, and these are the questions that people ask in the meantime.
 */

const fs = require("node:fs");
const path = require("node:path");
const { isRecord } = require("./lib/agent-reply.cjs");
const { cliMain, readArgs } = require("./lib/cli.cjs");
const { effectiveSeverity } = require("./lib/finding-rules.cjs");
const vocab = require("./lib/vocabulary.cjs");

/** @typedef {import("./lib/types").IdentifiedFinding} IdentifiedFinding */
/** @typedef {{ name: string; total: number; done: number; failed: string[]; minutesLeft: number; last: string }} Batch */

const RUN_FILE = "run-agents.json";
const SKIP = new Set(["raw", "packets", "skill", "node_modules", ".git"]);
const SHOWN_FINDINGS = 40;
const AREAS = 12;

const USAGE =
  "Usage: node status.cjs --out <audit dir> [--file <part of a path>]...\n\n--file lists the units that hold a matching file, whether they are reviewed, and the findings in it.";

/** @param {string} file @returns {unknown} */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {number} [depth]
 * @returns {string[]}
 */
function findFiles(dir, name, depth = 0) {
  if (depth > 3 || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : findFiles(path.join(dir, e.name), name, depth + 1);
    return e.name === name ? [path.join(dir, e.name)] : [];
  });
}

/** @param {string} dir */
const replyNames = (dir) =>
  fs
    .readdirSync(dir)
    .filter((f) => /\.(txt|json)$/.test(f) && !f.startsWith("run-agents."))
    .map((f) => f.replace(/\.(txt|json)$/, ""));

/**
 * @param {string} out
 * @param {string} file the settings that run-agents.cjs wrote beside its replies
 * @returns {Batch}
 */
function readBatch(out, file) {
  const dir = path.dirname(file);
  const run = readJson(file);
  const settings = isRecord(run) ? run : {};
  const packets = typeof settings.packets === "string" && fs.existsSync(settings.packets) ? settings.packets : null;
  const only = Array.isArray(settings.only) ? settings.only : [];
  const names = (packets ? fs.readdirSync(packets) : [])
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3))
    .filter((n) => !only.length || only.includes(n));
  // Replies from a run that did not record its packets: only what is there can be counted.
  if (!packets) names.push(...replyNames(dir));
  const has = (/** @type {string} */ n) => [".txt", ".json"].some((ext) => fs.existsSync(path.join(dir, `${n}${ext}`)));
  const logFile = path.join(dir, "run-agents.log");
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n") : [];
  const seconds = log
    .flatMap((l) => Number(/: reply saved \((\d+) s/.exec(l)?.[1] ?? Number.NaN))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const left = names.filter((n) => !has(n));
  const parallel = Math.min(Number(settings.parallel) || 1, Math.max(left.length, 1));
  return {
    name: path.relative(out, dir) || ".",
    total: names.length,
    done: names.length - left.length,
    failed: left.filter((n) => log.some((l) => l.includes(`${n}: no reply`) || l.includes(`${n}: STOPPED`))),
    minutesLeft: Math.ceil((left.length * (seconds[Math.floor(seconds.length / 2)] ?? 0)) / parallel / 60),
    last: log.at(-1) ?? "",
  };
}

/**
 * The findings of the newest stage: the final report, or the unit review with the passes merged so far.
 * @param {string} out
 */
function readFindings(out) {
  const final = readJson(path.join(out, "final.json"));
  const sources = isRecord(final)
    ? [final]
    : [...findFiles(out, "findings.json"), ...findFiles(out, "cross-unit.json")].map(readJson);
  const findings = sources.flatMap((s) => (isRecord(s) && Array.isArray(s.findings) ? s.findings : []));
  return { final: isRecord(final), findings: /** @type {IdentifiedFinding[]} */ (findings) };
}

/**
 * @template T
 * @param {readonly T[]} list
 * @param {(item: T) => string} keyOf
 */
function countBy(list, keyOf) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const item of list) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** @param {[string, number][]} counts */
const countText = (counts) => counts.map(([key, n]) => `${n} ${key}`).join(", ");

/** @param {IdentifiedFinding} f */
const verdictOf = (f) => f.check?.verdict ?? "unchecked";

/** @param {string} out */
function overview(out) {
  const lines = [];
  for (const b of findFiles(out, RUN_FILE).map((f) => readBatch(out, f))) {
    const left = b.total - b.done;
    const state = left ? `about ${b.minutesLeft} min left while it runs, last: ${b.last}` : "complete";
    lines.push(`${b.name}: ${b.done} of ${b.total}, ${state}`);
    if (b.failed.length) lines.push(`  without a reply so far: ${b.failed.join(", ")}`);
  }
  if (!lines.length) lines.push("No agents have run yet.");
  const { final, findings } = readFindings(out);
  if (!findings.length) return lines;
  const active = findings.filter((f) => !["refuted", "negligible"].includes(verdictOf(f)));
  const order = /** @type {readonly string[]} */ (vocab.SEVERITIES);
  const severities = countBy(active, effectiveSeverity).sort((a, b) => order.indexOf(b[0]) - order.indexOf(a[0]));
  lines.push(
    "",
    `Findings ${final ? "in the final report" : "so far"}: ${active.length} (${countText(severities)}); second check: ${countText(countBy(findings, verdictOf))}`,
    "Most in:",
    ...countBy(active, (f) => path.posix.dirname(f.file))
      .slice(0, AREAS)
      .map(([dir, n]) => `  ${n}  ${dir}`),
  );
  return lines;
}

/** @param {string} out @param {string} wanted */
function aboutFile(out, wanted) {
  const plan = readJson(path.join(out, "plan/plan.json"));
  const units = isRecord(plan) && Array.isArray(plan.units) ? plan.units : [];
  const lines = [`${wanted}:`];
  for (const u of /** @type {import("./lib/types").PlanUnit[]} */ (units)) {
    const files = u.files.filter((f) => f.includes(wanted));
    if (!files.length) continue;
    const done =
      !u.packet || [".txt", ".json"].some((ext) => fs.existsSync(path.join(out, "results", `${u.id}${ext}`)));
    lines.push(
      `  ${u.id} (${done ? "reviewed" : "NOT reviewed yet; its packet holds the file as it was when the audit was planned"}): ${files.join(", ")}`,
    );
  }
  if (lines.length === 1) lines.push("  not in the scope of this audit");
  const found = readFindings(out).findings.filter((f) => f.file.includes(wanted));
  for (const f of found.slice(0, SHOWN_FINDINGS))
    lines.push(`  ${f.id} [${effectiveSeverity(f)}, ${verdictOf(f)}] ${f.file}:${f.line} ${f.title}`);
  if (found.length > SHOWN_FINDINGS) lines.push(`  and ${found.length - SHOWN_FINDINGS} more findings`);
  if (!found.length) lines.push("  no findings so far");
  return lines;
}

const main = cliMain({
  name: "status",
  usage: USAGE,
  parse(argv) {
    const args = readArgs(argv, { values: ["--out"], lists: ["--file"] });
    return { out: path.resolve(args.required("--out")), files: args.list("--file") };
  },
  run(opts) {
    if (!fs.existsSync(opts.out)) throw new Error(`${opts.out} does not exist`);
    const lines = opts.files.length ? opts.files.flatMap((f) => aboutFile(opts.out, f)) : overview(opts.out);
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  },
});

module.exports = { main };

if (require.main === module) process.exit(main());
