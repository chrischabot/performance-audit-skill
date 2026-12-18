"use strict";

/** Expands the {{PART}} and {{VALUE}} placeholders of the prompt files from prompt-parts.md. */

const fs = require("node:fs");
const path = require("node:path");
const vocab = require("./vocabulary.cjs");

/** Root of the installed skill, where the check files and prompt files live. */
const SKILL_DIR = path.join(__dirname, "..");

/** @typedef {{ text: string; json?: import("./types").Json; oneLine?: boolean }} PromptPart */

const PARTS_FILE = "prompt-parts.md";

/** @type {Map<string, Map<string, PromptPart>>} */
const partsCache = new Map();

/**
 * Reads prompt-parts.md once per skill directory.
 * @param {string} [dir]
 */
function promptParts(dir = SKILL_DIR) {
  const cached = partsCache.get(dir);
  if (cached) return cached;
  /** @type {Map<string, PromptPart>} */
  const parts = new Map();
  for (const block of fs
    .readFileSync(path.join(dir, PARTS_FILE), "utf8")
    .split(/\n(?=## )/)
    .slice(1)) {
    const [head = "", ...body] = block.split("\n");
    const name = head.replace(/^## /, "").trim();
    if (!/^[A-Z_]+$/.test(name)) throw new Error(`${PARTS_FILE}: the part name ${name} is not in capitals`);
    const text = body.join("\n").trim();
    const json = /^```json\n([\s\S]*?)\n```$/.exec(text)?.[1];
    parts.set(name, json ? { text: json, json: JSON.parse(json), oneLine: !json.includes("\n") } : { text });
  }
  partsCache.set(dir, parts);
  return parts;
}

/**
 * @param {import("./types").Json} object
 * @param {boolean} oneLine
 * @param {string} indent
 */
function renderJson(object, oneLine, indent) {
  /** @param {unknown} v */
  const value = (v) => (Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(", ")}]` : JSON.stringify(v));
  const fields = Object.entries(object).map(([k, v]) => `${JSON.stringify(k)}: ${value(v)}`);
  return oneLine ? `{${fields.join(", ")}}` : `{\n${fields.map((f) => `${indent}  ${f}`).join(",\n")}\n${indent}}`;
}

/**
 * @param {string} text
 * @param {Record<string, string | number>} [vars] values for `{{NAME}}` placeholders
 * @param {string} [dir]
 */
function withParts(text, vars = {}, dir = SKILL_DIR) {
  const parts = promptParts(dir);
  const filled = text.replace(
    /\{\{([A-Z_]+)(\s+\{[\s\S]*?\})?\}\}/g,
    (
      /** @type {string} */ all,
      /** @type {string} */ name,
      /** @type {string | undefined} */ change,
      /** @type {number} */ at,
      /** @type {string} */ whole,
    ) => {
      const part = parts.get(name);
      if (!part) return all;
      if (!part.json) {
        if (change) throw new Error(`{{${name}}} is not a JSON part: it takes no fields`);
        return part.text;
      }
      const object = { ...part.json };
      for (const [k, v] of Object.entries(change ? JSON.parse(change) : {})) {
        if (v === null) delete object[k];
        else object[k] = v;
      }
      const indent = /[ \t]*$/.exec(whole.slice(whole.lastIndexOf("\n", at - 1) + 1, at))?.[0] ?? "";
      return renderJson(object, part.oneLine === true, indent);
    },
  );
  /** @type {Record<string, string | number>} */
  const values = {
    SEVERITIES: [...vocab.SEVERITIES].reverse().join(" | "),
    CONFIDENCES: [...vocab.CONFIDENCES].reverse().join(" | "),
    TIERS: [...vocab.IMPACT_TIERS].reverse().join(" | "),
    HAZARD_CHECKS: vocab.HAZARD_CHECKS.map((id) => `\`${id}\``).join(", "),
    ...vars,
  };
  return filled.replace(/\{\{([A-Z_]+)\}\}/g, (all, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : all,
  );
}

module.exports = {
  PARTS_FILE,
  promptParts,
  withParts,
};
