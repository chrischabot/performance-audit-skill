#!/usr/bin/env node
"use strict";

/**
 * Finds names in `module.exports` that no other file uses. Knip cannot see `const lib = require("./lib.cjs"); lib.name`,
 * which is how this repository uses its modules, so this check follows both forms of require.
 */

const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");
const walk = require("acorn-walk");

const ROOT = path.resolve(__dirname, "../..");

/** @param {string} dir */
const modulesIn = (dir) =>
  fs
    .readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".cjs") && !f.includes("fixtures") && !f.startsWith("cases"))
    .map((f) => path.join(ROOT, dir, f));

/** @param {import("acorn").Pattern | import("acorn").Expression | import("acorn").PrivateIdentifier} key */
const keyName = (key) => (key.type === "Identifier" ? key.name : null);

/**
 * @param {string} file
 * @param {Map<string, Set<string>>} used exported names in use, by module path
 */
function scan(file, used) {
  /** @type {string[]} */
  const exported = [];
  const ast = acorn.parse(fs.readFileSync(file, "utf8"), { ecmaVersion: "latest", allowHashBang: true });
  /** @type {Map<string, string>} */
  const namespaces = new Map();
  /** @param {string} target @param {string | null} name */
  const use = (target, name) => {
    if (name) used.set(target, (used.get(target) ?? new Set()).add(name));
  };
  walk.simple(ast, {
    VariableDeclarator(node) {
      const call = node.init;
      if (call?.type !== "CallExpression" || call.callee.type !== "Identifier" || call.callee.name !== "require")
        return;
      const [arg] = call.arguments;
      if (arg?.type !== "Literal" || typeof arg.value !== "string" || !arg.value.startsWith(".")) return;
      const target = path.resolve(path.dirname(file), arg.value);
      if (node.id.type === "Identifier") namespaces.set(node.id.name, target);
      else if (node.id.type === "ObjectPattern")
        for (const p of node.id.properties) if (p.type === "Property") use(target, keyName(p.key));
    },
    AssignmentExpression(node) {
      if (node.left.type !== "MemberExpression" || node.right.type !== "ObjectExpression") return;
      if (node.left.object.type !== "Identifier" || node.left.object.name !== "module") return;
      for (const p of node.right.properties) if (p.type === "Property") exported.push(keyName(p.key) ?? "");
    },
  });
  walk.simple(ast, {
    MemberExpression(node) {
      const target = node.object.type === "Identifier" && namespaces.get(node.object.name);
      if (target && !node.computed) use(target, keyName(node.property));
    },
  });
  return exported;
}

function main() {
  /** @type {Map<string, Set<string>>} */
  const used = new Map();
  const files = ["skills", "scripts", "evals", "benchmarks", "tests"].flatMap(modulesIn);
  const exported = files.map((file) => ({ file, names: scan(file, used) }));
  const dead = exported.flatMap(({ file, names }) =>
    // `main` is the entry point of a script: users run it.
    names.filter((n) => n !== "main" && !used.get(file)?.has(n)).map((n) => `${path.relative(ROOT, file)}: ${n}`),
  );
  for (const d of dead) process.stderr.write(`${d} is exported and never used: delete it, or stop exporting it.\n`);
  return dead.length ? 1 : 0;
}

if (require.main === module) process.exit(main());
