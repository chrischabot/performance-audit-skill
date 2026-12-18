#!/usr/bin/env node
"use strict";

/**
 * Cross-unit orchestrator for unit review mode. One call writes the prompts of one pass:
 * - Round 1 and round 2 (`--unresolved`, `--context`)
 * - Hot-path / request-flow pass (`--hotpath-inventory`, `--hotpath-flows`)
 * - Entry-point / query-surface outlier pass (`--entry-inventory`, `--entry-groups`)
 * - Performance git-history lens (`--history`)
 * - Variant search (`--variants`)
 * - Compounding / multiplier chain pass (`--chains`)
 *
 * With `--packets` and `--replies` it merges the replies of a pass (cross-unit-merge.cjs) and runs the
 * second check on the new findings (`--check-packets`, `--verdicts`).
 *
 * Node built-ins only. Executes zero repository code.
 */

const fs = require("node:fs");
const path = require("node:path");
const agentReply = require("../lib/agent-reply.cjs");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const { messageOf } = require("../lib/errors.cjs");
const findingMatch = require("../lib/finding-match.cjs");
const promptTemplates = require("../lib/prompt-templates.cjs");
const repoFiles = require("../lib/repo-files.cjs");
const sanitize = require("../lib/sanitize.cjs");
const targetFiles = require("../lib/target-files.cjs");
const vocab = require("../lib/vocabulary.cjs");
const orgContext = require("../org-context.cjs");
const classes = require("../perf-classes.cjs");
const merge = require("./cross-unit-merge.cjs");
const repoEvidence = require("./repo-evidence.cjs");

/** @typedef {import("../lib/types").Json} Json */
/** @typedef {import("../lib/types").IdentifiedFinding} IdentifiedFinding */
/** @typedef {import("../lib/types").CrossUnitItems} CrossUnitItems */
/** @typedef {ReturnType<typeof parseArgs>} Options */
/** @typedef {ReturnType<typeof openPass>} Pass what every pass reads */
/** @typedef {{ id: string; kind: string } & Json} Item */

const DATA_MARKER = "=== CROSS-UNIT DATA ===";

const HOTPATH_MARKER = "=== HOTPATH DATA ===";

const ENTRY_MARKER = "=== ENTRY DATA ===";

const SKILL_DIR = path.join(__dirname, "..");

const MAX_HOTPATH_FLOWS = 25;

const MAX_ENTRY_GROUPS = 25;

const HISTORY_PACKETS = 3;

const HISTORY_SEEDS_PER_PACKET = 5;

const CONDITIONAL_NOTE = /\b(if|depends on|outside the unit|not confirmed|unknown|no evidence|could not read)\b/i;

const USAGE =
  "Usage: node cross-unit.cjs --report <findings.json> --plan <plan.json> --out <dir> [--repo <dir>] [--unresolved <f>] [--hotpath-inventory | --hotpath-flows <f>] [--entry-inventory | --entry-groups <dir>] [--history] [--variants [--variant-severity medium] [--max-variants 10]] [--chains]\n         [--context <dir>]... [--known <findings.json>]... [--org-context <file>] [--budget 60] [--max-items 40] [--max-bytes 60000] [--entry-units 15] [--instructions <file>]\n       node cross-unit.cjs --report <findings.json> --packets <dir> --replies <dir> --out <dir> [--repo <dir>] [--known <findings.json>]... [--check-packets <dir> | --verdicts <dir>] [--check-severity low]";

/** @param {string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: [
      "--report",
      "--plan",
      "--out",
      "--repo",
      "--budget",
      "--max-items",
      "--max-bytes",
      "--unresolved",
      "--hotpath-flows",
      "--entry-units",
      "--entry-groups",
      "--variant-severity",
      "--max-variants",
      "--check-packets",
      "--check-severity",
      "--verdicts",
      "--org-context",
      "--instructions",
      "--packets",
      "--replies",
    ],
    lists: ["--context", "--known"],
    flags: ["--hotpath-inventory", "--entry-inventory", "--variants", "--history", "--chains"],
  });
  return {
    report: args.required("--report"),
    plan: args.value("--plan"),
    out: args.required("--out"),
    repo: args.value("--repo"),
    context: args.list("--context"),
    budget: args.integer("--budget", 60),
    maxItems: args.integer("--max-items", 40),
    maxBytes: args.integer("--max-bytes", 60000),
    unresolved: args.value("--unresolved"),
    hotpathInventory: args.flag("--hotpath-inventory"),
    hotpathFlows: args.value("--hotpath-flows"),
    entryInventory: args.flag("--entry-inventory"),
    entryUnits: args.integer("--entry-units", 15),
    entryGroups: args.value("--entry-groups"),
    variants: args.flag("--variants"),
    variantSeverity: args.choice("--variant-severity", vocab.SEVERITIES, "medium"),
    maxVariants: args.integer("--max-variants", 10),
    history: args.flag("--history"),
    chains: args.flag("--chains"),
    checkPackets: args.value("--check-packets"),
    checkSeverity: args.choice("--check-severity", vocab.SEVERITIES, "low"),
    verdicts: args.value("--verdicts"),
    known: args.list("--known"),
    orgContext: args.value("--org-context"),
    instructions: args.value("--instructions"),
    packets: args.value("--packets"),
    replies: args.value("--replies"),
  };
}

/** Not `.md`: every .md file of a packet directory is a prompt for an agent. */
const INDEX_FILE = "index.txt";

/**
 * One line for each finding, under the path of its file.
 * @param {IdentifiedFinding[]} findings
 */
function indexLines(findings) {
  /** @type {Map<string, string[]>} */
  const byFile = new Map();
  for (const f of findings) {
    const line = `- \`${f.id}\` line ${f.line}, ${f.check?.severity || f.severity}, ${f.check?.verdict ?? "unchecked"}, [${f.catalogue_id}] ${sanitize.singleLine(f.title)}`;
    byFile.set(f.file, [...(byFile.get(f.file) ?? []), line]);
  }
  return [...byFile].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([file, lines]) => [`\`${file}\``, ...lines]);
}

/**
 * The known findings in the files that a packet names. The rest stays in one file beside the packets: with hundreds of
 * findings, the whole list was most of every packet.
 * @param {IdentifiedFinding[]} known
 * @param {string} text the other sections of the packet
 */
function indexFor(known, text) {
  const related = known.filter((f) => text.includes(f.file) || text.includes(path.posix.basename(f.file)));
  const others = known.length - related.length;
  return [
    "## Index of findings",
    ...(related.length ? indexLines(related) : ["No finding is known in the files that this packet names."]),
    ...(others
      ? [
          "",
          `${others} finding(s) in other files are listed in \`${INDEX_FILE}\`, in the directory of this packet. Before you report a new finding, search that file for the path of its file.`,
        ]
      : []),
  ].join("\n");
}

/** @param {Options} opts */
function openPass(opts) {
  const report = merge.readUnitReport(opts.report);
  const plan = opts.plan ? /** @type {import("../lib/types").Plan} */ (merge.readJson(opts.plan)) : null;
  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  const known = merge.knownFindings(report, [...opts.known, ...(opts.unresolved ? [opts.unresolved] : [])]);
  const acceptLinks = targetFiles.linksAccepted(plan);
  return {
    opts,
    report,
    units: plan ? plan.units : [],
    outDir,
    known,
    acceptLinks,
    org: orgContext.readContext(opts.repo, opts.orgContext, { acceptLinks }),
    scope: `## Scope\n${repoFiles.scopeText(Array.isArray(report.scope) ? report.scope : [])}`,
  };
}

/**
 * The filled-in text of a prompt file.
 * @param {Pass} pass
 * @param {string} file
 * @param {string} marker
 */
function instructionsOf(pass, file, marker) {
  const text = fs.readFileSync(path.resolve(__dirname, file), "utf8");
  return promptTemplates.withParts(text, { MARKER: marker, BUDGET: pass.opts.budget }, SKILL_DIR).trim();
}

/**
 * @param {string} prefix
 * @param {number} index
 */
const packetName = (prefix, index) => `${prefix}${String(index + 1).padStart(3, "0")}.md`;

/** @param {unknown} value */
function jsonBlock(value) {
  const json = JSON.stringify(value, null, 2);
  const fence = sanitize.fenceFor(json);
  return `${fence}json\n${json}\n${fence}`;
}

/**
 * @param {Pass} pass
 * @param {string} name
 * @param {string[]} sections the last one is the end marker; the index of findings goes before it
 */
function writePacket(pass, name, sections) {
  const end = sections.at(-1) ?? "";
  const body = sections.slice(0, -1);
  const data = body.slice(body.findIndex((s) => /^=== .+ ===$/.test(s)) + 1).join("\n\n");
  const packet = [...body, indexFor(pass.known, data), end];
  fs.writeFileSync(path.join(pass.outDir, name), `${packet.join("\n\n")}\n`, "utf8");
  return name;
}

/**
 * @param {Pass} pass
 * @param {CrossUnitItems} items
 */
function finishPass(pass, items) {
  fs.writeFileSync(path.join(pass.outDir, INDEX_FILE), `${indexLines(pass.known).join("\n")}\n`, "utf8");
  fs.writeFileSync(path.join(pass.outDir, "items.json"), `${JSON.stringify(items, null, 2)}\n`, "utf8");
  return { kind: items.kind, packets: items.packets.length };
}

/** @param {Pass["units"]} units */
const unitList = (units) => units.map((u) => `- \`${u.id}\`: ${u.files.join(", ")}`).join("\n");

/** @param {Pass} pass */
function writeHotpathInventory(pass) {
  const packet = writePacket(pass, "h000.md", [
    instructionsOf(pass, "hotpath-inventory.md", HOTPATH_MARKER),
    HOTPATH_MARKER,
    pass.scope,
    `## Units\n${unitList(pass.units)}`,
    vocab.endMarker(HOTPATH_MARKER),
  ]);
  return finishPass(pass, { kind: "hotpath-inventory", packets: [packet] });
}

/**
 * @param {Pass} pass
 * @param {string} flowsFile
 */
function writeHotpathFlows(pass, flowsFile) {
  const reply = agentReply.extractObject(fs.readFileSync(flowsFile, "utf8"), "flows", "hotpath-inventory");
  /** @type {unknown[]} */
  const all = Array.isArray(reply.flows) ? reply.flows : [];
  const flows = all.slice(0, MAX_HOTPATH_FLOWS);
  const dropped = all.length - flows.length;
  const head = [
    instructionsOf(pass, "hotpath-flow.md", HOTPATH_MARKER),
    classes.candidateRules(SKILL_DIR),
    `## Hot-path performance classes\n\n${classes.render(classes.HOTPATH, SKILL_DIR)}`,
    HOTPATH_MARKER,
  ];
  const packets = flows.map((flow, i) =>
    writePacket(pass, packetName("f", i), [
      ...head,
      `## Assigned hot path\n${jsonBlock(flow)}`,
      vocab.endMarker(HOTPATH_MARKER),
    ]),
  );
  return finishPass(pass, {
    kind: "hotpath",
    packets,
    flows: flows.length,
    flows_total: all.length,
    ...(dropped ? { flows_dropped: dropped } : {}),
  });
}

/** @param {Pass} pass */
function writeEntryInventory(pass) {
  const instructions = instructionsOf(pass, "entry-inventory.md", ENTRY_MARKER);
  /** @type {string[]} */
  const packets = [];
  for (let i = 0; i < pass.units.length; i += pass.opts.entryUnits) {
    packets.push(
      writePacket(pass, packetName("e", packets.length), [
        instructions,
        ENTRY_MARKER,
        `## Units to inventory\n${unitList(pass.units.slice(i, i + pass.opts.entryUnits))}`,
        vocab.endMarker(ENTRY_MARKER),
      ]),
    );
  }
  return finishPass(pass, { kind: "entry-inventory", packets });
}

/**
 * A field that a reviewer can write as one value or as a list.
 * @param {unknown} value
 * @returns {unknown[]}
 */
const listOf = (value) => (Array.isArray(value) ? value : value ? [value] : []);

/** @param {string} source an inventory reply, or a directory of them */
function readEntries(source) {
  const files = fs.statSync(source).isDirectory()
    ? fs
        .readdirSync(source)
        .filter((f) => /\.(json|txt|md)$/.test(f) && !/^run-agents\./.test(f))
        .sort()
        .map((f) => path.join(source, f))
    : [source];
  /** @type {Json[]} */
  const entries = [];
  /** @type {{ file: string; error: string }[]} */
  const unreadable = [];
  for (const f of files) {
    try {
      const listed = listOf(agentReply.extractObject(fs.readFileSync(f, "utf8"), "entries", "entry-inventory").entries);
      const valid = listed.filter(agentReply.isRecord);
      entries.push(...valid);
      if (valid.length < listed.length)
        unreadable.push({ file: path.basename(f), error: `${listed.length - valid.length} entries are not objects` });
    } catch (e) {
      unreadable.push({ file: path.basename(f), error: messageOf(e) });
    }
  }
  return { entries, unreadable };
}

/**
 * The peers that lack a safeguard most of the group has, or that carry a cost flag.
 * @param {Json[]} peers
 */
function findOutliers(peers) {
  /** @type {Map<unknown, number>} */
  const counts = new Map();
  for (const e of peers) for (const s of listOf(e.safeguards)) counts.set(s, (counts.get(s) ?? 0) + 1);
  const common = [...counts].filter(([, n]) => n > peers.length / 2).map(([s]) => s);
  const flagged = peers.filter(
    (e) => listOf(e.cost_flags).length > 0 || common.some((s) => !listOf(e.safeguards).includes(s)),
  );
  return { common, flagged };
}

/**
 * @param {Pass} pass
 * @param {string} source
 */
function writeEntryGroups(pass, source) {
  const { entries, unreadable } = readEntries(source);
  /** @type {Map<string, Json[]>} */
  const byKind = new Map();
  for (const e of entries) {
    const kind = String(e.kind || "other");
    const peers = byKind.get(kind);
    if (peers) peers.push(e);
    else byKind.set(kind, [e]);
  }
  const head = [
    instructionsOf(pass, "entry-group.md", ENTRY_MARKER),
    classes.candidateRules(SKILL_DIR),
    classes.reviewerSection(SKILL_DIR),
    ENTRY_MARKER,
  ];
  /** @type {string[]} */
  const packets = [];
  for (const [kind, peers] of [...byKind].slice(0, MAX_ENTRY_GROUPS)) {
    const { common, flagged } = findOutliers(peers);
    if (!flagged.length) continue;
    const group = {
      kind,
      total_peers: peers.length,
      common_safeguards: common,
      outliers_and_flagged: flagged,
      other_peers: peers.filter((p) => !flagged.includes(p)),
    };
    packets.push(
      writePacket(pass, packetName("g", packets.length), [
        ...head,
        `## Peer group\n${jsonBlock(group)}`,
        vocab.endMarker(ENTRY_MARKER),
      ]),
    );
  }
  const dropped = Math.max(0, byKind.size - MAX_ENTRY_GROUPS);
  return finishPass(pass, {
    kind: "entry",
    packets,
    groups: packets.length,
    groups_total: byKind.size,
    ...(dropped ? { groups_dropped: dropped } : {}),
    ...(unreadable.length ? { unreadable_inventories: unreadable } : {}),
    reason: packets.length ? null : "no entry-point outliers or cost flags",
  });
}

/**
 * One variant-search packet for each seed. The history lens uses the same prompt with past fixes as seeds.
 * @param {Pass} pass
 * @param {{ prefix: string; heading: string; seeds: unknown[] }} search
 */
function writeSeedPackets(pass, { prefix, heading, seeds }) {
  if (!seeds.length) return [];
  const head = [
    instructionsOf(pass, "variant.md", DATA_MARKER),
    classes.candidateRules(SKILL_DIR),
    classes.reviewerSection(SKILL_DIR),
    DATA_MARKER,
  ];
  return seeds.map((seed, i) =>
    writePacket(pass, packetName(prefix, i), [
      ...head,
      `## ${heading}\n${jsonBlock(seed)}`,
      vocab.endMarker(DATA_MARKER),
    ]),
  );
}

/** @param {Pass} pass */
function writeHistory(pass) {
  if (!pass.opts.repo) throw new Error("--history requires --repo");
  const { seeds, commits, reason } = repoEvidence.historySeeds(pass.opts.repo);
  const batches = [];
  for (let i = 0; i < seeds.length && batches.length < HISTORY_PACKETS; i += HISTORY_SEEDS_PER_PACKET)
    batches.push(seeds.slice(i, i + HISTORY_SEEDS_PER_PACKET));
  const packets = writeSeedPackets(pass, {
    prefix: "h",
    heading: "Your bottleneck (past performance fixes)",
    seeds: batches,
  });
  return finishPass(pass, { kind: "history", packets, history: { seeds: seeds.length, commits, reason } });
}

/** @param {Pass} pass */
function writeVariants(pass) {
  const { SEVERITIES } = vocab;
  const minSeverity = SEVERITIES.indexOf(pass.opts.variantSeverity);
  const seeds = pass.known
    .filter((f) =>
      f.check
        ? f.check.verdict === "confirmed" && SEVERITIES.indexOf(f.check.severity || f.severity) >= minSeverity
        : SEVERITIES.indexOf(f.severity) >= SEVERITIES.indexOf("high"),
    )
    .sort((a, b) => findingMatch.findingRank(b) - findingMatch.findingRank(a))
    .slice(0, pass.opts.maxVariants);
  const packets = writeSeedPackets(pass, { prefix: "v", heading: "Your bottleneck", seeds });
  return finishPass(pass, {
    kind: "variants",
    packets,
    reason: packets.length ? null : "no eligible confirmed findings for variant search",
  });
}

/** @param {Pass} pass */
function writeChains(pass) {
  const multipliers = pass.known.filter(findingMatch.isMultiplier);
  /** @type {string[]} */
  const packets = [];
  if (multipliers.length >= 2) {
    const text = JSON.stringify(multipliers);
    const near = pass.known.filter(
      (f) => f.check?.verdict === "confirmed" && text.includes(path.posix.basename(f.file)),
    );
    packets.push(
      writePacket(pass, "c001.md", [
        instructionsOf(pass, "chain.md", DATA_MARKER),
        DATA_MARKER,
        `## Multipliers\n${jsonBlock(multipliers)}`,
        `## Confirmed findings in the files of the multipliers\n${jsonBlock(near.map(({ id, title, file, line, function: name, path: steps, expected_gain: gain }) => ({ id, title, file, line, function: name, path: steps, expected_gain: gain })))}`,
        vocab.endMarker(DATA_MARKER),
      ]),
    );
  }
  return finishPass(pass, {
    kind: "chains",
    packets,
    multipliers: multipliers.length,
    reason: packets.length ? null : "fewer than 2 multiplier findings",
  });
}

/**
 * Whether a fact elsewhere in the repository can still change a finding: the second check could not decide it, it
 * depends on a condition, or its reviewer inferred a step and nobody confirmed it.
 * @param {IdentifiedFinding} f
 */
const isUndecided = (f) =>
  !findingMatch.isDismissed(f) &&
  (f.check?.verdict === "unclear" ||
    Boolean(f.holds_if) ||
    (f.check?.verdict !== "confirmed" && f.confidence !== "high"));

/**
 * What round 1 asks: leads, open conditions, uncertain findings, stated budgets and conditional notes.
 * @param {Pass} pass
 */
function roundOneItems({ opts, report, acceptLinks }) {
  /**
   * @param {string} prefix
   * @param {number} i
   */
  const numbered = (prefix, i) => `${prefix}-${String(i + 1).padStart(3, "0")}`;
  const invariants = opts.repo ? repoEvidence.statedInvariants(opts.repo, { acceptLinks }) : [];
  /** @type {Item[]} */
  const items = [
    ...(report.leads || []).map((lead, i) => ({ id: numbered("L", i), kind: "lead", ...lead })),
    ...(report.open || []).map((open, i) => ({ id: numbered("O", i), kind: "open", ...open })),
    ...(report.findings || []).filter(isUndecided).map((f) => ({
      id: f.id,
      kind: "finding",
      file: f.file,
      line: f.line,
      title: f.title,
      catalogue_id: f.catalogue_id,
      evidence: f.evidence,
      path: f.path,
      ...(f.holds_if ? { holds_if: f.holds_if } : {}),
      ...(f.check ? { second_check: { verdict: f.check.verdict, reason: f.check.reason } } : {}),
    })),
    ...invariants.map((invariant) => ({ ...invariant, kind: "invariant" })),
    ...(report.notes || [])
      .filter((n) => CONDITIONAL_NOTE.test(n.text))
      .map((n) => ({ id: `N-${n.unit}`, kind: "note", unit: n.unit, text: n.text })),
  ];
  return { items, invariants: invariants.length };
}

/**
 * What round 2 asks: the items that an earlier round left unresolved.
 * @param {string} file
 */
function roundTwoItems(file) {
  /** @type {Item[]} */
  const items = (merge.readCrossUnitReport(file).resolutions || [])
    .filter((r) => r.verdict === "unresolved")
    .map((r) => ({ id: r.id, kind: "unresolved", earlier_round: r }));
  return { items, invariants: 0 };
}

/**
 * Splits items by count and by size. An item above `maxBytes` gets a packet of its own.
 * @param {Item[]} items
 * @param {{ maxItems: number; maxBytes: number }} limits
 */
function batchItems(items, { maxItems, maxBytes }) {
  /** @type {Item[][]} */
  const batches = [];
  /** @type {Item[]} */
  let batch = [];
  let bytes = 0;
  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item, null, 2)) + 4;
    if (batch.length && (batch.length >= maxItems || bytes + itemBytes > maxBytes)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += itemBytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** @param {Pass} pass */
function writeRound(pass) {
  const { opts } = pass;
  const { items, invariants } = opts.unresolved ? roundTwoItems(opts.unresolved) : roundOneItems(pass);
  const context = opts.context.map((d) => ({ name: path.basename(path.resolve(d)), dir: path.resolve(d) }));
  const instructions = instructionsOf(
    pass,
    opts.instructions ? path.resolve(opts.instructions) : "cross-unit.md",
    DATA_MARKER,
  );
  const packets = batchItems(items, opts).map((batch, i) => {
    const text = JSON.stringify(batch, null, 2);
    const org = orgContext.contextSection([{ path: "items.json", text }], pass.org, "prompt");
    return writePacket(pass, packetName("x", i), [
      instructions,
      classes.candidateRules(SKILL_DIR),
      DATA_MARKER,
      ...(org.text ? [org.text] : []),
      ...(context.length
        ? [["## Context repositories", ...context.map((c) => `- \`${c.name}\`: \`${c.dir}\``)].join("\n")]
        : []),
      pass.scope,
      `## Items of this packet (${batch.length})\n${jsonBlock(batch)}`,
      vocab.endMarker(DATA_MARKER),
    ]);
  });
  return finishPass(pass, {
    kind: opts.unresolved ? "round2" : "round1",
    packets,
    items: items.length,
    invariants,
    context,
    reason: packets.length ? null : "no cross-unit items to resolve",
  });
}

/** @param {Options} opts */
function writePackets(opts) {
  const pass = openPass(opts);
  if (opts.hotpathInventory) return writeHotpathInventory(pass);
  if (opts.hotpathFlows) return writeHotpathFlows(pass, opts.hotpathFlows);
  if (opts.entryInventory) return writeEntryInventory(pass);
  if (opts.entryGroups) return writeEntryGroups(pass, opts.entryGroups);
  if (opts.history) return writeHistory(pass);
  if (opts.variants) return writeVariants(pass);
  if (opts.chains) return writeChains(pass);
  return writeRound(pass);
}

/** @param {Options} opts */
function run(opts) {
  if (opts.packets && opts.replies) {
    const { data, exit } = merge.mergeReplies(opts);
    process.stdout.write(
      `cross-unit (${data.kind}): ${data.findings.length} new findings, ${data.summary.unresolved} unresolved\n`,
    );
    if (data.findings.length && !opts.verdicts && !opts.checkPackets)
      process.stdout.write(
        "next: run second check on these new findings (--check-packets <dir> --check-severity low)\n",
      );
    return exit;
  }
  const { kind, packets } = writePackets(opts);
  process.stdout.write(`cross-unit (${kind}): wrote ${packets} prompt(s) to ${path.resolve(opts.out)}\n`);
  return 0;
}

const main = cliMain({ name: "cross-unit", usage: USAGE, parse: parseArgs, run });

module.exports = { main, mergeReplies: merge.mergeReplies, parseArgs, writePackets };

if (require.main === module) process.exit(main());
