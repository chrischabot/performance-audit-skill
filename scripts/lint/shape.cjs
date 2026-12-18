#!/usr/bin/env node
"use strict";

/** Keeps modules small, types honest and documentation where readers look for it. There is no baseline: the count is 0. */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const MAX_LINES = 800;
/** @type {readonly [pattern: RegExp, message: string][]} */
const FORBIDDEN = [
  [
    /@ts-(ignore|expect-error|nocheck)\b|biome-ignore\b/,
    "silences a check. Fix the code, or change the rule in tsconfig.json or biome.json where everyone sees it.",
  ],
  [
    /@(type|param|returns)\s*\{[^}]*\bany\b/,
    "gives up type checking. Use unknown and narrow it with isRecord from lib/agent-reply.cjs, or name the shape in lib/types.d.ts.",
  ],
  [/\b(TODO|FIXME|HACK|XXX)\b/, "marks unfinished work. Finish it, or open an issue and delete the marker."],
];
const MARKDOWN_HOMES =
  /^(README|AGENTS|CLAUDE|CONTRIBUTING|SECURITY|CHANGELOG)\.md$|^docs\/|^skills\/performance-audit\/|^(containers|evals)\/README\.md$|^evals\/cases\/|^tests\/goldens\/|^\.good-engineering\/REPORT\.md$/;

/**
 * @param {string} rel
 * @param {string} text
 * @returns {string[]}
 */
function checkShape(rel, text) {
  if (rel.endsWith(".md"))
    return MARKDOWN_HOMES.test(rel)
      ? []
      : [`${rel}: a stray document. Put it in docs/, or in the README of its directory.`];
  if (!/\.(cjs|ts|py|sh)$/.test(rel)) return [];
  const lines = text.split("\n");
  const problems = lines.flatMap((line, i) =>
    FORBIDDEN.filter(([pattern]) => pattern.test(line)).map(
      ([pattern, why]) => `${rel}:${i + 1}: "${pattern.exec(line)?.[0]}" ${why}`,
    ),
  );
  if (lines.length > MAX_LINES && !rel.startsWith("tests/"))
    problems.push(`${rel}: ${lines.length} lines, more than ${MAX_LINES}. Move one responsibility to its own module.`);
  return problems;
}

function main() {
  const problems = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT })
    .toString("utf8")
    .split("\0")
    .filter((f) => f && f !== "scripts/lint/shape.cjs" && !/^(evals\/cases|tests\/lint)\//.test(f))
    .filter((f) => fs.statSync(path.join(ROOT, f), { throwIfNoEntry: false })?.isFile())
    .flatMap((f) => checkShape(f, fs.readFileSync(path.join(ROOT, f), "utf8")));
  for (const p of problems) process.stderr.write(`${p}\n`);
  return problems.length ? 1 : 0;
}

module.exports = { checkShape };

if (require.main === module) process.exit(main());
