"use strict";

/**
 * The performance-class blocks of this skill, read directly from the check files at each run so every workflow
 * applies one canonical text: unit review, diff review, hot-path pass, deep six-phase audit, and apply mode.
 *
 * Packet selection:
 * - ORDINARY classes (PERFORMANCE-CLASSES.md: Parts 2, 3, 14) are included in every packet.
 * - COMPANION_FILES (Parts 4–11, 13) are scored deterministically from whole-word `Signals:` and
 *   segment-anchored `Path signals:`, selecting top files, top sections, and `More` blocks within COMPANION_LIMITS.
 * - RUNTIME_FILE (Part 12: RUNTIME-AND-LANGUAGE.md) is scored independently so language/runtime guidance
 *   never crowds out domain companion slots (database, caching, concurrency, memory, network, I/O, etc.).
 * - A compact one-line index of all 164 checks (`catalogueIndexSummary`) is always available for packets.
 * - prompt-parts.md supplies shared rules, scales, and JSON templates via `withParts()`.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Check-file metadata (Parts 1..14, with Amdahl leverage tier).
const CATALOGUE_PARTS = Object.freeze({
  1:  { name: "Measurement and Method",                    file: "MEASUREMENT-AND-METHOD.md",       entries: 13, tier: "tier-1-order-of-magnitude", tierRank: 1 },
  2:  { name: "Algorithmic Complexity",                    file: "PERFORMANCE-CLASSES.md",          entries: 14, tier: "tier-1-order-of-magnitude", tierRank: 1 },
  3:  { name: "Data Structure Selection",                  file: "PERFORMANCE-CLASSES.md",          entries: 12, tier: "tier-1-order-of-magnitude", tierRank: 1 },
  4:  { name: "Memory and Allocation",                     file: "MEMORY-AND-ALLOCATION.md",        entries: 15, tier: "tier-3-large-percent",      tierRank: 3 },
  5:  { name: "CPU and Hardware Sympathy",                 file: "CPU-AND-HARDWARE.md",             entries: 9,  tier: "tier-4-hot-proven-micro",   tierRank: 4 },
  6:  { name: "Concurrency and Locking",                   file: "CONCURRENCY-AND-LOCKING.md",      entries: 15, tier: "tier-3-large-percent",      tierRank: 3 },
  7:  { name: "I/O and the Kernel Boundary",               file: "IO-AND-KERNEL.md",                entries: 13, tier: "tier-2-multiple",           tierRank: 2 },
  8:  { name: "Network and Protocol",                      file: "NETWORK-AND-PROTOCOL.md",         entries: 14, tier: "tier-2-multiple",           tierRank: 2 },
  9:  { name: "Caching",                                   file: "CACHING.md",                      entries: 11, tier: "tier-2-multiple",           tierRank: 2 },
  10: { name: "Database and Storage",                      file: "DATABASE-AND-STORAGE.md",         entries: 17, tier: "tier-2-multiple",           tierRank: 2 },
  11: { name: "Distributed Systems and Data Flow",         file: "DISTRIBUTED-SYSTEMS.md",          entries: 12, tier: "tier-1-order-of-magnitude", tierRank: 1 },
  12: { name: "Runtime- and Language-Specific Concerns",   file: "RUNTIME-AND-LANGUAGE.md",         entries: 7,  tier: "tier-3-large-percent",      tierRank: 3 },
  13: { name: "Start-up, Build and Footprint",             file: "STARTUP-BUILD-AND-FOOTPRINT.md",  entries: 4,  tier: "tier-3-large-percent",      tierRank: 3 },
  14: { name: "Simplification and Doing Less",             file: "PERFORMANCE-CLASSES.md",          entries: 8,  tier: "tier-1-order-of-magnitude", tierRank: 1 },
});

const IMPACT_TIERS = Object.freeze([
  "tier-4-hot-proven-micro",
  "tier-3-large-percent",
  "tier-2-multiple",
  "tier-1-order-of-magnitude",
]);

/** Builds the exact regex matching ONLY valid Part.Entry check IDs from CATALOGUE_PARTS. */
function catalogueIdPattern() {
  const branches = Object.entries(CATALOGUE_PARTS).map(([part, meta]) => {
    const n = meta.entries;
    if (n <= 9) return `${part}\\.[1-${n}]`;
    return `${part}\\.(?:[1-9]|1[0-${n - 10}])`;
  });
  return `^(?:${branches.join("|")})$`;
}

const CATALOGUE_ID_RE = new RegExp(catalogueIdPattern());

// Universal core checks always included in every unit/diff packet.
const ORDINARY = Object.freeze([["PERFORMANCE-CLASSES.md", [
  "Algorithmic complexity",
  "Data structure selection",
  "Simplification and doing less",
]]]);

// Cross-unit hot-path blocks applied to each end-to-end flow in the hot-path pass.
const HOTPATH = Object.freeze([
  ["PERFORMANCE-CLASSES.md", [
    "Simplification and doing less",
    "[3.2] Unbounded buffers and queues",
  ]],
  ["MEMORY-AND-ALLOCATION.md", [
    "[4.10] Streaming in place of whole-payload buffering",
  ]],
  ["DATABASE-AND-STORAGE.md", [
    "## Core discipline (include in every agent prompt for this domain)",
    "[10.1] N+1 queries",
    "[10.2] Index design",
    "[10.4] Over-fetching and pagination",
    "[10.5] Write batching and prepared statements",
    "[10.6] Transaction scope and isolation",
  ]],
  ["NETWORK-AND-PROTOCOL.md", [
    "[8.1] Round trips and chatty protocols",
    "[8.5] Serialisation cost",
    "[8.6] Streaming and backpressure across the wire",
    "[8.7] Request coalescing and deduplication",
    "[8.8] Timeouts, retries and backoff",
  ]],
  ["CACHING.md", [
    "[9.2] Cache stampede prevention",
    "[9.4] Invalidation and staleness",
  ]],
  ["CONCURRENCY-AND-LOCKING.md", [
    "[6.1] Lock contention and critical-section length",
    "[6.6] Blocking the event loop or asynchronous runtime",
    "[6.7] Sequential waits that could be concurrent",
    "[6.8] Unbounded concurrency",
  ]],
  ["DISTRIBUTED-SYSTEMS.md", [
    "[11.1] Backpressure and bounded queues",
    "[11.6] Coordination avoidance",
    "[11.9] Derived data and change capture",
  ]],
  ["RUNTIME-AND-LANGUAGE.md", [
    "[12.7] Model calls in agent systems",
  ]],
]);

// Runtime/language file is selected independently so extensions like .ts/.py/.go/.rs don't crowd out domain slots.
const RUNTIME_FILE = "RUNTIME-AND-LANGUAGE.md";

// The 9 domain companion files (Parts 4–11, 13). Tie-break order reflects leverage & frequency.
const DOMAIN_COMPANION_FILES = Object.freeze([
  "DATABASE-AND-STORAGE.md",
  "NETWORK-AND-PROTOCOL.md",
  "CACHING.md",
  "DISTRIBUTED-SYSTEMS.md",
  "CONCURRENCY-AND-LOCKING.md",
  "MEMORY-AND-ALLOCATION.md",
  "IO-AND-KERNEL.md",
  "STARTUP-BUILD-AND-FOOTPRINT.md",
  "CPU-AND-HARDWARE.md",
]);

// All 10 companion files (9 domain + 1 runtime/language).
const COMPANION_FILES = Object.freeze([...DOMAIN_COMPANION_FILES, RUNTIME_FILE]);

const COMPANION_LIMITS = Object.freeze({
  files: 4,
  sections: 3,
  bytes: 16384,
  threshold: 4,
  fallbackThreshold: 3,
  perWord: 8,
  pathWeight: 4,
  paths: 4,
  more: 4,
  moreWords: 2,
  moreBytes: 2560,
  runtimeSections: 2,
});

const MORE_FILE = "PERFORMANCE-CLASSES.md";
const SIGNAL_LINE = /^(Signals|Path signals): ?(.*)$/;
const terms = (line) => line.split(", ").map((t) => t.trim()).filter(Boolean);
const isBoldStart = (line) => /^\*\*[^*]+\*\*/.test(line);

/** Converts a file-level Signals term to a regex fragment: whole-word by default, trailing `*` = prefix, leading `*` = substring. */
function signalTermToRegex(raw) {
  let t = raw;
  const sub = t.startsWith("*");
  if (sub) t = t.slice(1);
  const prefix = t.endsWith("*");
  if (prefix) t = t.slice(0, -1);
  const left = !sub && /^\w/.test(t) ? "\\b" : "";
  const right = !prefix && /\w$/.test(t) ? "\\b" : "";
  return `${left}${t}${right}`;
}

/** Converts a Path signals term to a segment-anchored regex fragment unless already regex-anchored. */
function pathTermToRegex(raw) {
  if (/[\\^$.*+?()[\]|]/.test(raw)) return raw;
  return `(?:^|[/_.-])${raw}(?:$|[/_.-])`;
}

/** Returns the canonical impact tier for a check ID like "2.2" or "10.1", or null if invalid. */
function tierForCatalogueId(id) {
  const m = CATALOGUE_ID_RE.exec(String(id || "").trim());
  if (!m) return null;
  const part = Number(String(id).split(".")[0]);
  const meta = CATALOGUE_PARTS[part];
  return meta ? meta.tier : null;
}

function isValidCatalogueId(id) {
  return CATALOGUE_ID_RE.test(String(id || "").trim());
}

/** Reads every **[Part.Entry] Title** across all check files in `dir`. */
function catalogueIndex(dir = __dirname) {
  const files = [...new Set(Object.values(CATALOGUE_PARTS).map((p) => p.file))];
  const map = new Map();
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const re = /\*\*\[(\d+\.\d+)\]\s+([^*]+?)\*\*/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const id = m[1];
      const title = m[2].trim();
      const part = Number(id.split(".")[0]);
      if (map.has(id)) throw new Error(`duplicate check entry ${id} in ${file} and ${map.get(id).file}`);
      map.set(id, { id, part, title, file, tier: CATALOGUE_PARTS[part] ? CATALOGUE_PARTS[part].tier : null });
    }
  }
  return map;
}

/** Compact one-line-per-part index of all 164 check IDs so reviewers can cite any check even when its full section isn't expanded. */
function catalogueIndexSummary(dir = __dirname) {
  const idx = catalogueIndex(dir);
  const lines = ["## Full check index (Parts 1–14)", "", "Reference any check ID below even if its full domain section is not expanded in this packet:", ""];
  for (const [partStr, meta] of Object.entries(CATALOGUE_PARTS)) {
    const part = Number(partStr);
    const items = [];
    for (let e = 1; e <= meta.entries; e += 1) {
      const rec = idx.get(`${part}.${e}`);
      if (rec) items.push(`\`${rec.id}\` ${rec.title}`);
    }
    lines.push(`- **Part ${part} (${meta.name}):** ${items.join("; ")}`);
  }
  return lines.join("\n");
}

/** One block of a check file, by name. Throws when the name is not in the file. */
function classBlock(text, name, file) {
  const lines = text.split("\n");
  if (name.startsWith("## ")) {
    const start = lines.findIndex((l) => l.trim() === name);
    if (start < 0) throw new Error(`${file}: no section ${name}`);
    const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
    return lines.slice(start, end < 0 ? lines.length : end).filter((l) => !SIGNAL_LINE.test(l.trim())).join("\n").trim();
  }
  const bold = lines.findIndex((l) => l.startsWith(`**${name}**`));
  if (bold >= 0) {
    const end = lines.findIndex((l, i) => i > bold && (isBoldStart(l) || l.startsWith("## ")));
    const block = lines.slice(bold, end < 0 ? lines.length : end).filter((l) => !SIGNAL_LINE.test(l.trim())).join("\n").trim();
    return block.replace(/^(\*\*[^*]+\*\*) \(subagent_type: `[a-z]+`\)/, "$1");
  }
  const bullet = lines.find((l) => l.trim().startsWith(`- **${name}**`));
  if (bullet) return bullet.trim();
  throw new Error(`${file}: no block ${name}`);
}

/** The blocks of a list, as one markdown text with a heading for each file. */
function render(list, dir = __dirname) {
  const out = [];
  for (const [file, names] of list) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    out.push(`### From ${file}`, "");
    for (const name of names) out.push(classBlock(text, name, file).replace(/^## /, "#### "), "");
  }
  return out.join("\n").trim();
}

const companionCache = new Map();

function blockWords(lines, i, file, name) {
  const match = SIGNAL_LINE.exec((lines[i] || "").trim());
  const list = match && match[1] === "Signals" ? terms(match[2]) : [];
  if (!list.length) throw new Error(`${file}: the block ${name} has no Signals: line with words under it`);
  return list;
}

function moreBlocks(lines, file) {
  const start = lines.findIndex((l) => l.startsWith("## More performance classes"));
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  const out = [];
  for (let i = start + 1; i < (end < 0 ? lines.length : end); i += 1) {
    if (!isBoldStart(lines[i])) continue;
    const name = /^\*\*([^*]+)\*\*/.exec(lines[i])[1];
    const words = blockWords(lines, i + 1, file, name);
    const stop = lines.findIndex((l, j) => j > i && (isBoldStart(l) || l.startsWith("## ")));
    const text = lines.slice(i, stop < 0 ? lines.length : stop).filter((l) => !SIGNAL_LINE.test(l.trim())).join("\n").trim();
    out.push({ name, text, words });
  }
  return out;
}

const moreCache = new Map();

function moreChecks(dir = __dirname) {
  if (moreCache.has(dir)) return moreCache.get(dir);
  const lines = fs.readFileSync(path.join(dir, MORE_FILE), "utf8").split("\n");
  const out = [];
  let group = null;
  lines.forEach((l, i) => {
    if (isBoldStart(l) || l.startsWith("## ")) group = (/^\*\*More to check: ([^*]+)\*\*/.exec(l) || [])[1] || null;
    else if (group && l.startsWith("- **")) {
      const name = /^- \*\*([^*]+)\*\*/.exec(l)[1];
      out.push({ name, group, text: l.trim(), words: blockWords(lines, i + 1, MORE_FILE, name) });
    }
  });
  moreCache.set(dir, out);
  return out;
}

function companionParts(dir = __dirname) {
  if (companionCache.has(dir)) return companionCache.get(dir);
  const parts = new Map();
  for (const file of COMPANION_FILES) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const lines = text.split("\n");
    const line = (name) => {
      const found = lines.slice(1).find((l, i) => i < 3 && SIGNAL_LINE.test(l) && SIGNAL_LINE.exec(l)[1] === name);
      const list = found ? terms(SIGNAL_LINE.exec(found)[2]) : [];
      if (!list.length) throw new Error(`${file}: no ${name}: line with terms under the title`);
      return list;
    };
    const words = new RegExp(`(?:${line("Signals").map(signalTermToRegex).join("|")})`, "gi");
    const paths = new RegExp(`(?:${line("Path signals").map(pathTermToRegex).join("|")})`, "i");
    const headings = lines.filter((l) => l.startsWith("## ")).map((l) => l.trim());
    const core = headings.find((h) => h.startsWith("## Core discipline"));
    const rules = headings.find((h) => h.startsWith("## Validation rules"));
    if (!core || !rules) throw new Error(`${file}: no Core discipline or Validation rules section`);
    const sections = headings.filter((h) => /performance classes\b/i.test(h) && !h.startsWith("## More performance classes")).map((h) => {
      const name = h.replace(/^## /, "").replace(/ \([^)]*\)$/, "");
      const next = lines[lines.findIndex((l) => l.trim() === h) + 1] || "";
      const match = SIGNAL_LINE.exec(next);
      const list = match && match[1] === "Signals" ? terms(match[2]) : [];
      if (!list.length) throw new Error(`${file}: the section ${name} has no Signals: line with words under its heading`);
      return { name, text: classBlock(text, h, file), words: list };
    });
    parts.set(file, { words, paths, core: classBlock(text, core, file), rules: classBlock(text, rules, file), sections, more: moreBlocks(lines, file) });
  }
  companionCache.set(dir, parts);
  return parts;
}

function scoreList(fileList, files, dir = __dirname) {
  const text = files.map((f) => f.text).join("\n");
  const parts = companionParts(dir);
  return fileList.map((file, order) => {
    const { words, paths } = parts.get(file);
    const counts = new Map();
    for (const m of text.match(words) || []) counts.set(m.toLowerCase(), (counts.get(m.toLowerCase()) || 0) + 1);
    const top = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const pathHits = Math.min(files.filter((f) => paths.test(f.path)).length, COMPANION_LIMITS.paths);
    const score = top.reduce((n, [, c]) => n + Math.min(c, COMPANION_LIMITS.perWord), 0) + pathHits * COMPANION_LIMITS.pathWeight;
    return { file, order, score, words: top.slice(0, 3).map(([w, c]) => `${w} ${c}`), paths: pathHits };
  }).sort((a, b) => b.score - a.score || a.order - b.order);
}

function companionScores(files, dir = __dirname) {
  return scoreList(COMPANION_FILES, files, dir);
}

function codeWords(files) {
  const counts = new Map();
  for (const f of files) {
    for (const raw of `${f.path}\n${f.text}`.match(/[A-Za-z0-9_]+/g) || []) {
      const token = raw.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
      const parts = token.split("_").filter(Boolean);
      const words = new Set(parts.length > 1 ? [token.replace(/^_+|_+$/g, ""), raw.toLowerCase().replace(/^_+|_+$/g, ""), ...parts] : parts);
      for (const w of words) counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return counts;
}

/** Matches a section-level signal word against extracted code tokens (exact match unless trailing `*` prefix). */
function wordCount(w, words, known, cache) {
  if (cache.has(w)) return cache.get(w);
  const isPrefix = w.endsWith("*");
  const stem = (isPrefix ? w.slice(0, -1) : w).toLowerCase();
  let total = 0;
  if (isPrefix) {
    for (const k of known) if (k.startsWith(stem)) total += words.get(k);
  } else {
    total = words.get(stem) || 0;
  }
  const capped = Math.min(total, COMPANION_LIMITS.perWord);
  cache.set(w, capped);
  return capped;
}

const OPEN_FACT = {
  unit: "a candidate that one external scale, schema, or frequency fact decides is an `open` item (or conditional finding with `holds_if`)",
  change: "a step you cannot read lowers `confidence` as your instructions specify",
};

function renderCompanions(picks, checks, target) {
  const why = picks.map((p) => `${p.file} (score ${p.score}: ${[...p.words, ...(p.paths ? [`${p.paths} path${p.paths === 1 ? "" : "s"}`] : [])].join(", ")})`).join("; ");
  const chosen = [
    ...(picks.length ? [`Chosen for this ${target} from the words and paths of its files: ${why}.`] : []),
    ...(checks.length ? [`The \`More to check\` blocks of ${MORE_FILE} are chosen by their words.`] : []),
  ].join(" ");
  const out = ["## Companion performance classes", "",
    `${chosen} Apply these sections to the code they fit. They specify what to look for; the rules, five-field requirement, and output format above still decide what you report. Where a section says \`confirmed\` or \`needs_validation\`, use the output format above: ${OPEN_FACT[target]}.`, ""];
  for (const p of picks) {
    out.push(`### From ${p.file}`, "");
    for (const block of [p.core, ...p.sections.map((s) => s.text)]) out.push(block.replace(/^## (.*?)(?: \([^)]*\))?$/m, "#### $1"), "");
    if (p.more.length) out.push("#### More performance classes", "", ...p.more.flatMap((m) => [m.text, ""]));
    out.push(p.rules.replace(/^## (.*?)(?: \([^)]*\))?$/m, "#### $1"), "");
  }
  if (checks.length) out.push(`### From ${MORE_FILE}`, "", "#### More to check", "", ...checks.map((c) => c.text), "");
  return out.join("\n").trim();
}

function companionSection(files, dir = __dirname, target = "unit") {
  if (!OPEN_FACT[target]) throw new Error(`companionSection: unknown target ${target}`);
  const parts = companionParts(dir);
  const words = codeWords(files);
  const known = [...words.keys()];
  const uses = new Map();
  const count = (w) => wordCount(w, words, known, uses);

  const usedBlocks = (blocks) => blocks.map((b, order) => ({ ...b, order, used: b.words.filter((w) => count(w) > 0).length, score: b.words.reduce((n, w) => n + count(w), 0) }))
    .filter((b) => b.used >= COMPANION_LIMITS.moreWords).sort((a, b) => b.score - a.score || a.order - b.order).slice(0, COMPANION_LIMITS.more);

  // 1. Score domain companions (Parts 4–11, 13) separately from runtime/language (Part 12).
  const allDomain = scoreList(DOMAIN_COMPANION_FILES, files, dir);
  const above = allDomain.filter((s) => s.score >= COMPANION_LIMITS.threshold);
  const dropped = [];
  let domainPicked = above.slice(0, COMPANION_LIMITS.files);
  for (const extra of above.slice(COMPANION_LIMITS.files)) dropped.push({ file: extra.file, score: extra.score, reason: "file cap" });

  // Small-file / focused-diff fallback: if nothing met threshold, still include up to 2 top domains >= fallbackThreshold.
  if (!domainPicked.length && allDomain.length) {
    domainPicked = allDomain.filter((s) => s.score >= COMPANION_LIMITS.fallbackThreshold).slice(0, 2);
  }

  // 2. Score RUNTIME-AND-LANGUAGE.md independently so language guidance never displaces domain checks.
  const [rtScore] = scoreList([RUNTIME_FILE], files, dir);
  const runtimePicked = rtScore && rtScore.score >= COMPANION_LIMITS.fallbackThreshold ? [rtScore] : [];

  const buildPick = (s, maxSec) => {
    const part = parts.get(s.file);
    const rankedAll = part.sections.map((sec, order) => ({ ...sec, order, score: sec.words.reduce((n, w) => n + count(w), 0) }))
      .filter((sec) => sec.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
    const ranked = rankedAll.slice(0, maxSec);
    for (const extra of rankedAll.slice(maxSec)) dropped.push({ file: s.file, section: extra.name, score: extra.score, reason: "section cap" });
    if (!ranked.length) return null;
    for (const sec of ranked) sec.weight = (s.score * sec.score) / ranked[0].score;
    return { ...s, core: part.core, rules: part.rules, sections: ranked, more: usedBlocks(part.more) };
  };

  let picks = [
    ...domainPicked.map((s) => buildPick(s, COMPANION_LIMITS.sections)),
    ...runtimePicked.map((s) => buildPick(s, COMPANION_LIMITS.runtimeSections)),
  ].filter(Boolean);

  let checks = usedBlocks(moreChecks(dir));
  const pool = [...picks.flatMap((p) => p.more), ...checks].map((b, i) => ({ b, i })).sort((x, y) => y.b.score - x.b.score || x.i - y.i);
  while (pool.reduce((n, x) => n + Buffer.byteLength(x.b.text) + 1, 0) > COMPANION_LIMITS.moreBytes) {
    const rem = pool.pop();
    if (rem) dropped.push({ section: rem.b.name, score: rem.b.score, reason: "more byte cap" });
  }
  const kept = new Set(pool.map((x) => x.b));
  for (const p of picks) p.more = p.more.filter((b) => kept.has(b));
  checks = checks.filter((b) => kept.has(b));

  const draw = () => (picks.length || checks.length ? renderCompanions(picks, checks, target) : "");
  let text = draw();
  while (picks.length && Buffer.byteLength(text) > COMPANION_LIMITS.bytes) {
    let low = null;
    for (const p of picks) for (const sec of p.sections) if (!low || sec.weight < low.sec.weight) low = { p, sec };
    dropped.push({ file: low.p.file, section: low.sec.name, score: low.sec.score, reason: "byte cap" });
    low.p.sections = low.p.sections.filter((sec) => sec !== low.sec);
    picks = picks.filter((p) => p.sections.length);
    text = draw();
  }
  const chosen = picks.map((p) => ({ file: p.file, score: p.score, words: p.words, sections: p.sections.map((sec) => sec.name), more: p.more.map((b) => b.name) }));
  if (checks.length) chosen.push({ file: MORE_FILE, more: checks.map((b) => b.name) });
  return { text, chosen, dropped };
}

function reviewerSection(dir = __dirname) {
  return ["## Performance classes", "",
    "These are the core performance checks always included for every unit and change (PERFORMANCE-CLASSES.md: Parts 2, 3, and 14). Apply each check that fits the code, recording all five required fields (Where, What/catalogue_id, Evidence, Expected gain, Risk) in your JSON output.", "",
    render(ORDINARY, dir), "",
    catalogueIndexSummary(dir)].join("\n");
}

function candidateRules(dir = __dirname) {
  return withParts(fs.readFileSync(path.join(dir, "unit-review", "candidate-rules.md"), "utf8").trim(), {}, dir);
}

const PARTS_FILE = "prompt-parts.md";
const partsCache = new Map();

function promptParts(dir = __dirname) {
  if (partsCache.has(dir)) return partsCache.get(dir);
  const parts = new Map();
  for (const block of fs.readFileSync(path.join(dir, PARTS_FILE), "utf8").split(/\n(?=## )/).slice(1)) {
    const [head, ...body] = block.split("\n");
    const name = head.replace(/^## /, "").trim();
    if (!/^[A-Z_]+$/.test(name)) throw new Error(`${PARTS_FILE}: the part name ${name} is not in capitals`);
    const text = body.join("\n").trim();
    const json = /^```json\n([\s\S]*?)\n```$/.exec(text);
    parts.set(name, json ? { text: json[1], json: JSON.parse(json[1]), oneLine: !json[1].includes("\n") } : { text });
  }
  partsCache.set(dir, parts);
  return parts;
}

function promptPart(name, dir = __dirname) {
  const part = promptParts(dir).get(name);
  if (!part) throw new Error(`${PARTS_FILE}: no part ${name}`);
  return part.text;
}

function renderJson(object, oneLine, indent) {
  const value = (v) => (Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(", ")}]` : JSON.stringify(v));
  const fields = Object.entries(object).map(([k, v]) => `${JSON.stringify(k)}: ${value(v)}`);
  return oneLine ? `{${fields.join(", ")}}` : `{\n${fields.map((f) => `${indent}  ${f}`).join(",\n")}\n${indent}}`;
}

function withParts(text, vars = {}, dir = __dirname) {
  const parts = promptParts(dir);
  const filled = text.replace(/\{\{([A-Z_]+)(\s+\{[\s\S]*?\})?\}\}/g, (all, name, change, at, whole) => {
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
    const indent = /[ \t]*$/.exec(whole.slice(whole.lastIndexOf("\n", at - 1) + 1, at))[0];
    return renderJson(object, part.oneLine, indent);
  });
  const gate = require("./diff-review/gate.cjs");
  const values = {
    SEVERITIES: [...gate.SEVERITIES].reverse().join(" | "),
    CONFIDENCES: [...gate.CONFIDENCES].reverse().join(" | "),
    TIERS: [...IMPACT_TIERS].reverse().join(" | "),
    ...vars,
  };
  return filled.replace(/\{\{([A-Z_]+)\}\}/g, (all, name) => (Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : all));
}

function skillVersion(dir = __dirname) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(path.join(dir, "unit-review", "instructions.md")));
  h.update(candidateRules(dir));
  h.update(fs.readFileSync(path.join(dir, PARTS_FILE)));
  h.update(reviewerSection(dir));
  for (const file of COMPANION_FILES) h.update(file).update(fs.readFileSync(path.join(dir, file)));
  h.update(fs.readFileSync(path.join(dir, MORE_FILE)));
  h.update(JSON.stringify(COMPANION_LIMITS));
  const frameworks = require("./framework-defaults.cjs");
  h.update(fs.readFileSync(path.join(dir, frameworks.FILE))).update(JSON.stringify(frameworks.FRAMEWORK_LIMITS));
  return h.digest("hex").slice(0, 12);
}

module.exports = {
  CATALOGUE_ID_RE,
  CATALOGUE_PARTS,
  COMPANION_FILES,
  COMPANION_LIMITS,
  DOMAIN_COMPANION_FILES,
  HOTPATH,
  IMPACT_TIERS,
  MORE_FILE,
  ORDINARY,
  RUNTIME_FILE,
  candidateRules,
  catalogueIdPattern,
  catalogueIndex,
  catalogueIndexSummary,
  classBlock,
  codeWords,
  companionParts,
  companionScores,
  companionSection,
  isValidCatalogueId,
  moreChecks,
  promptPart,
  promptParts,
  render,
  reviewerSection,
  skillVersion,
  tierForCatalogueId,
  withParts,
};
