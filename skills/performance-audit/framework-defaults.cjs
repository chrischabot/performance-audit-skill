"use strict";

/**
 * The framework/toolchain section of a unit or diff packet: performance defaults of each framework,
 * runtime, ORM, proxy, or build tool whose configuration appears in the files (FRAMEWORK-DEFAULTS.md).
 * Deterministic: identical files yield identical text. Node built-ins only.
 */

const fs = require("node:fs");
const path = require("node:path");

const FILE = "FRAMEWORK-DEFAULTS.md";

const FRAMEWORK_LIMITS = Object.freeze({ frameworks: 2, supplements: 1, bytes: 3072 });

/** @typedef {import("./lib/types").SourceText} SourceText */
/** @typedef {{ name: string; files: RegExp[]; always: RegExp[]; imports: string[]; defaults: string[]; supplement: boolean }} Framework */
/** @typedef {{ name: string; order: number; supplement: boolean; defaults: string[]; files: string[] }} FrameworkPick */

/** @type {Map<string, { intro: string; sections: Framework[] }>} */
const cache = new Map();

/** @param {string} glob */
function filePattern(glob) {
  return new RegExp(
    `(^|/)${glob
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*")}$`,
  );
}

/** @param {string} line */
const list = (line) =>
  line
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

function frameworkParts(dir = __dirname) {
  const cached = cache.get(dir);
  if (cached) return cached;
  const text = fs.readFileSync(path.join(dir, FILE), "utf8");
  const [head = "", ...rest] = text.split(/\n(?=## )/);
  const intro = head.replace(/^# .*\n/, "").trim();
  const sections = rest.map((block) => {
    const lines = block.trim().split("\n");
    const name = (lines[0] ?? "").replace(/^## /, "").trim();
    const files = lines.find((l) => l.startsWith("Files:"));
    const imports = lines.find((l) => l.startsWith("Imports:"));
    const always = lines.find((l) => l.startsWith("Always:"));
    const kind = lines.find((l) => l.startsWith("Kind:"));
    const defaults = lines.filter((l) => l.startsWith("- "));
    if (!files || !list(files.slice(6)).length) throw new Error(`${FILE}: ${name} has no Files: line`);
    if (!defaults.length) throw new Error(`${FILE}: ${name} has no default to check`);
    if (kind && kind.slice(5).trim() !== "supplement")
      throw new Error(`${FILE}: ${name} has an unknown Kind: ${kind.slice(5).trim()}`);
    return {
      name,
      files: list(files.slice(6)).map(filePattern),
      always: always ? list(always.slice(7)).map(filePattern) : [],
      imports: imports ? list(imports.slice(8)) : [],
      defaults,
      supplement: Boolean(kind),
    };
  });
  const parts = { intro, sections };
  cache.set(dir, parts);
  return parts;
}

/**
 * @param {Framework} section
 * @param {SourceText[]} files
 */
function configFiles(section, files) {
  return files.filter(
    (f) =>
      section.always.some((p) => p.test(f.path)) ||
      (section.files.some((p) => p.test(f.path)) &&
        (!section.imports.length || section.imports.some((t) => f.text.includes(t)))),
  );
}

/**
 * @param {string} intro
 * @param {FrameworkPick[]} picks
 * @param {string} target
 */
function render(intro, picks, target) {
  const out = ["## Framework performance defaults", "", intro, ""];
  for (const p of picks)
    out.push(
      `### ${p.name}`,
      "",
      `Configuration in this ${target}: ${p.files.map((f) => `\`${f}\``).join(", ")}.`,
      "",
      ...p.defaults,
      "",
    );
  return out.join("\n").trim();
}

/**
 * @param {SourceText[]} files
 * @param {string} [dir]
 * @param {string} [target]
 */
function frameworkSection(files, dir = __dirname, target = "unit") {
  const { intro, sections } = frameworkParts(dir);
  const found = sections
    .map((s, order) => ({
      name: s.name,
      order,
      supplement: s.supplement,
      defaults: s.defaults,
      files: configFiles(s, files).map((f) => f.path),
    }))
    .filter((p) => p.files.length)
    .sort((a, b) => b.files.length - a.files.length || a.order - b.order);
  let picks = found.filter((p) => !p.supplement).slice(0, FRAMEWORK_LIMITS.frameworks);
  let extras = found.filter((p) => p.supplement).slice(0, FRAMEWORK_LIMITS.supplements);
  /** @param {FrameworkPick[]} items */
  const shrink = (items) => {
    const [first] = items;
    return first && items.length === 1 && first.defaults.length > 1
      ? [{ ...first, defaults: first.defaults.slice(0, -1) }]
      : items.slice(0, -1);
  };
  const build = () => (picks.length || extras.length ? render(intro, [...picks, ...extras], target) : "");
  let text = build();
  while ((picks.length || extras.length) && Buffer.byteLength(text) > FRAMEWORK_LIMITS.bytes) {
    if (extras.length) extras = shrink(extras);
    else picks = shrink(picks);
    text = build();
  }
  const chosen = [...picks, ...extras].map((p) => ({
    framework: p.name,
    files: p.files,
    defaults: p.defaults.length,
    ...(p.supplement ? { supplement: true } : {}),
  }));
  return { text, chosen };
}

module.exports = {
  FILE,
  FRAMEWORK_LIMITS,
  frameworkSection,
};
