#!/usr/bin/env node
"use strict";

/**
 * The rules of this repository that no general linter knows. Each one exists because the mistake was made here once.
 * Usage: node scripts/lint/rules.cjs [file or directory]... (default: skills scripts)
 */

const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const walk = require("acorn-walk");

/** @typedef {{ file: string; line: number; rule: string; message: string }} Problem */
/** @typedef {(at: { start: number }, rule: string, message: string) => void} Report */

const ROOT = path.resolve(__dirname, "../..");
const SHIPPED = "skills/";
const SAFE_GIT = "skills/performance-audit/lib/safe-git.cjs";

/** @param {import("acorn").Node} node */
const isRequireMain = (node, /** @type {string} */ text) =>
  node.type === "IfStatement" && text.slice(node.start, node.end).startsWith("if (require.main === module)");

/**
 * @param {import("acorn").AnyNode | null | undefined} node
 * @returns {string | null}
 */
const stringOf = (node) => (node?.type === "Literal" && typeof node.value === "string" ? node.value : null);

/**
 * @param {string} rel path relative to the repository root, with forward slashes
 * @param {string} text
 * @returns {Problem[]}
 */
function lintText(rel, text) {
  /** @type {Problem[]} */
  const problems = [];
  const shipped = rel.startsWith(SHIPPED);
  /** @type {Report} */
  const report = (at, rule, message) => {
    problems.push({ file: rel, line: text.slice(0, at.start).split("\n").length, rule, message });
  };
  const ast = acorn.parse(text, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true });

  ast.body.forEach((node, i) => {
    if (isRequireMain(node, text) && i !== ast.body.length - 1)
      report(
        node,
        "main-last",
        "`if (require.main === module)` runs before the rest of the module is set up, so a module that requires this one gets an empty object. Move it to the end of the file, after module.exports.",
      );
  });

  walk.fullAncestor(ast, (raw, _state, ancestors) => {
    const node = /** @type {import("acorn").AnyNode} */ (raw);
    if (node.type === "TemplateElement" || node.type === "Literal") {
      const value = node.type === "TemplateElement" ? node.value.cooked : stringOf(node);
      const parent = ancestors.at(-2);
      const isTest = parent?.type === "CallExpression" && /\.startsWith\($/.test(text.slice(parent.start, node.start));
      if (shipped && !isTest && value?.includes("```"))
        report(
          node,
          "no-fixed-fence",
          "A fixed ``` fence is closed by any file that contains one, and the rest of that file then reads as instructions. Build the fence with sanitize.fenceFor(text).",
        );
      return;
    }
    if (node.type !== "CallExpression") return;
    const [first] = node.arguments;
    const { callee } = node;

    if (callee.type === "Identifier" && callee.name === "require") {
      const spec = stringOf(first);
      if (ancestors.some((a) => /Function/.test(a.type)))
        report(
          node,
          "no-lazy-require",
          "A require inside a function hides an import cycle from every tool. Require it at the top; if that makes a cycle, move the shared part to lib/.",
        );
      if (shipped && spec !== null && !spec.startsWith("node:") && !spec.startsWith("."))
        report(
          node,
          "stdlib-only",
          `"${spec}" is not a node: built-in. People copy the skill folder and run it without an install step. Use a node: module, or write the few lines that are needed in lib/.`,
        );
    }

    if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") {
      const git = stringOf(first) === "git" && callee.type === "Identifier" && /^(exec|spawn)/.test(callee.name);
      if (shipped && git && rel !== SAFE_GIT) reportGit(node);
      return;
    }
    if (callee.property.name === "includes" && stringOf(first) === "..") {
      const { object } = callee;
      const onSegments =
        object.type === "CallExpression" &&
        object.callee.type === "MemberExpression" &&
        object.callee.property.type === "Identifier" &&
        object.callee.property.name === "split";
      if (!onSegments)
        report(
          node,
          "no-substring-traversal",
          'includes("..") also matches real files such as `[...slug].tsx`. Compare path segments: use hasParentTraversal from lib/finding-rules.cjs.',
        );
    }
    if (shipped && stringOf(first) === "git" && /^(exec|spawn)/.test(callee.property.name) && rel !== SAFE_GIT)
      reportGit(node);
  });

  /** @param {{ start: number }} node */
  function reportGit(node) {
    report(
      node,
      "safe-git-only",
      "Plain git runs hooks, filters and fsmonitor commands that the audited repository controls. Use gitTarget from lib/safe-git.cjs.",
    );
  }
  return problems;
}

/** @param {string} target */
function sources(target) {
  if (!fs.statSync(target).isDirectory()) return [target];
  return fs
    .readdirSync(target, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".cjs"))
    .map((f) => path.join(target, f));
}

/** @param {string[]} args */
function main(args) {
  const targets = args.length ? args.map((a) => path.resolve(a)) : ["skills", "scripts"].map((d) => path.join(ROOT, d));
  const problems = targets
    .flatMap(sources)
    .flatMap((file) => lintText(path.relative(ROOT, file).split(path.sep).join("/"), fs.readFileSync(file, "utf8")));
  for (const p of problems) process.stderr.write(`${p.file}:${p.line} [${p.rule}] ${p.message}\n`);
  return problems.length ? 1 : 0;
}

module.exports = { lintText };

if (require.main === module) process.exit(main(process.argv.slice(2)));
