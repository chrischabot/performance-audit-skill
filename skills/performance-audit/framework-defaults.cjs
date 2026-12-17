"use strict";

/**
 * The framework/toolchain section of a unit or diff packet: performance defaults of each framework,
 * runtime, ORM, proxy, or build tool whose configuration appears in the files (FRAMEWORK-DEFAULTS.md).
 * Deterministic: identical files yield identical text. Node built-ins only.
 */

const fs = require("fs");
const path = require("path");

const FILE = "FRAMEWORK-DEFAULTS.md";
const FRAMEWORK_LIMITS = Object.freeze({ frameworks: 2, supplements: 1, bytes: 3072 });

const cache = new Map();

function filePattern(glob) {
  return new RegExp(`(^|/)${glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
}

const list = (line) => line.split(",").map((t) => t.trim()).filter(Boolean);

function frameworkParts(dir = __dirname) {
  if (cache.has(dir)) return cache.get(dir);
  const text = fs.readFileSync(path.join(dir, FILE), "utf8");
  const [head, ...rest] = text.split(/\n(?=## )/);
  const intro = head.replace(/^# .*\n/, "").trim();
  const sections = rest.map((block) => {
    const lines = block.trim().split("\n");
    const name = lines[0].replace(/^## /, "").trim();
    const files = lines.find((l) => l.startsWith("Files:"));
    const imports = lines.find((l) => l.startsWith("Imports:"));
    const kind = lines.find((l) => l.startsWith("Kind:"));
    const defaults = lines.filter((l) => l.startsWith("- "));
    if (!files || !list(files.slice(6)).length) throw new Error(`${FILE}: ${name} has no Files: line`);
    if (!defaults.length) throw new Error(`${FILE}: ${name} has no default to check`);
    if (kind && kind.slice(5).trim() !== "supplement") throw new Error(`${FILE}: ${name} has an unknown Kind: ${kind.slice(5).trim()}`);
    return { name, files: list(files.slice(6)).map(filePattern), imports: imports ? list(imports.slice(8)) : [], defaults, supplement: Boolean(kind) };
  });
  const parts = { intro, sections };
  cache.set(dir, parts);
  return parts;
}

function configFiles(section, files) {
  return files.filter((f) => section.files.some((p) => p.test(f.path)) && (!section.imports.length || section.imports.some((t) => f.text.includes(t))));
}

function render(intro, picks, target) {
  const out = ["## Framework performance defaults", "", intro, ""];
  for (const p of picks) out.push(`### ${p.name}`, "", `Configuration in this ${target}: ${p.files.map((f) => `\`${f}\``).join(", ")}.`, "", ...p.defaults, "");
  return out.join("\n").trim();
}

function frameworkSection(files, dir = __dirname, target = "unit") {
  const { intro, sections } = frameworkParts(dir);
  const found = sections.map((s, order) => ({ name: s.name, order, supplement: s.supplement, defaults: s.defaults, files: configFiles(s, files).map((f) => f.path) }))
    .filter((p) => p.files.length).sort((a, b) => b.files.length - a.files.length || a.order - b.order);
  let picks = found.filter((p) => !p.supplement).slice(0, FRAMEWORK_LIMITS.frameworks);
  let extras = found.filter((p) => p.supplement).slice(0, FRAMEWORK_LIMITS.supplements);
  const shrink = (items) => (items[items.length - 1].defaults.length > 1 && items.length === 1
    ? [{ ...items[0], defaults: items[0].defaults.slice(0, -1) }] : items.slice(0, -1));
  const build = () => (picks.length || extras.length ? render(intro, [...picks, ...extras], target) : "");
  let text = build();
  while ((picks.length || extras.length) && Buffer.byteLength(text) > FRAMEWORK_LIMITS.bytes) {
    if (extras.length) extras = shrink(extras);
    else picks = shrink(picks);
    text = build();
  }
  const chosen = [...picks, ...extras].map((p) => ({ framework: p.name, files: p.files, defaults: p.defaults.length, ...(p.supplement ? { supplement: true } : {}) }));
  return { text, chosen };
}

module.exports = { FILE, FRAMEWORK_LIMITS, frameworkParts, frameworkSection };
