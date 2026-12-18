"use strict";

/**
 * Organisation/system performance context for a packet (ORG-CONTEXT-TEMPLATE.md).
 * Reads `--org-context <file>` or `.performance-audit/context.md` and injects matching `## Topic`
 * sections by `Signals:` words up to ORG_LIMITS.bytes. Node built-ins only.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { codeOf, messageOf } = require("./lib/errors.cjs");
const sanitize = require("./lib/sanitize.cjs");
const targetFiles = require("./lib/target-files.cjs");
const { signalCounter } = require("./perf-classes.cjs");

const REPO_FILE = ".performance-audit/context.md";

const ORG_LIMITS = Object.freeze({ bytes: 2048, fileBytes: 65536 });

/** @typedef {{ name: string; words: string[]; lines: string[] }} Topic */

/** @param {string} text */
function parseContext(text) {
  /** @type {Topic[]} */
  const topics = [];
  /** @type {string[]} */
  const skipped = [];
  const body = text.slice(0, ORG_LIMITS.fileBytes).replace(/<!--[\s\S]*?(-->|$)/g, "");
  for (const block of body.split(/\n(?=## )/).filter((b) => b.startsWith("## "))) {
    const [head = "", ...rest] = block.split("\n");
    const name = head.replace(/^## /, "").trim();
    const signals = rest.find((l) => /^Signals:/.test(l));
    const words = signals
      ? signals
          .slice(8)
          .split(",")
          .map((w) => w.trim().toLowerCase())
          .filter(Boolean)
      : [];
    const lines = rest.filter((l) => l.trim() && !/^Signals:/.test(l));
    if (!words.length || !words.every((w) => /^[a-z0-9_]+$/.test(w)) || !lines.length) skipped.push(name);
    else topics.push({ name, words, lines });
  }
  return { topics, skipped };
}

/**
 * @param {string | null} repo
 * @param {string | null} [explicit]
 * @param {{ acceptLinks?: boolean }} [options]
 */
function readContext(repo, explicit, { acceptLinks = false } = {}) {
  let text;
  let source;
  if (explicit) {
    try {
      text = fs.readFileSync(explicit, "utf8");
    } catch (error) {
      throw new Error(`cannot read --org-context ${explicit} (${codeOf(error) || messageOf(error)})`);
    }
    source = path.basename(explicit);
  } else {
    if (!repo) return null;
    const read = targetFiles.readTarget(repo, REPO_FILE, { maxBytes: 1024 * 1024, acceptLinks });
    if (read.skip !== undefined) return null;
    text = read.text;
    source = REPO_FILE;
  }
  return fromText(source, text);
}

/**
 * @param {string} source
 * @param {string} text
 */
function fromText(source, text) {
  return { source, text, sha256: crypto.createHash("sha256").update(text).digest("hex"), ...parseContext(text) };
}

/**
 * @param {string} source
 * @param {{ target: string; topics: Topic[] }} picks
 */
function render(source, picks) {
  const out = [
    "## Organisation performance context",
    "",
    `From \`${source}\`: production scale, workload, and topology facts written by the owners, chosen for this ${picks.target} by code signals. When the code contradicts a statement, believe the code and say so in \`notes\`. The rules and output format above still decide what you report.`,
    "",
  ];
  out.push(sanitize.dataBlock(picks.topics.flatMap((t) => [`### ${t.name}`, "", ...t.lines, ""]).join("\n")));
  return out.join("\n");
}

/**
 * @param {import("./lib/types").SourceText[]} files
 * @param {{ source: string; topics: Topic[] } | null} context
 * @param {string} [target]
 * @returns {{ text: string; chosen: string[] }}
 */
function contextSection(files, context, target = "unit") {
  if (!context?.topics.length) return { text: "", chosen: [] };
  const count = signalCounter(files);
  let topics = context.topics
    .map((t, order) => ({ ...t, order, score: t.words.reduce((n, w) => n + count(w.includes("_") ? w : `${w}*`), 0) }))
    .filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order);
  const draw = () => (topics.length ? render(context.source, { target, topics }) : "");
  let text = draw();
  while (topics.length && Buffer.byteLength(text) > ORG_LIMITS.bytes) {
    const [first] = topics;
    topics =
      first && topics.length === 1 && first.lines.length > 1
        ? [{ ...first, lines: first.lines.slice(0, -1) }]
        : topics.slice(0, -1);
    text = draw();
  }
  return { text, chosen: topics.map((t) => t.name) };
}

module.exports = {
  ORG_LIMITS,
  REPO_FILE,
  contextSection,
  fromText,
  readContext,
};
