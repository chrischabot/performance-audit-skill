"use strict";

/**
 * Organisation/system performance context for a packet (ORG-CONTEXT-TEMPLATE.md).
 * Reads `--org-context <file>` or `.performance-audit/context.md` and injects matching `## Topic`
 * sections by `Signals:` words up to ORG_LIMITS.bytes. Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { codeWords } = require("./perf-classes.cjs");
const targetFiles = require("./target-files.cjs");

const REPO_FILE = ".performance-audit/context.md";
const ORG_LIMITS = Object.freeze({ bytes: 2048, perWord: 8, fileBytes: 65536 });

function parseContext(text) {
  const topics = [];
  const skipped = [];
  const body = text.slice(0, ORG_LIMITS.fileBytes).replace(/<!--[\s\S]*?(-->|$)/g, "");
  for (const block of body.split(/\n(?=## )/).filter((b) => b.startsWith("## "))) {
    const [head, ...rest] = block.split("\n");
    const name = head.replace(/^## /, "").trim();
    const signals = rest.find((l) => /^Signals:/.test(l));
    const words = signals ? signals.slice(8).split(",").map((w) => w.trim().toLowerCase()).filter(Boolean) : [];
    const lines = rest.filter((l) => l.trim() && !/^Signals:/.test(l));
    if (!words.length || !words.every((w) => /^[a-z0-9_]+$/.test(w)) || !lines.length) skipped.push(name);
    else topics.push({ name, words, lines });
  }
  return { topics, skipped };
}

function readContext(repo, explicit, { acceptLinks = false } = {}) {
  let text;
  let source;
  if (explicit) {
    try { text = fs.readFileSync(explicit, "utf8"); } catch (error) { throw new Error(`cannot read --org-context ${explicit} (${error.code || error.message})`); }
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

function fromText(source, text) {
  return { source, text, sha256: crypto.createHash("sha256").update(text).digest("hex"), ...parseContext(text) };
}

function render(source, picks) {
  const out = ["## Organisation performance context", "",
    `From \`${source}\`: production scale, workload, and topology facts written by the owners, chosen for this ${picks.target} by code signals. When the code contradicts a statement, believe the code and say so in \`notes\`. The rules and output format above still decide what you report.`, ""];
  for (const t of picks.topics) out.push(`### ${t.name}`, "", ...t.lines, "");
  return out.join("\n").trim();
}

function contextSection(files, context, target = "unit") {
  if (!context || !context.topics.length) return { text: "", chosen: [] };
  const words = codeWords(files);
  const known = [...words.keys()];
  const count = (w) => Math.min(known.reduce((n, k) => n + (k.startsWith(w) ? words.get(k) : 0), 0), ORG_LIMITS.perWord);
  let topics = context.topics.map((t, order) => ({ ...t, order, score: t.words.reduce((n, w) => n + count(w), 0) }))
    .filter((t) => t.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
  const draw = () => (topics.length ? render(context.source, { target, topics }) : "");
  let text = draw();
  while (topics.length && Buffer.byteLength(text) > ORG_LIMITS.bytes) {
    if (topics.length > 1) topics = topics.slice(0, -1);
    else if (topics[0].lines.length > 1) topics = [{ ...topics[0], lines: topics[0].lines.slice(0, -1) }];
    else topics = [];
    text = draw();
  }
  return { text, chosen: topics.map((t) => t.name) };
}

module.exports = { ORG_LIMITS, REPO_FILE, contextSection, fromText, parseContext, readContext };
