"use strict";

/**
 * The performance-class blocks of this skill, read directly from the check files at each run so every workflow
 * applies one canonical text: unit review, diff review, hot-path pass, deep six-phase audit, and apply mode.
 *
 * Packet selection:
 * - ORDINARY classes (PERFORMANCE-CLASSES.md: Parts 2, 3, 14) are included in every packet.
 * - COMPANION_FILES (Parts 4–11, 13) are scored deterministically from whole-word `Signals:` and
 *   segment-anchored `Path signals:`, selecting top files, top sections, and `More` blocks within COMPANION_LIMITS.
 *   `Weak signals:` are words that ordinary code uses too (`limit`, `count`): they count only beside a real signal.
 * - A section can name the files it is about (`Only in:`), so that a Java `List` never loads browser advice.
 * - RUNTIME_FILE (Part 12: RUNTIME-AND-LANGUAGE.md) is scored independently so language/runtime guidance
 *   never crowds out domain companion slots (database, caching, concurrency, memory, network, I/O, etc.).
 * - A compact one-line index of all 164 checks (`catalogueIndexSummary`) is always available for packets.
 * - prompt-parts.md supplies shared rules, scales, and JSON templates via `withParts()`.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const frameworks = require("./framework-defaults.cjs");
const promptTemplates = require("./lib/prompt-templates.cjs");
const vocab = require("./lib/vocabulary.cjs");

/** @typedef {import("./lib/types").SourceText} SourceText */
/** @typedef {readonly (readonly [file: string, names: readonly string[]])[]} BlockList */
/** @typedef {{ name: string; text: string; words: string[]; onlyIn?: RegExp; paths?: RegExp }} SignalBlock */
/** @typedef {SignalBlock & { order: number; used: number; score: number }} UsedBlock */
/** @typedef {SignalBlock & { order: number; score: number; weight: number }} RankedSection */
/** @typedef {{ file: string; order: number; score: number; words: string[]; paths: number }} FileScore */
/** @typedef {FileScore & { core: string; rules: string; sections: RankedSection[]; more: UsedBlock[] }} CompanionPick */
/** @typedef {{ file: string; score?: number; words?: string[]; sections?: string[]; more: string[] }} ChosenCompanion */
/** @typedef {{ file?: string; section?: string; score: number; reason: string }} DroppedCompanion */
/**
 * @typedef {object} CompanionPart
 * @property {RegExp} words
 * @property {RegExp | null} weak
 * @property {RegExp} paths
 * @property {string} core
 * @property {string} rules
 * @property {SignalBlock[]} sections
 * @property {SignalBlock[]} more
 */

/**
 * Universal core checks always included in every unit/diff packet.
 * @type {BlockList}
 */
const ORDINARY = Object.freeze([
  ["PERFORMANCE-CLASSES.md", ["Algorithmic complexity", "Data structure selection", "Simplification and doing less"]],
]);

/**
 * Cross-unit hot-path blocks applied to each end-to-end flow in the hot-path pass.
 * @type {BlockList}
 */
const HOTPATH = Object.freeze([
  ["PERFORMANCE-CLASSES.md", ["Simplification and doing less", "[3.2] Unbounded buffers and queues"]],
  ["MEMORY-AND-ALLOCATION.md", ["[4.10] Streaming in place of whole-payload buffering"]],
  [
    "DATABASE-AND-STORAGE.md",
    [
      "## Core discipline (include in every agent prompt for this domain)",
      "[10.1] N+1 queries",
      "[10.2] Index design",
      "[10.4] Over-fetching and pagination",
      "[10.5] Write batching and prepared statements",
      "[10.6] Transaction scope and isolation",
    ],
  ],
  [
    "NETWORK-AND-PROTOCOL.md",
    [
      "[8.1] Round trips and chatty protocols",
      "[8.5] Serialisation cost",
      "[8.6] Streaming and backpressure across the wire",
      "[8.7] Request coalescing and deduplication",
      "[8.8] Timeouts, retries and backoff",
    ],
  ],
  ["CACHING.md", ["[9.2] Cache stampede prevention", "[9.4] Invalidation and staleness"]],
  [
    "CONCURRENCY-AND-LOCKING.md",
    [
      "[6.1] Lock contention and critical-section length",
      "[6.6] Blocking the event loop or asynchronous runtime",
      "[6.7] Sequential waits that could be concurrent",
      "[6.8] Unbounded concurrency",
    ],
  ],
  [
    "DISTRIBUTED-SYSTEMS.md",
    [
      "[11.1] Backpressure and bounded queues",
      "[11.6] Coordination avoidance",
      "[11.9] Derived data and change capture",
    ],
  ],
  ["RUNTIME-AND-LANGUAGE.md", ["[12.7] Model calls in agent systems"]],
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
  threshold: 3,
  perWord: 8,
  pathWeight: 4,
  paths: 4,
  more: 4,
  moreWords: 2,
  moreBytes: 2560,
  runtimeSections: 2,
});

const MORE_FILE = "PERFORMANCE-CLASSES.md";

const SIGNAL_LINE = /^(Signals|Weak signals|Path signals|Only in): ?(.*)$/;

/** @typedef {"Signals" | "Weak signals" | "Path signals" | "Only in"} SignalLabel */

/** @param {string} line */
const terms = (line) =>
  line
    .split(", ")
    .map((t) => t.trim())
    .filter(Boolean);

/**
 * The terms of a signal line; empty when the line is not one with that label.
 * @param {string | undefined} line
 * @param {SignalLabel} label
 */
function signalTerms(line, label) {
  const match = SIGNAL_LINE.exec(line ?? "");
  return match?.[1] === label ? terms(match[2] ?? "") : [];
}

const BOLD_START = /^\*\*([^*]+)\*\*/;

/** @param {string} line */
const isBoldStart = (line) => BOLD_START.test(line);

/**
 * Converts a file-level Signals term to a regex fragment: whole-word by default, trailing `*` = prefix, leading `*` = substring.
 * `_?` between two words stands for any way to join them: `order_?by` is `orderBy`, `order_by` and `ORDER BY`.
 * @param {string} raw
 */
function signalTermToRegex(raw) {
  let t = raw;
  const sub = t.startsWith("*");
  if (sub) t = t.slice(1);
  const prefix = t.endsWith("*");
  if (prefix) t = t.slice(0, -1);
  const left = !sub && /^\w/.test(t) ? "\\b" : "";
  const right = !prefix && /\w$/.test(t) ? "\\b" : "";
  return `${left}${t.replaceAll("_?", "[\\s_.:-]{0,2}")}${right}`;
}

/**
 * Converts a Path signals term to a segment-anchored regex fragment unless already regex-anchored.
 * @param {string} raw
 */
function pathTermToRegex(raw) {
  if (/[\\^$.*+?()[\]|]/.test(raw)) return raw;
  return `(?:^|[/_.-])${raw}(?:$|[/_.-])`;
}

/** A matched statement such as `select ... from` is named in the packet by its start. */
const SHOWN_WORD_CHARS = 24;

/** Reads every **[Part.Entry] Title** across all check files in `dir`. */
function catalogueIndex(dir = __dirname) {
  const files = [...new Set(Object.values(vocab.CATALOGUE_PARTS).map((p) => p.file))];
  /** @type {Map<string, { id: string; part: number; title: string; file: string; tier: import("./lib/types").ImpactTier | null }>} */
  const map = new Map();
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    for (const [, id = "", title = ""] of text.matchAll(/\*\*\[(\d+\.\d+)\]\s+([^*]+?)\*\*/g)) {
      const part = Number(id.split(".")[0]);
      const first = map.get(id);
      if (first) throw new Error(`duplicate check entry ${id} in ${file} and ${first.file}`);
      map.set(id, { id, part, title: title.trim(), file, tier: vocab.CATALOGUE_PARTS[part]?.tier ?? null });
    }
  }
  return map;
}

/**
 * The IDs and titles of the checks that a packet does not print in full, so that a reviewer can cite any of them.
 * PERFORMANCE-CLASSES.md is in every packet that has this index.
 */
function catalogueIndexSummary(dir = __dirname) {
  const idx = catalogueIndex(dir);
  // These checks of that file are printed only when the code calls for them.
  const selected = new Set(moreChecks(dir).map((c) => /^\[(\d+\.\d+)\]/.exec(c.name)?.[1]));
  const lines = [
    "## Index of the other checks",
    "",
    "You can cite any of these IDs, also when this packet does not hold the text of the check:",
    "",
  ];
  for (const [partStr, meta] of Object.entries(vocab.CATALOGUE_PARTS)) {
    const part = Number(partStr);
    const items = [];
    for (let e = 1; e <= meta.entries; e += 1) {
      const rec = idx.get(`${part}.${e}`);
      const printed = meta.file === MORE_FILE && !selected.has(`${part}.${e}`);
      if (rec && !printed) items.push(`\`${rec.id}\` ${rec.title}`);
    }
    lines.push(`- **Part ${part} (${meta.name}):** ${items.join("; ")}`);
  }
  return lines.join("\n");
}

/**
 * One block of a check file, by name. Throws when the name is not in the file.
 * @param {string} text
 * @param {string} name
 * @param {string} file
 */
function classBlock(text, name, file) {
  const lines = text.split("\n");
  if (name.startsWith("## ")) {
    const start = lines.findIndex((l) => l.trim() === name);
    if (start < 0) throw new Error(`${file}: no section ${name}`);
    const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
    return lines
      .slice(start, end < 0 ? lines.length : end)
      .filter((l) => !SIGNAL_LINE.test(l.trim()))
      .join("\n")
      .trim();
  }
  const bold = lines.findIndex((l) => l.startsWith(`**${name}**`));
  if (bold >= 0) {
    const end = lines.findIndex((l, i) => i > bold && (isBoldStart(l) || l.startsWith("## ")));
    const block = lines
      .slice(bold, end < 0 ? lines.length : end)
      .filter((l) => !SIGNAL_LINE.test(l.trim()))
      .join("\n")
      .trim();
    return block.replace(/^(\*\*[^*]+\*\*) \(subagent_type: `[a-z]+`\)/, "$1");
  }
  const bullet = lines.find((l) => l.trim().startsWith(`- **${name}**`));
  if (bullet) return bullet.trim();
  throw new Error(`${file}: no block ${name}`);
}

/**
 * The blocks of a list, as one markdown text with a heading for each file.
 * @param {BlockList} list
 * @param {string} [dir]
 */
function render(list, dir = __dirname) {
  const out = [];
  for (const [file, names] of list) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    out.push(`### From ${file}`, "");
    for (const name of names) out.push(classBlock(text, name, file).replace(/^## /, "#### "), "");
  }
  return out.join("\n").trim();
}

/** @param {readonly string[]} list */
const pathRegex = (list) => new RegExp(`(?:${list.map(pathTermToRegex).join("|")})`, "i");

/** @param {readonly string[]} list */
const wordRegex = (list) => new RegExp(`(?:${list.map(signalTermToRegex).join("|")})`, "gi");

/**
 * The files that a section is about, from the lines under its heading.
 * @param {string[]} lines
 * @param {number} at index of the `Signals:` line
 */
function sectionPaths(lines, at) {
  const under = lines.slice(at + 1, at + 3);
  /** @param {SignalLabel} label */
  const read = (label) => under.flatMap((l) => signalTerms(l.trim(), label));
  const onlyIn = read("Only in");
  const paths = read("Path signals");
  return {
    ...(onlyIn.length ? { onlyIn: pathRegex(onlyIn) } : {}),
    ...(paths.length ? { paths: pathRegex(paths) } : {}),
  };
}

/** @type {Map<string, Map<string, CompanionPart>>} */
const companionCache = new Map();

/**
 * @param {string[]} lines
 * @param {number} i
 * @param {string} file
 * @param {string} name
 */
function blockWords(lines, i, file, name) {
  const list = signalTerms(lines[i]?.trim(), "Signals");
  if (!list.length) throw new Error(`${file}: the block ${name} has no Signals: line with words under it`);
  return list;
}

/**
 * @param {string[]} lines
 * @param {string} file
 * @returns {SignalBlock[]}
 */
function moreBlocks(lines, file) {
  const start = lines.findIndex((l) => l.startsWith("## More performance classes"));
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  const out = [];
  for (let i = start + 1; i < (end < 0 ? lines.length : end); i += 1) {
    const name = BOLD_START.exec(lines[i] ?? "")?.[1];
    if (name === undefined) continue;
    const words = blockWords(lines, i + 1, file, name);
    const stop = lines.findIndex((l, j) => j > i && (isBoldStart(l) || l.startsWith("## ")));
    const text = lines
      .slice(i, stop < 0 ? lines.length : stop)
      .filter((l) => !SIGNAL_LINE.test(l.trim()))
      .join("\n")
      .trim();
    out.push({ name, text, words });
  }
  return out;
}

/** @type {Map<string, (SignalBlock & { group: string })[]>} */
const moreCache = new Map();

function moreChecks(dir = __dirname) {
  const cached = moreCache.get(dir);
  if (cached) return cached;
  const lines = fs.readFileSync(path.join(dir, MORE_FILE), "utf8").split("\n");
  /** @type {(SignalBlock & { group: string })[]} */
  const out = [];
  /** @type {string | null} */
  let group = null;
  lines.forEach((l, i) => {
    if (isBoldStart(l) || l.startsWith("## ")) group = /^\*\*More to check: ([^*]+)\*\*/.exec(l)?.[1] ?? null;
    else if (group && l.startsWith("- **")) {
      const name = /^- \*\*([^*]+)\*\*/.exec(l)?.[1];
      if (name === undefined) throw new Error(`${MORE_FILE}: no name in ${l}`);
      out.push({ name, group, text: l.trim(), words: blockWords(lines, i + 1, MORE_FILE, name) });
    }
  });
  moreCache.set(dir, out);
  return out;
}

function companionParts(dir = __dirname) {
  const cached = companionCache.get(dir);
  if (cached) return cached;
  /** @type {Map<string, CompanionPart>} */
  const parts = new Map();
  for (const file of COMPANION_FILES) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const lines = text.split("\n");
    /** @param {SignalLabel} name */
    const optional = (name) => lines.slice(1, 5).flatMap((l) => signalTerms(l, name));
    /** @param {SignalLabel} name */
    const line = (name) => {
      const list = optional(name);
      if (!list.length) throw new Error(`${file}: no ${name}: line with terms under the title`);
      return list;
    };
    const words = wordRegex(line("Signals"));
    const weak = optional("Weak signals");
    const paths = pathRegex(line("Path signals"));
    const headings = lines.filter((l) => l.startsWith("## ")).map((l) => l.trim());
    const core = headings.find((h) => h.startsWith("## Core discipline"));
    const rules = headings.find((h) => h.startsWith("## Validation rules"));
    if (!core || !rules) throw new Error(`${file}: no Core discipline or Validation rules section`);
    const sections = headings
      .filter((h) => /performance classes\b/i.test(h) && !h.startsWith("## More performance classes"))
      .map((h) => {
        const name = h.replace(/^## /, "").replace(/ \([^)]*\)$/, "");
        const at = lines.findIndex((l) => l.trim() === h) + 1;
        const list = signalTerms(lines[at], "Signals");
        if (!list.length)
          throw new Error(`${file}: the section ${name} has no Signals: line with words under its heading`);
        return { name, text: classBlock(text, h, file), words: list, ...sectionPaths(lines, at) };
      });
    parts.set(file, {
      words,
      weak: weak.length ? wordRegex(weak) : null,
      paths,
      core: classBlock(text, core, file),
      rules: classBlock(text, rules, file),
      sections,
      more: moreBlocks(lines, file),
    });
  }
  companionCache.set(dir, parts);
  return parts;
}

/**
 * @param {string} dir
 * @param {string} file
 */
function companionPart(dir, file) {
  const part = companionParts(dir).get(file);
  if (!part) throw new Error(`${file}: not a companion file`);
  return part;
}

/**
 * @param {readonly string[]} fileList
 * @param {SourceText[]} files
 * @param {string} dir
 * @returns {FileScore[]}
 */
function scoreList(fileList, files, dir) {
  const text = files.map((f) => f.text).join("\n");
  return fileList
    .map((file, order) => {
      const { words, weak, paths } = companionPart(dir, file);
      const pathHits = Math.min(files.filter((f) => paths.test(f.path)).length, COMPANION_LIMITS.paths);
      /** @type {Map<string, number>} */
      const counts = new Map();
      /** @param {RegExp} regex */
      const tally = (regex) => {
        for (const m of text.match(regex) || []) {
          const word = m.toLowerCase().replace(/\s+/g, " ").slice(0, SHOWN_WORD_CHARS);
          counts.set(word, (counts.get(word) || 0) + 1);
        }
      };
      tally(words);
      if (weak && (counts.size || pathHits)) tally(weak);
      const top = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
      const score =
        top.reduce((n, [, c]) => n + Math.min(c, COMPANION_LIMITS.perWord), 0) + pathHits * COMPANION_LIMITS.pathWeight;
      return { file, order, score, words: top.slice(0, 3).map(([w, c]) => `${w} ${c}`), paths: pathHits };
    })
    .sort((a, b) => b.score - a.score || a.order - b.order);
}

/** What can stand between the words of one name or phrase: `JSON.stringify`, `cache-control`, `Arc::make_mut`, `ORDER BY`. */
const JOINT = /^(?:[.\-\s]|::|->|\?\.|\s{2,16})$/;

/**
 * Counts the words of the code, and the phrases of two and three words that follow each other. An identifier counts
 * once as each of its words and once as a whole: `useState` is `use`, `state`, `usestate` and the phrase `use_state`.
 * @param {SourceText[]} files
 */
function codeWords(files) {
  /** @type {Map<string, number>} */
  const words = new Map();
  /** @type {Map<string, number>} */
  const phrases = new Map();
  /**
   * @param {Map<string, number>} map
   * @param {string} key
   */
  const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const f of files) {
    const text = `${f.path}\n\n${f.text}`;
    let end = 0;
    let before = "";
    let last = "";
    for (const { 0: raw, index } of text.matchAll(/[A-Za-z0-9_]+/g)) {
      if (!JOINT.test(text.slice(end, Math.min(index, end + 20)))) before = last = "";
      end = index + raw.length;
      const parts = raw
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split("_")
        .filter(Boolean);
      for (const w of new Set(parts.length > 1 ? [parts.join(""), ...parts] : parts)) add(words, w);
      for (const part of parts) {
        if (last) add(phrases, `${last}_${part}`);
        if (before) add(phrases, `${before}_${last}_${part}`);
        before = last;
        last = part;
      }
    }
  }
  return { words, phrases };
}

/**
 * Counts how often the code uses a signal, up to `perWord`. A signal is a word (`mutex`), a phrase whose words are
 * joined by `_` (`order_by`), or the start of a word (`cache*`).
 * @param {SourceText[]} files
 */
function signalCounter(files) {
  const { words, phrases } = codeWords(files);
  /** @type {Map<string, number>} */
  const counted = new Map();
  /** @param {string} signal */
  const total = (signal) => {
    if (!signal.endsWith("*")) return (signal.includes("_") ? phrases : words).get(signal) ?? 0;
    const stem = signal.slice(0, -1);
    let n = 0;
    for (const [word, uses] of words) if (word.startsWith(stem)) n += uses;
    return n;
  };
  /** @param {string} signal */
  return (signal) => {
    const key = signal.toLowerCase();
    const known = counted.get(key);
    if (known !== undefined) return known;
    const n = Math.min(total(key), COMPANION_LIMITS.perWord);
    counted.set(key, n);
    return n;
  };
}

/**
 * How many different things of the code match the signals. `fanOut` matches both `fanout` and `fan_out`, and
 * `multi_region` also matches `region`: that is one thing, not two.
 * @param {readonly string[]} matched
 */
function distinctSignals(matched) {
  const names = [...new Set(matched.map((w) => w.replace(/[_*]/g, "")))];
  return names.filter((n) => !names.some((other) => other !== n && other.includes(n))).length;
}

/** @typedef {"unit" | "change"} PacketTarget */

/** @type {Readonly<Record<PacketTarget, string>>} */
const OPEN_FACT = {
  unit: "a candidate that one external scale, schema, or frequency fact decides is an `open` item (or conditional finding with `holds_if`)",
  change: "a step you cannot read lowers `confidence` as your instructions specify",
};

/**
 * @param {CompanionPick[]} picks
 * @param {SignalBlock[]} checks
 * @param {PacketTarget} target
 */
function renderCompanions(picks, checks, target) {
  const why = picks
    .map(
      (p) =>
        `${p.file} (score ${p.score}: ${[...p.words, ...(p.paths ? [`${p.paths} path${p.paths === 1 ? "" : "s"}`] : [])].join(", ")})`,
    )
    .join("; ");
  const chosen = [
    ...(picks.length ? [`Chosen for this ${target} from the words and paths of its files: ${why}.`] : []),
    ...(checks.length ? [`The \`More to check\` blocks of ${MORE_FILE} are chosen by their words.`] : []),
  ].join(" ");
  const out = [
    "## Companion performance classes",
    "",
    `${chosen} Apply these sections to the code they fit. They specify what to look for; the rules, five-field requirement, and output format above still decide what you report. Where a section says \`confirmed\` or \`needs_validation\`, use the output format above: ${OPEN_FACT[target]}.`,
    "",
  ];
  for (const p of picks) {
    out.push(`### From ${p.file}`, "");
    for (const block of [p.core, ...p.sections.map((s) => s.text)])
      out.push(block.replace(/^## (.*?)(?: \([^)]*\))?$/m, "#### $1"), "");
    if (p.more.length) out.push("#### More performance classes", "", ...p.more.flatMap((m) => [m.text, ""]));
    out.push(p.rules.replace(/^## (.*?)(?: \([^)]*\))?$/m, "#### $1"), "");
  }
  if (checks.length) out.push(`### From ${MORE_FILE}`, "", "#### More to check", "", ...checks.map((c) => c.text), "");
  return out.join("\n").trim();
}

/**
 * @param {SourceText[]} files
 * @param {string} [dir]
 * @param {PacketTarget} [target]
 */
function companionSection(files, dir = __dirname, target = "unit") {
  if (!OPEN_FACT[target]) throw new Error(`companionSection: unknown target ${target}`);
  const count = signalCounter(files);
  /** @param {SignalBlock} block */
  const distinct = (block) => distinctSignals(block.words.filter((w) => count(w) > 0));

  /**
   * @param {SignalBlock[]} blocks
   * @returns {UsedBlock[]}
   */
  const usedBlocks = (blocks) =>
    blocks
      .map((b, order) => ({
        ...b,
        order,
        used: distinct(b),
        score: b.words.reduce((n, w) => n + count(w), 0),
      }))
      .filter((b) => b.used >= COMPANION_LIMITS.moreWords)
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, COMPANION_LIMITS.more);

  // 1. Score domain companions (Parts 4–11, 13) separately from runtime/language (Part 12).
  const allDomain = scoreList(DOMAIN_COMPANION_FILES, files, dir);
  const above = allDomain.filter((s) => s.score >= COMPANION_LIMITS.threshold);
  /** @type {DroppedCompanion[]} */
  const dropped = [];
  const domainPicked = above.slice(0, COMPANION_LIMITS.files);
  for (const extra of above.slice(COMPANION_LIMITS.files))
    dropped.push({ file: extra.file, score: extra.score, reason: "file cap" });

  // 2. Score RUNTIME-AND-LANGUAGE.md independently so language guidance never displaces domain checks.
  const [rtScore] = scoreList([RUNTIME_FILE], files, dir);
  const runtimePicked = rtScore && rtScore.score >= COMPANION_LIMITS.threshold ? [rtScore] : [];

  /**
   * A section about certain files counts only when one of them is here. Such a section, and one that names typical
   * paths, applies on the path alone; words alone must be two different ones, because one is often a coincidence.
   * @param {SignalBlock} sec
   */
  const sectionScore = (sec) => {
    const uses = sec.words.reduce((n, w) => n + count(w), 0);
    if (!sec.onlyIn && !sec.paths) return uses;
    if (sec.onlyIn && !files.some((f) => sec.onlyIn?.test(f.path))) return 0;
    if (!sec.paths || files.some((f) => sec.paths?.test(f.path))) return uses + COMPANION_LIMITS.pathWeight;
    return distinct(sec) >= COMPANION_LIMITS.moreWords ? uses : 0;
  };

  /**
   * @param {FileScore} s
   * @param {number} maxSec
   * @returns {CompanionPick | null}
   */
  const buildPick = (s, maxSec) => {
    const part = companionPart(dir, s.file);
    const rankedAll = part.sections
      .map((sec, order) => ({ ...sec, order, score: sectionScore(sec) }))
      .filter((sec) => sec.score > 0)
      .sort((a, b) => b.score - a.score || a.order - b.order);
    const ranked = rankedAll.slice(0, maxSec);
    for (const extra of rankedAll.slice(maxSec))
      dropped.push({ file: s.file, section: extra.name, score: extra.score, reason: "section cap" });
    const [top] = ranked;
    if (!top) return null;
    const sections = ranked.map((sec) => ({ ...sec, weight: (s.score * sec.score) / top.score }));
    return { ...s, core: part.core, rules: part.rules, sections, more: usedBlocks(part.more) };
  };

  let picks = [
    ...domainPicked.map((s) => buildPick(s, COMPANION_LIMITS.sections)),
    ...runtimePicked.map((s) => buildPick(s, COMPANION_LIMITS.runtimeSections)),
  ].filter((p) => p !== null);

  let checks = usedBlocks(moreChecks(dir));
  const pool = [...picks.flatMap((p) => p.more), ...checks]
    .map((b, i) => ({ b, i }))
    .sort((x, y) => y.b.score - x.b.score || x.i - y.i);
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
    const [first, ...others] = picks.flatMap((p) => p.sections.map((sec) => ({ p, sec })));
    if (!first) break;
    const low = others.reduce((a, b) => (b.sec.weight < a.sec.weight ? b : a), first);
    dropped.push({ file: low.p.file, section: low.sec.name, score: low.sec.score, reason: "byte cap" });
    low.p.sections = low.p.sections.filter((sec) => sec !== low.sec);
    picks = picks.filter((p) => p.sections.length);
    text = draw();
  }
  /** @type {ChosenCompanion[]} */
  const chosen = picks.map((p) => ({
    file: p.file,
    score: p.score,
    words: p.words,
    sections: p.sections.map((sec) => sec.name),
    more: p.more.map((b) => b.name),
  }));
  if (checks.length) chosen.push({ file: MORE_FILE, more: checks.map((b) => b.name) });
  return { text, chosen, dropped };
}

function reviewerSection(dir = __dirname) {
  return [
    "## Performance classes",
    "",
    "These are the core performance checks always included for every unit and change (PERFORMANCE-CLASSES.md: Parts 2, 3, and 14). Apply each check that fits the code, recording all five required fields (Where, What/catalogue_id, Evidence, Expected gain, Risk) in your JSON output.",
    "",
    render(ORDINARY, dir),
    "",
    catalogueIndexSummary(dir),
  ].join("\n");
}

function candidateRules(dir = __dirname) {
  return promptTemplates.withParts(
    fs.readFileSync(path.join(dir, "unit-review", "candidate-rules.md"), "utf8").trim(),
    {},
    dir,
  );
}

function skillVersion(dir = __dirname) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(path.join(dir, "unit-review", "instructions.md")));
  h.update(candidateRules(dir));
  h.update(fs.readFileSync(path.join(dir, promptTemplates.PARTS_FILE)));
  h.update(reviewerSection(dir));
  for (const file of COMPANION_FILES) h.update(file).update(fs.readFileSync(path.join(dir, file)));
  h.update(fs.readFileSync(path.join(dir, MORE_FILE)));
  h.update(JSON.stringify(COMPANION_LIMITS));
  h.update(fs.readFileSync(path.join(dir, frameworks.FILE))).update(JSON.stringify(frameworks.FRAMEWORK_LIMITS));
  return h.digest("hex").slice(0, 12);
}

module.exports = {
  COMPANION_FILES,
  COMPANION_LIMITS,
  HOTPATH,
  candidateRules,
  catalogueIndex,
  companionParts,
  companionSection,
  moreChecks,
  render,
  reviewerSection,
  signalCounter,
  skillVersion,
};
