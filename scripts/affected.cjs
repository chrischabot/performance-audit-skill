#!/usr/bin/env node
"use strict";

/**
 * The fast inner loop: format, lint and type checks, then only the tests that can reach a changed module.
 *
 * Usage: node scripts/affected.cjs [--base <ref>]   (default: HEAD, so it covers uncommitted changes)
 */

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { cliMain, readArgs } = require("../skills/performance-audit/lib/cli.cjs");

const ROOT = path.resolve(__dirname, "..");
/** Tests that start scripts as programs or read documents, so no import leads from them to what they cover. */
const BY_PATH = /** @type {const} */ ([
  [
    /^skills\/.*\.(md|json)$|^prompt/,
    ["tests/integration/perf-classes.test.cjs", "tests/integration/journey.test.cjs"],
  ],
  [/\.(md|ya?ml|json)$|^(skills|scripts|evals|benchmarks)\/.*\.cjs$/, ["tests/contract/docs-and-scripts.test.cjs"]],
  [/^skills\/.*\.cjs$|^tests\/(goldens|fixtures)\//, ["tests/integration/journey.test.cjs"]],
  [/^skills\/performance-audit\/(validate-|lib\/validator)/, ["tests/integration/validators.test.cjs"]],
  [/^skills\/performance-audit\/apply\//, ["tests/integration/apply.test.cjs"]],
]);

/** @param {string} base */
function affectedTests(base) {
  /** @param {string[]} args */
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const changed = [
    ...git("diff", "--name-only", "-z", base),
    ...git("ls-files", "--others", "--exclude-standard", "-z"),
  ];
  const graph = JSON.parse(
    execFileSync(
      "npx",
      [
        "depcruise",
        "--config",
        ".dependency-cruiser.cjs",
        "--output-type",
        "json",
        "skills",
        "scripts",
        "tests",
        "evals/run.cjs",
        "benchmarks",
      ],
      { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 },
    ).toString("utf8"),
  );
  /** @type {Map<string, string[]>} */
  const importers = new Map();
  for (const m of graph.modules)
    for (const d of m.dependencies) importers.set(d.resolved, [...(importers.get(d.resolved) ?? []), m.source]);
  const reached = new Set(changed);
  for (const file of reached) for (const importer of importers.get(file) ?? []) reached.add(importer);
  for (const file of changed)
    for (const [pattern, tests] of BY_PATH) if (pattern.test(file)) tests.forEach((t) => void reached.add(t));
  return [...reached].filter((f) => f.endsWith(".test.cjs") && fs.existsSync(path.join(ROOT, f))).sort();
}

const main = cliMain({
  name: "affected",
  usage: "Usage: node scripts/affected.cjs [--base HEAD]",
  parse: (argv) => readArgs(argv, { values: ["--base"] }).value("--base") ?? "HEAD",
  run(base) {
    /** @param {string} command @param {string[]} args */
    const ok = (command, ...args) => spawnSync(command, args, { cwd: ROOT, stdio: "inherit" }).status === 0;
    if (!ok("npx", "biome", "check", ".") || !ok("npx", "tsc", "-p", ".") || !ok("node", "scripts/lint/rules.cjs"))
      return 1;
    const tests = affectedTests(base);
    process.stdout.write(
      tests.length ? `affected tests:\n  ${tests.join("\n  ")}\n` : "no test reaches the changed files\n",
    );
    return tests.length && !ok("node", "--test", "--test-reporter=dot", ...tests) ? 1 : 0;
  },
});

module.exports = { main };

if (require.main === module) process.exit(main());
