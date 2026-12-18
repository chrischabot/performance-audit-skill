#!/usr/bin/env node
"use strict";

/**
 * Checks the reviewer's output in diff review mode, writes reports (Markdown comment, SARIF 2.1.0,
 * GitLab Code Quality, normalised JSON, GitHub annotations), and sets the pipeline exit status.
 *
 * Node built-ins only.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const agentReply = require("../lib/agent-reply.cjs");
const { cliMain, readArgs } = require("../lib/cli.cjs");
const { messageOf } = require("../lib/errors.cjs");
const { isDismissed } = require("../lib/finding-match.cjs");
const findingRules = require("../lib/finding-rules.cjs");
const promptTemplates = require("../lib/prompt-templates.cjs");
const reportFormats = require("../lib/report-formats.cjs");
const sanitize = require("../lib/sanitize.cjs");
const vocab = require("../lib/vocabulary.cjs");

/** @typedef {import("../lib/types").PacketMeta} PacketMeta */
/** @typedef {import("../lib/types").Finding & { check_id: string }} GatedFinding */
/** @typedef {ReturnType<typeof parseArgs>} GateOptions */
/**
 * @typedef {object} GateResult
 * @property {string} status
 * @property {number} blocking_count
 * @property {number} bad_locations
 * @property {number} unverified_blocking_count
 * @property {number} truncated_count
 * @property {GatedFinding[]} findings
 * @property {GatedFinding[]} shown
 * @property {GatedFinding[]} hidden
 * @property {GatedFinding[]} blocking
 * @property {string[]} known
 * @property {string[]} not_reviewed
 * @property {string[]} profile_updates
 * @property {string} notes
 * @property {boolean} partial
 * @property {PacketMeta | null} meta
 * @property {string} [verdicts_error]
 * @property {string[]} [duplicate_verdicts]
 */

const EXIT_SECOND_CHECK = 3;

const EXIT_INCOMPLETE = 4;

/** @type {readonly (keyof import("../lib/types").Finding)[]} */
const CHECK_FIELDS = [
  "title",
  "severity",
  "confidence",
  "catalogue_id",
  "impact_tier",
  "change",
  "category",
  "file",
  "line",
  "function",
  "path",
  "evidence",
  "expected_gain",
  "risk",
  "holds_if",
  "profile_conflict",
];

const PACKET_DATA_START = /^## Performance profile$/m;

const LIMITS = Object.freeze({
  inputBytes: 32 * 1024 * 1024,
  findings: 30,
  hunkSlack: 10,
});

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const args = readArgs(argv, {
    values: [
      "--input",
      "--meta",
      "--repo",
      "--fail-on",
      "--min-confidence",
      "--scope",
      "--show-low",
      "--markdown",
      "--sarif",
      "--codequality",
      "--json",
      "--packet",
      "--check-packet",
      "--check-instructions",
      "--verdicts",
    ],
    flags: ["--github-annotations", "--allow-partial"],
  });
  const opts = {
    input: args.required("--input"),
    meta: args.value("--meta"),
    repo: args.value("--repo"),
    failOn: args.choice("--fail-on", [...vocab.SEVERITIES, "never"], "high"),
    minConfidence: args.choice("--min-confidence", vocab.CONFIDENCES, "medium"),
    scope: args.choice("--scope", ["any", "file", "hunk"], "any"),
    showLow: args.choice("--show-low", vocab.CONFIDENCES, "high"),
    markdown: args.value("--markdown"),
    sarif: args.value("--sarif"),
    codequality: args.value("--codequality"),
    json: args.value("--json"),
    githubAnnotations: args.flag("--github-annotations"),
    packet: args.value("--packet"),
    checkPacket: args.value("--check-packet"),
    checkInstructions: args.value("--check-instructions"),
    verdicts: args.value("--verdicts"),
    allowPartial: args.flag("--allow-partial"),
  };
  if (opts.checkPacket && opts.verdicts) throw new Error("--check-packet and --verdicts are two steps: give one");
  if (opts.checkPacket && !opts.packet) throw new Error("--check-packet needs --packet");
  return opts;
}

/**
 * @param {number} index
 * @param {import("../lib/types").Finding} finding
 */
function checkId(index, finding) {
  const h = crypto
    .createHash("sha256")
    .update(`${finding.file}\0${finding.catalogue_id}\0${finding.category}\0${finding.title}`)
    .digest("hex")
    .slice(0, 8);
  return `${index + 1}-${h}`;
}

/**
 * @param {GatedFinding} finding
 * @param {PacketMeta | null} meta
 * @param {GateOptions["scope"]} scope
 */
function inDiffScope(finding, meta, scope) {
  if (!meta || scope === "any") return true;
  const rec = meta.reviewed_files?.find((f) => f.path === finding.file);
  if (!rec) return false;
  if (scope === "file") return true;
  return (rec.ranges || []).some(
    ([a, b]) => finding.line >= a - LIMITS.hunkSlack && finding.line <= b + LIMITS.hunkSlack,
  );
}

/** @param {GatedFinding} finding */
const hasBadLocation = (finding) => finding.location_check?.status === "bad";

/**
 * @param {GatedFinding} finding
 * @param {GateOptions} opts
 * @param {PacketMeta | null} meta
 */
function wouldBlockIgnoringLocation(finding, opts, meta) {
  if (opts.failOn === "never") return false;
  if (isDismissed(finding) || finding.check?.verdict === "unclear") return false;
  const effSeverity = findingRules.effectiveSeverity(finding);
  if (vocab.SEVERITIES.indexOf(effSeverity) < vocab.SEVERITIES.indexOf(opts.failOn)) return false;
  if (vocab.CONFIDENCES.indexOf(finding.confidence) < vocab.CONFIDENCES.indexOf(opts.minConfidence)) return false;
  return inDiffScope(finding, meta, opts.scope);
}

/**
 * @param {GatedFinding[]} findings
 * @param {Set<GatedFinding>} blockingSet
 */
function sortFindings(findings, blockingSet) {
  return [...findings].sort((a, b) => {
    const ba = blockingSet.has(a) ? 0 : 1;
    const bb = blockingSet.has(b) ? 0 : 1;
    if (ba !== bb) return ba - bb;
    const sa =
      vocab.SEVERITIES.indexOf(findingRules.effectiveSeverity(b)) -
      vocab.SEVERITIES.indexOf(findingRules.effectiveSeverity(a));
    if (sa !== 0) return sa;
    const ta = vocab.IMPACT_TIERS.indexOf(b.impact_tier) - vocab.IMPACT_TIERS.indexOf(a.impact_tier);
    if (ta !== 0) return ta;
    const ca = vocab.CONFIDENCES.indexOf(b.confidence) - vocab.CONFIDENCES.indexOf(a.confidence);
    if (ca !== 0) return ca;
    return a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1;
  });
}

/**
 * @param {GatedFinding} f
 * @param {boolean} isBlocking
 */
function badgeOf(f, isBlocking) {
  if (f.location_check?.status === "bad") return `LOCATION UNVERIFIED: ${f.location_check.reason}`;
  if (isBlocking) return "BLOCKING";
  return f.check && isDismissed(f) ? f.check.verdict.toUpperCase() : "NOTE";
}

/**
 * @param {GatedFinding} f
 * @param {boolean} isBlocking
 */
function renderFinding(f, isBlocking) {
  const sev = findingRules.effectiveSeverity(f);
  const lines = [
    `### [${sanitize.escapeMd(badgeOf(f, isBlocking))}] (${sev.toUpperCase()} / ${f.impact_tier}) [${f.catalogue_id}] ${sanitize.escapeMd(sanitize.singleLine(f.title))}`,
    `- **Where:** ${sanitize.codeSpan(`${f.file}:${f.line}`)}${f.function ? ` (${sanitize.codeSpan(f.function)})` : ""}${f.change ? ` (${f.change})` : ""}`,
    `- **What:** Check ${sanitize.codeSpan(f.catalogue_id)} (${sanitize.codeSpan(f.category)}) — confidence ${sanitize.codeSpan(f.confidence)}`,
  ];
  if (f.path) lines.push(`- **Path:** ${sanitize.escapeMd(f.path)}`);
  lines.push(`- **Evidence:** ${sanitize.escapeMd(f.evidence)}`);
  lines.push(`- **Expected gain:** ${sanitize.escapeMd(f.expected_gain)}`);
  lines.push(`- **Risk:** ${sanitize.escapeMd(f.risk)}`);
  if (f.fix) lines.push(`- **Fix:** ${sanitize.escapeMd(f.fix)}`);
  if (f.holds_if) lines.push(`- **Holds if:** ${sanitize.escapeMd(f.holds_if)}`);
  if (f.tracked) lines.push(`- **Tracked in:** ${sanitize.escapeMd(f.tracked)}`);
  if (f.profile_conflict) lines.push(`- **Profile conflict:** ${sanitize.escapeMd(f.profile_conflict)}`);
  if (f.check)
    lines.push(
      `- **Second check:** ${sanitize.codeSpan(f.check.verdict)} — ${sanitize.escapeMd(f.check.reason)}${f.check.evidence ? ` (${sanitize.codeSpan(f.check.evidence)})` : ""}`,
    );
  lines.push("");
  return lines;
}

/**
 * @param {GateResult} result
 * @param {GateOptions} opts
 */
function renderMarkdown(result, opts) {
  const lines = ["# Performance diff review", ""];
  const status = result.blocking.length
    ? `FAIL (${result.blocking.length} blocking)`
    : result.unverified_blocking_count
      ? `INCOMPLETE (${result.unverified_blocking_count} blocking finding(s) failed location verification)`
      : result.partial && !opts.allowPartial
        ? "INCOMPLETE (diff truncated)"
        : "PASS";
  lines.push(
    `**Status:** ${status} | **Findings:** ${result.shown.length}${result.truncated_count ? ` (+${result.truncated_count} truncated over limit ${LIMITS.findings})` : ""}${result.hidden.length ? ` (+${result.hidden.length} hidden low-confidence low)` : ""}`,
    "",
  );
  if (result.verdicts_error) {
    lines.push(
      `> **Warning:** Second-check verdicts could not be loaded (${sanitize.escapeMd(result.verdicts_error)}). Blocking findings remain active.`,
      "",
    );
  }
  if (result.duplicate_verdicts?.length) {
    lines.push(
      `> **Warning:** Duplicate second-check verdict IDs ignored: ${result.duplicate_verdicts.map(sanitize.codeSpan).join(", ")}.`,
      "",
    );
  }
  if (result.meta?.context_edited || result.meta?.profile_edited) {
    const edited = [
      result.meta.context_edited ? ".performance-audit/context.md" : null,
      result.meta.profile_edited ? result.meta.profile?.path : null,
    ].filter(Boolean);
    lines.push(
      `> **Note:** This change edits ${edited.map(sanitize.codeSpan).join(" and ")}. Review used the base revision to prevent self-weakening.`,
      "",
    );
  }
  if (result.partial) {
    const omittedFiles = result.meta?.coverage?.omitted_files ?? [];
    const omittedRanges = result.meta?.coverage?.omitted_ranges ?? [];
    const parts = [];
    if (omittedFiles.length) parts.push(`${omittedFiles.length} changed file(s)`);
    if (omittedRanges.length) parts.push(`${omittedRanges.length} partial file hunk range(s)`);
    lines.push(`> **Partial coverage:** ${parts.join(" and ")} exceeded diff budget.`, "");
  }
  if (result.bad_locations) {
    lines.push(
      `> **Warning:** ${result.bad_locations} finding(s) cited a file or line that could not be verified in the repository and were marked \`LOCATION UNVERIFIED\`.`,
      "",
    );
  }
  if (!result.shown.length) lines.push("No material performance regressions found in this change.", "");
  for (const f of result.shown) lines.push(...renderFinding(f, result.blocking.includes(f)));
  if (result.known.length)
    lines.push(`Known baseline findings unchanged: ${result.known.map(sanitize.codeSpan).join(", ")}`, "");
  if (result.not_reviewed.length) {
    lines.push("## Not reviewed", "");
    for (const item of result.not_reviewed) lines.push(`- ${sanitize.escapeMd(item)}`);
    lines.push("");
  }
  if (result.profile_updates.length) {
    lines.push("## Suggested PERFORMANCE-PROFILE.md updates", "");
    for (const u of result.profile_updates) lines.push(`- ${sanitize.escapeMd(u)}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

/**
 * @param {string} instructions
 * @param {string} packetText
 * @param {GatedFinding[]} blocking
 */
function renderCheckPacket(instructions, packetText, blocking) {
  const rows = blocking.map((f) => ({
    id: f.check_id,
    ...Object.fromEntries(CHECK_FIELDS.filter((k) => f[k] !== undefined && f[k] !== "").map((k) => [k, f[k]])),
  }));
  const rowsJson = JSON.stringify(rows, null, 1);
  const fence = sanitize.fenceFor(rowsJson);
  const start = PACKET_DATA_START.exec(packetText);
  const rawContext = start ? packetText.slice(start.index) : packetText;
  const context = rawContext.replace(/\n*=== END OF CHANGE DATA ===\s*$/, "");
  const filled = promptTemplates.withParts(
    instructions.trim(),
    { MARKER: vocab.CHECK_MARKER },
    path.join(__dirname, ".."),
  );
  return `${filled}\n\n${vocab.CHECK_MARKER}\n\n${fence}json\n${rowsJson}\n${fence}\n\n${context.trim()}\n\n${vocab.endMarker(vocab.CHECK_MARKER)}\n\nCheck the blocking findings now. Reply with the JSON object only.\n`;
}

/**
 * @param {string | null} file
 * @param {string} content
 */
function writeOut(file, content) {
  if (!file) return;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

/** @param {string | null} file */
function removeIfExists(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
}

/**
 * @param {GateOptions} opts
 * @param {string} message
 */
function failOutput(opts, message) {
  writeOut(opts.markdown, `# Performance diff review\n\n**Status:** Not completed (${sanitize.escapeMd(message)})\n\n`);
  removeIfExists(opts.sarif);
  removeIfExists(opts.codequality);
  removeIfExists(opts.json);
  process.stderr.write(`gate: ${message}\n`);
  return { exit: 2, error: message };
}

/** @param {GateOptions} opts */
function run(opts) {
  /** @type {PacketMeta | null} */
  let meta = null;
  if (opts.meta) {
    try {
      meta = /** @type {PacketMeta | null} */ (JSON.parse(fs.readFileSync(opts.meta, "utf8")));
    } catch (error) {
      throw new Error(`cannot read --meta ${opts.meta}: ${messageOf(error)}`);
    }
  }
  let raw;
  try {
    const st = fs.statSync(opts.input);
    if (st.size > LIMITS.inputBytes) throw new agentReply.OutputError("reviewer output exceeds size limit");
    raw = fs.readFileSync(opts.input, "utf8");
  } catch (e) {
    const msg = e instanceof agentReply.OutputError ? e.message : `cannot read --input ${opts.input}: ${messageOf(e)}`;
    return failOutput(opts, msg);
  }
  let review;
  try {
    review = findingRules.normaliseReview(agentReply.extractReview(raw));
  } catch (e) {
    if (!(e instanceof agentReply.OutputError)) throw e;
    return failOutput(opts, e.message);
  }

  const allowedKnown = Array.isArray(meta?.known_ids) ? new Set(meta.known_ids) : null;
  const known = allowedKnown ? review.known.filter((id) => allowedKnown.has(id)) : review.known;

  const locate = opts.repo ? findingRules.locationChecker(opts.repo, meta) : null;
  const findings = review.findings.map((f, i) => {
    /** @type {GatedFinding} */
    const copy = { ...f, check_id: checkId(i, f) };
    if (locate) copy.location_check = locate(copy);
    return copy;
  });

  /** @type {string | null} */
  let verdictsError = null;
  /** @type {string[]} */
  let duplicateVerdicts = [];
  if (opts.verdicts) {
    try {
      const vRaw = fs.readFileSync(opts.verdicts, "utf8");
      const parsed = findingRules.readVerdicts(vRaw);
      if (parsed.byId === null) {
        verdictsError = parsed.error;
        process.stderr.write(`gate: warning: --verdicts ${opts.verdicts}: ${parsed.error}\n`);
      } else {
        duplicateVerdicts = parsed.duplicates;
        if (duplicateVerdicts.length) {
          process.stderr.write(`gate: warning: duplicate verdict IDs ignored: ${duplicateVerdicts.join(", ")}\n`);
        }
        for (const f of findings) {
          const check = parsed.byId.get(f.check_id);
          if (check) f.check = check;
        }
      }
    } catch (e) {
      verdictsError = `cannot read ${opts.verdicts}: ${messageOf(e)}`;
      process.stderr.write(`gate: warning: --verdicts ${verdictsError}\n`);
    }
  }

  const badLocations = findings.filter(hasBadLocation);
  const wouldBlock = findings.filter((f) => wouldBlockIgnoringLocation(f, opts, meta));
  const blocking = wouldBlock.filter((f) => !hasBadLocation(f));
  const unverifiedBlocking = wouldBlock.filter(hasBadLocation);
  const blockingSet = new Set(blocking);
  const hidden = findings.filter(
    (f) =>
      findingRules.effectiveSeverity(f) === "low" &&
      vocab.CONFIDENCES.indexOf(f.confidence) < vocab.CONFIDENCES.indexOf(opts.showLow),
  );
  const hiddenSet = new Set(hidden);
  const visibleSorted = sortFindings(
    findings.filter((f) => !hiddenSet.has(f)),
    blockingSet,
  );
  const shown = visibleSorted.slice(0, LIMITS.findings);
  const truncatedCount = Math.max(0, visibleSorted.length - shown.length);
  const partial = Boolean(meta?.coverage?.omitted_files?.length || meta?.coverage?.omitted_ranges?.length);

  let exit = 0;
  if (opts.checkPacket && opts.packet && blocking.length) {
    const packetText = fs.readFileSync(opts.packet, "utf8");
    const instrFile = opts.checkInstructions || path.join(__dirname, "verify.md");
    const instrText = fs.readFileSync(instrFile, "utf8");
    writeOut(opts.checkPacket, renderCheckPacket(instrText, packetText, blocking));
    exit = EXIT_SECOND_CHECK;
  } else if (blocking.length) {
    exit = 1;
  } else if (unverifiedBlocking.length > 0 || (partial && !opts.allowPartial)) {
    exit = EXIT_INCOMPLETE;
  }

  /** @type {GateResult} */
  const result = {
    status:
      exit === 0
        ? "pass"
        : exit === EXIT_SECOND_CHECK
          ? "second_check"
          : exit === EXIT_INCOMPLETE
            ? "incomplete"
            : "fail",
    blocking_count: blocking.length,
    bad_locations: badLocations.length,
    unverified_blocking_count: unverifiedBlocking.length,
    truncated_count: truncatedCount,
    findings,
    shown,
    hidden,
    blocking,
    known,
    not_reviewed: review.not_reviewed,
    profile_updates: review.profile_updates,
    notes: review.notes,
    partial,
    meta,
    ...(verdictsError ? { verdicts_error: verdictsError } : {}),
    ...(duplicateVerdicts.length ? { duplicate_verdicts: duplicateVerdicts } : {}),
  };

  writeOut(opts.markdown, renderMarkdown(result, opts));
  if (opts.sarif) writeOut(opts.sarif, `${JSON.stringify(reportFormats.toSarif(shown), null, 2)}\n`);
  if (opts.codequality) writeOut(opts.codequality, `${JSON.stringify(reportFormats.toCodeQuality(shown), null, 2)}\n`);
  if (opts.json) {
    writeOut(
      opts.json,
      `${JSON.stringify(
        {
          status: result.status,
          blocking: blocking.length,
          bad_locations: badLocations.length,
          unverified_blocking: unverifiedBlocking.length,
          truncated_count: truncatedCount,
          findings: shown,
          hidden,
          known,
          not_reviewed: review.not_reviewed,
          profile_updates: review.profile_updates,
          notes: review.notes,
          partial,
          ...(verdictsError ? { verdicts_error: verdictsError } : {}),
          ...(duplicateVerdicts.length ? { duplicate_verdicts: duplicateVerdicts } : {}),
        },
        null,
        2,
      )}\n`,
    );
  }
  if (opts.githubAnnotations && exit !== EXIT_SECOND_CHECK) {
    for (const f of shown) {
      if (!findingRules.isReportable(f)) continue;
      const sev = findingRules.effectiveSeverity(f);
      const lvl = sev === "critical" || sev === "high" ? "error" : "warning";
      const fileProp = sanitize.escapeGhProp(f.file);
      const msg = sanitize.escapeGhData(
        `[${f.catalogue_id}] ${sanitize.singleLine(f.title)} (${sanitize.singleLine(f.expected_gain)})`,
      );
      process.stdout.write(`::${lvl} file=${fileProp},line=${f.line}::${msg}\n`);
    }
  }
  return { exit, result };
}

const main = cliMain({
  name: "gate",
  usage:
    "Usage: node gate.cjs --input <file> [--meta <file>] [--repo <dir>] [--fail-on high] [--min-confidence medium] [--scope any|file|hunk] [--markdown <file>] [--sarif <file>] [--codequality <file>] [--json <file>] [--github-annotations] [--allow-partial] [--show-low high] [--check-packet <file> --packet <file> [--check-instructions <file>]] [--verdicts <file>]",
  parse: parseArgs,
  run: (opts) => run(opts).exit,
});

module.exports = {
  EXIT_INCOMPLETE,
  EXIT_SECOND_CHECK,
  LIMITS,
  checkId,
  main,
  parseArgs,
  run,
};

if (require.main === module) process.exit(main());
