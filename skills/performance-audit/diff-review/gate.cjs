#!/usr/bin/env node
"use strict";

/**
 * Checks the reviewer's output in diff review mode, writes reports (Markdown comment, SARIF 2.1.0,
 * GitLab Code Quality, normalised JSON, GitHub annotations), and sets the pipeline exit status.
 * Also exports shared extraction, normalisation, location-checking, and verdict-parsing helpers
 * used by unit-review/merge-units.cjs, unit-review/cross-unit.cjs, and unit-review/final-report.cjs.
 *
 * Node built-ins only.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const classes = require("../perf-classes.cjs");

const SEVERITIES = ["low", "medium", "high", "critical"];
const CONFIDENCES = ["low", "medium", "high"];
const CHANGES = ["introduced", "reopened", "amplified"];
const SCOPES = ["any", "file", "hunk"];
const EXIT_SECOND_CHECK = 3;
const EXIT_INCOMPLETE = 4;
const KNOWN_ID = /^P-[0-9a-f]{10}(-\d{1,3})?$/;
const VERDICTS = ["confirmed", "refuted", "unclear"];
const RESULT_FIELDS = Object.freeze(["findings", "verdicts", "flows", "entries", "finding_ids"]);
const CHECK_FIELDS = ["title", "severity", "confidence", "catalogue_id", "impact_tier", "change", "category", "file", "line", "function", "path", "evidence", "expected_gain", "risk", "profile_conflict"];
const CHECK_MARKER = "=== FINDINGS TO CHECK ===";
const CHANGE_MARKER = "=== CHANGE DATA ===";
const PACKET_DATA_START = /^## Performance profile$/m;
const endMarker = (marker) => marker.replace("=== ", "=== END OF ");
const PACKET_DATA_END = endMarker(CHANGE_MARKER);
const TEXT_FIELDS = ["title", "category", "function", "path", "evidence", "expected_gain", "risk", "fix"];
const LIMITS = Object.freeze({
  inputBytes: 32 * 1024 * 1024,
  findings: 30,
  findingsRead: 300,
  fieldChars: 1200,
  titleChars: 160,
  listItems: 30,
  sourceFileBytes: 8 * 1024 * 1024,
  hunkSlack: 10,
  reasonChars: 600,
  evidenceChars: 240,
  coverageFiles: 30,
  coverageRanges: 50,
});

class UsageError extends Error {}
class OutputError extends Error {}

function parseArgs(argv) {
  const opts = {
    input: null, meta: null, repo: null, failOn: "high", minConfidence: "medium", scope: "any",
    showLow: "high", markdown: null, sarif: null, codequality: null, json: null, githubAnnotations: false,
    packet: null, checkPacket: null, checkInstructions: null, verdicts: null, allowPartial: false, help: false,
  };
  const takesValue = {
    "--input": "input", "--meta": "meta", "--repo": "repo", "--fail-on": "failOn", "--min-confidence": "minConfidence",
    "--scope": "scope", "--show-low": "showLow", "--markdown": "markdown", "--sarif": "sarif", "--codequality": "codequality", "--json": "json",
    "--packet": "packet", "--check-packet": "checkPacket", "--check-instructions": "checkInstructions", "--verdicts": "verdicts",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.prototype.hasOwnProperty.call(takesValue, arg)) {
      if (i + 1 >= argv.length) throw new UsageError(`${arg} needs a value`);
      opts[takesValue[arg]] = argv[++i];
    } else if (arg === "--github-annotations") opts.githubAnnotations = true;
    else if (arg === "--allow-partial") opts.allowPartial = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (opts.help) return opts;
  if (!opts.input) throw new UsageError("--input is required");
  if (opts.failOn !== "never" && !SEVERITIES.includes(opts.failOn)) throw new UsageError(`--fail-on: one of ${SEVERITIES.join(", ")}, never`);
  if (!CONFIDENCES.includes(opts.minConfidence)) throw new UsageError(`--min-confidence: one of ${CONFIDENCES.join(", ")}`);
  if (!SCOPES.includes(opts.scope)) throw new UsageError(`--scope: one of ${SCOPES.join(", ")}`);
  if (!CONFIDENCES.includes(opts.showLow)) throw new UsageError(`--show-low: one of ${CONFIDENCES.join(", ")}`);
  if (opts.checkPacket && opts.verdicts) throw new UsageError("--check-packet and --verdicts are two steps: give one");
  if (opts.checkPacket && !opts.packet) throw new UsageError("--check-packet needs --packet");
  return opts;
}

const UNSAFE_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

function cleanText(value, max = LIMITS.fieldChars) {
  const s = String(value == null ? "" : value).replace(/\r\n?/g, "\n").replace(UNSAFE_TEXT, "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
}

function escapeMd(text) {
  return String(text || "").replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;"));
}

function tryParse(text) {
  try { return JSON.parse(text); } catch (_) { return undefined; }
}

function hasList(field) {
  return (value) => value !== null && typeof value === "object" && !Array.isArray(value) && Array.isArray(value[field]);
}

function embeddedObjects(text) {
  const found = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"' && depth > 0) inString = true;
    else if (c === "{") { if (depth === 0) start = i; depth += 1; }
    else if (c === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) found.push(text.slice(start, i + 1));
    }
  }
  return found;
}

const isCopilotEvent = (e) => e && typeof e === "object" && typeof e.type === "string" && e.type.startsWith("assistant.");
function copilotReply(events, who) {
  const msgs = events.filter((e) => e.type === "assistant.message" && e.data && typeof e.data.content === "string").map((e) => e.data.content);
  if (!msgs.length) throw new OutputError(`the ${who} stream has no assistant.message`);
  return msgs[msgs.length - 1];
}

const isOpencodeEvent = (e) => e && typeof e === "object" && (e.type === "text" || e.type === "step_finish") && e.part && typeof e.part === "object";
function opencodeReply(events, who) {
  const parts = events.filter((e) => e.type === "text" && e.part && typeof e.part.text === "string").map((e) => e.part.text);
  if (!parts.length) throw new OutputError(`the ${who} stream has no text event`);
  return parts.join("\n");
}

function whyNoObject(text, field, who) {
  if (!text) return `${who} output is empty`;
  if (/\b(cannot|can't|unable to|refuse|declin)/i.test(text.slice(0, 300))) {
    return `${who} declined the task (refusal: ${cleanText(text, 120)})`;
  }
  return `${who} output is cut off or not valid JSON with \`${field}\``;
}

function extractObject(raw, field, who) {
  const wanted = hasList(field);
  const text = String(raw || "").replace(/^\uFEFF/, "").trim();
  if (!text) throw new OutputError(whyNoObject("", field, who));
  let value = tryParse(text);
  if (value === undefined && text.includes("\n")) {
    const events = text.split("\n").map(tryParse).filter((e) => e && typeof e === "object");
    if (events.some(isCopilotEvent)) return extractObject(copilotReply(events, who), field, who);
    const result = events.filter((e) => e.type === "result").pop();
    const agyResult = events.filter((e) => e.event === "result" && e.result && typeof e.result === "object").pop();
    if (result) value = result;
    else if (agyResult) value = agyResult.result;
    else if (events.some(isOpencodeEvent)) return extractObject(opencodeReply(events, who), field, who);
  }
  if (value && typeof value === "object" && !Array.isArray(value) && isCopilotEvent(value)) return extractObject(copilotReply([value], who), field, who);
  if (value && typeof value === "object" && !Array.isArray(value) && isOpencodeEvent(value)) return extractObject(opencodeReply([value], who), field, who);
  if (value && typeof value === "object" && !Array.isArray(value) && value.event === "result" && value.result && typeof value.result === "object") value = value.result;
  if (Array.isArray(value)) value = value.filter((e) => e && e.type === "result").pop();
  const agyEnvelope = value && typeof value === "object" && !Array.isArray(value)
    && typeof value.status === "string" && ("conversation_id" in value || (!wanted(value) && ("response" in value || "error" in value)));
  if (agyEnvelope) {
    if (value.status !== "SUCCESS") throw new OutputError(`the ${who} run ended with an error (${cleanText(value.error || value.status, 80)})`);
    if (wanted(value.structured_output)) return value.structured_output;
    if (typeof value.response !== "string") throw new OutputError(`the ${who} run has no result text`);
    return extractObject(value.response, field, who);
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (value.is_error === true) throw new OutputError(`the ${who} run ended with an error (${cleanText(value.result || "unknown", 80)})`);
    if (wanted(value)) return value;
    for (const key of ["structured_output", "result", "response", "text", "output", "message", "content"]) {
      if (wanted(value[key])) return value[key];
      if (typeof value[key] === "string" && value[key].trim()) {
        try { return extractObject(value[key], field, who); } catch (_) { /* try next */ }
      }
    }
  }
  const objects = embeddedObjects(text).map(tryParse).filter(wanted);
  if (objects.length) return objects[objects.length - 1];
  throw new OutputError(whyNoObject(text, field, who));
}

function extractReview(raw) {
  return extractObject(raw, "findings", "reviewer");
}

function normaliseFinding(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OutputError("finding is not an object");
  const title = cleanText(raw.title, LIMITS.titleChars);
  const severity = String(raw.severity || "").toLowerCase().trim();
  const confidence = String(raw.confidence || "").toLowerCase().trim();
  const file = cleanText(raw.file, 400).replace(/^\.\//, "");
  const line = Number(raw.line);
  const catalogueId = cleanText(raw.catalogue_id || "", 16);
  const evidence = cleanText(raw.evidence || "", LIMITS.fieldChars);
  const expectedGain = cleanText(raw.expected_gain || "", LIMITS.fieldChars);
  const risk = cleanText(raw.risk || "", LIMITS.fieldChars);

  if (!title) throw new OutputError("finding missing title");
  if (!SEVERITIES.includes(severity)) throw new OutputError(`invalid severity "${raw.severity}"`);
  if (!CONFIDENCES.includes(confidence)) throw new OutputError(`invalid confidence "${raw.confidence}"`);
  if (!file || file.includes("..") || path.isAbsolute(file)) throw new OutputError(`invalid file "${raw.file}"`);
  if (!Number.isInteger(line) || line < 1) throw new OutputError(`invalid line "${raw.line}"`);
  if (!classes.isValidCatalogueId(catalogueId)) throw new OutputError(`invalid catalogue_id "${raw.catalogue_id}"`);
  if (!evidence) throw new OutputError("finding missing evidence");
  if (!expectedGain) throw new OutputError("finding missing expected_gain");
  if (!risk) throw new OutputError("finding missing risk");

  const inferredTier = classes.tierForCatalogueId(catalogueId);
  const impactTier = classes.IMPACT_TIERS.includes(raw.impact_tier) ? raw.impact_tier : inferredTier;

  const out = {
    title,
    severity,
    confidence,
    catalogue_id: catalogueId,
    category: cleanText(raw.category || `part-${catalogueId.split(".")[0]}`, 120).toLowerCase().replace(/[^a-z0-9._-]+/g, "-"),
    impact_tier: impactTier,
    file,
    line,
    function: cleanText(raw.function || "", 200),
    path: cleanText(raw.path || "", LIMITS.fieldChars),
    evidence,
    expected_gain: expectedGain,
    risk,
    fix: cleanText(raw.fix || "", LIMITS.fieldChars),
  };
  if (typeof raw.change === "string" && CHANGES.includes(raw.change.toLowerCase())) out.change = raw.change.toLowerCase();
  if (Array.isArray(raw.profile_refs)) {
    const refs = raw.profile_refs.map((r) => cleanText(r, 40)).filter(Boolean).slice(0, 12);
    if (refs.length) out.profile_refs = refs;
  }
  if (typeof raw.profile_conflict === "string" && raw.profile_conflict.trim()) out.profile_conflict = cleanText(raw.profile_conflict, 600);
  if (typeof raw.tracked === "string" && raw.tracked.trim()) out.tracked = cleanText(raw.tracked, 400);
  if (typeof raw.holds_if === "string" && raw.holds_if.trim()) out.holds_if = cleanText(raw.holds_if, 600);
  if (Array.isArray(raw.sources)) {
    const srcs = raw.sources.map((s) => cleanText(s, 120)).filter(Boolean).slice(0, 20);
    if (srcs.length) out.sources = srcs;
  }
  return out;
}

function normaliseReview(review) {
  if (!review || typeof review !== "object" || !Array.isArray(review.findings)) throw new OutputError("missing findings array");
  if (review.findings.length > LIMITS.findingsRead) throw new OutputError(`too many findings (${review.findings.length} > ${LIMITS.findingsRead})`);
  const findings = review.findings.map(normaliseFinding);
  const known = Array.isArray(review.known) ? [...new Set(review.known.filter((id) => typeof id === "string" && KNOWN_ID.test(id)))].slice(0, LIMITS.listItems) : [];
  const notReviewed = Array.isArray(review.not_reviewed) ? review.not_reviewed.map((s) => cleanText(s, 400)).filter(Boolean).slice(0, LIMITS.listItems) : [];
  const profileUpdates = Array.isArray(review.profile_updates) ? review.profile_updates.map((s) => cleanText(s, 400)).filter(Boolean).slice(0, LIMITS.listItems) : [];
  const notes = typeof review.notes === "string" ? cleanText(review.notes, 4000) : "";
  return { findings, known, not_reviewed: notReviewed, profile_updates: profileUpdates, notes };
}

function resolveInSources(sources, file) {
  if (!Array.isArray(sources) || !sources.length || !file) return null;
  const clean = String(file).replace(/^\.\//, "");
  for (const dir of sources) {
    if (!dir) continue;
    const base = path.basename(dir);
    const rel = clean.startsWith(`${base}/`) ? clean.slice(base.length + 1) : clean;
    if (rel.split(/[\\/]/).includes("..")) continue;
    const full = path.join(dir, rel);
    try { if (fs.statSync(full).isFile()) return full; } catch (_) { /* next */ }
  }
  return null;
}

function checkLocation(repo, finding, sources = []) {
  const file = String(finding.file || "").replace(/^\.\//, "");
  if (!file || file.includes("..") || path.isAbsolute(file)) return { status: "bad", reason: "invalid path" };
  let full = path.join(repo, file);
  let external = false;
  let stat;
  try { stat = fs.statSync(full); } catch (_) {
    const alt = resolveInSources(sources, file);
    if (!alt) return { status: "bad", reason: "file not found" };
    full = alt;
    external = true;
    stat = fs.statSync(full);
  }
  if (!stat.isFile()) return { status: "bad", reason: "not a file" };
  if (stat.size > LIMITS.sourceFileBytes) return { status: external ? "dependency" : "soft", reason: "file above size check limit" };
  const text = fs.readFileSync(full, "utf8");
  const lines = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  if (finding.line > lines) return { status: "bad", reason: `line ${finding.line} exceeds ${lines}` };
  return { status: external ? "dependency" : "ok" };
}

function checkId(index, finding) {
  const h = crypto.createHash("sha256").update(`${finding.file}\0${finding.catalogue_id}\0${finding.category}\0${finding.title}`).digest("hex").slice(0, 8);
  return `${index + 1}-${h}`;
}

function readVerdicts(raw, spec = {}) {
  const allowedVerdicts = spec.verdicts || VERDICTS;
  const extraFields = spec.fields || [];
  const allowedCosts = spec.dominantCost || null;
  let obj;
  try { obj = extractObject(raw, "verdicts", "checker"); }
  catch (err) { return { error: err.message, byId: null }; }
  const byId = new Map();
  for (const v of obj.verdicts) {
    if (!v || typeof v !== "object" || typeof v.id !== "string" || !v.id.trim()) continue;
    const verdict = String(v.verdict || "").toLowerCase().trim();
    if (!allowedVerdicts.includes(verdict)) continue;
    const severity = SEVERITIES.includes(String(v.severity || "").toLowerCase().trim()) ? String(v.severity).toLowerCase().trim() : null;
    const impactTier = classes.IMPACT_TIERS.includes(v.impact_tier) ? v.impact_tier : null;
    const rec = {
      verdict,
      ...(severity ? { severity } : {}),
      ...(impactTier ? { impact_tier: impactTier } : {}),
      reason: cleanText(v.reason || "", LIMITS.reasonChars),
      evidence: cleanText(v.evidence || "", LIMITS.evidenceChars),
    };
    for (const f of extraFields) {
      if (typeof v[f] === "string" && v[f].trim()) rec[f] = cleanText(v[f], 400);
    }
    if (allowedCosts && typeof v.dominant_cost === "string" && allowedCosts.includes(v.dominant_cost.toLowerCase().trim())) {
      rec.dominant_cost = v.dominant_cost.toLowerCase().trim();
    }
    byId.set(v.id.trim(), rec);
  }
  return { byId, error: null };
}

function inDiffScope(finding, meta, scope) {
  if (!meta || scope === "any") return true;
  const files = meta.reviewed_files || [];
  const rec = files.find((f) => f.path === finding.file);
  if (!rec) return false;
  if (scope === "file") return true;
  const ranges = rec.ranges || [];
  return ranges.some(([a, b]) => finding.line >= a - LIMITS.hunkSlack && finding.line <= b + LIMITS.hunkSlack);
}

function blocks(finding, opts, meta) {
  if (opts.failOn === "never") return false;
  if (finding.location_check && finding.location_check.status === "bad") return false;
  const effSeverity = finding.check && finding.check.severity ? finding.check.severity : finding.severity;
  if (finding.check) {
    if (finding.check.verdict === "refuted" || finding.check.verdict === "unclear") return false;
  }
  if (SEVERITIES.indexOf(effSeverity) < SEVERITIES.indexOf(opts.failOn)) return false;
  if (CONFIDENCES.indexOf(finding.confidence) < CONFIDENCES.indexOf(opts.minConfidence)) return false;
  return inDiffScope(finding, meta, opts.scope);
}

function toSarif(findings) {
  const rules = new Map();
  for (const f of findings) {
    const ruleId = `perf-${f.catalogue_id}-${f.category}`;
    if (!rules.has(ruleId)) {
      rules.set(ruleId, {
        id: ruleId,
        name: f.category,
        shortDescription: { text: `[${f.catalogue_id}] ${f.category}` },
        properties: { tags: ["performance", `catalogue-${f.catalogue_id}`, f.impact_tier] },
      });
    }
  }
  const levelOf = (s) => (s === "critical" || s === "high" ? "error" : s === "medium" ? "warning" : "note");
  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [{
      tool: { driver: { name: "performance-audit", informationUri: "https://github.com/chrischabot/performance-audit-skill", rules: [...rules.values()] } },
      results: findings.filter((f) => !f.location_check || f.location_check.status !== "bad").map((f) => ({
        ruleId: `perf-${f.catalogue_id}-${f.category}`,
        level: levelOf(f.check && f.check.severity ? f.check.severity : f.severity),
        message: { text: `${f.title}\nWhere: ${f.file}:${f.line}${f.function ? ` (${f.function})` : ""}\nWhat: [${f.catalogue_id}] ${f.category} (${f.impact_tier})\nEvidence: ${f.evidence}\nExpected gain: ${f.expected_gain}\nRisk: ${f.risk}${f.fix ? `\nFix: ${f.fix}` : ""}` },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }],
      })),
    }],
  };
}

function toCodeQuality(findings) {
  const sevMap = { critical: "blocker", high: "critical", medium: "major", low: "minor" };
  return findings.filter((f) => !f.location_check || f.location_check.status !== "bad").map((f) => {
    const sev = f.check && f.check.severity ? f.check.severity : f.severity;
    return {
      description: `[${f.catalogue_id}] ${f.title} — ${f.expected_gain}`,
      check_name: `performance-audit/${f.catalogue_id}/${f.category}`,
      fingerprint: crypto.createHash("sha256").update(`${f.file}:${f.line}:${f.catalogue_id}:${f.title}`).digest("hex").slice(0, 32),
      severity: sevMap[sev] || "minor",
      location: { path: f.file, lines: { begin: f.line } },
    };
  });
}

function renderMarkdown(result, opts) {
  const lines = ["# Performance diff review", ""];
  if (result.error) {
    lines.push(`**Status:** Not completed (${escapeMd(result.error)})`, "");
    return `${lines.join("\n")}\n`;
  }
  const status = result.blocking.length ? `FAIL (${result.blocking.length} blocking)` : result.partial && !opts.allowPartial ? "INCOMPLETE (diff truncated)" : "PASS";
  lines.push(`**Status:** ${status} | **Findings:** ${result.shown.length}${result.hidden.length ? ` (+${result.hidden.length} hidden low-confidence low)` : ""}`, "");
  if (result.partial) {
    lines.push(`> Partial coverage: ${result.meta.coverage.omitted_files.length} changed file(s) exceeded diff budget.`, "");
  }
  if (!result.shown.length) {
    lines.push("No material performance regressions found in this change.", "");
  } else {
    for (const f of result.shown) {
      const sev = f.check && f.check.severity ? f.check.severity : f.severity;
      const badge = result.blocking.includes(f) ? "BLOCKING" : f.check && f.check.verdict === "refuted" ? "REFUTED" : "NOTE";
      lines.push(`### [${badge}] (${sev.toUpperCase()} / ${f.impact_tier}) [${f.catalogue_id}] ${escapeMd(f.title)}`);
      lines.push(`- **Where:** \`${f.file}:${f.line}\`${f.function ? ` (\`${escapeMd(f.function)}\`)` : ""}${f.change ? ` (${f.change})` : ""}`);
      lines.push(`- **What:** Catalogue \`${f.catalogue_id}\` (\`${f.category}\`) — confidence \`${f.confidence}\``);
      if (f.path) lines.push(`- **Path:** ${escapeMd(f.path)}`);
      lines.push(`- **Evidence:** ${escapeMd(f.evidence)}`);
      lines.push(`- **Expected gain:** ${escapeMd(f.expected_gain)}`);
      lines.push(`- **Risk:** ${escapeMd(f.risk)}`);
      if (f.fix) lines.push(`- **Fix:** ${escapeMd(f.fix)}`);
      if (f.check) lines.push(`- **Second check:** \`${f.check.verdict}\` — ${escapeMd(f.check.reason)}${f.check.evidence ? ` (\`${f.check.evidence}\`)` : ""}`);
      lines.push("");
    }
  }
  if (result.known.length) lines.push(`Known baseline findings unchanged: ${result.known.join(", ")}`, "");
  if (result.profile_updates.length) {
    lines.push("## Suggested PERFORMANCE-PROFILE.md updates", "");
    for (const u of result.profile_updates) lines.push(`- ${escapeMd(u)}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

function renderCheckPacket(instructions, packetText, blocking) {
  const rows = blocking.map((f) => ({ id: f.check_id, ...Object.fromEntries(CHECK_FIELDS.filter((k) => f[k] !== undefined && f[k] !== "").map((k) => [k, f[k]])) }));
  const start = PACKET_DATA_START.exec(packetText);
  const context = start ? packetText.slice(start.index) : packetText;
  const filled = classes.withParts(instructions.trim(), { MARKER: CHECK_MARKER }, path.join(__dirname, ".."));
  return `${filled}\n\n${CHECK_MARKER}\n\n${JSON.stringify(rows, null, 1)}\n\n${context.trim()}\n\n${endMarker(CHECK_MARKER)}\n\nCheck the blocking findings now. Reply with the JSON object only.\n`;
}

function writeOut(file, content) {
  if (!file) return;
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function removeIfExists(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (_) { /* ignore */ }
}

function run(opts) {
  let meta = null;
  if (opts.meta) {
    try { meta = JSON.parse(fs.readFileSync(opts.meta, "utf8")); }
    catch (e) { throw new UsageError(`cannot read --meta ${opts.meta}: ${e.message}`); }
  }
  let raw;
  try {
    const st = fs.statSync(opts.input);
    if (st.size > LIMITS.inputBytes) throw new OutputError("reviewer output exceeds size limit");
    raw = fs.readFileSync(opts.input, "utf8");
  } catch (e) {
    if (e instanceof OutputError) {
      writeOut(opts.markdown, renderMarkdown({ error: e.message }, opts));
      removeIfExists(opts.sarif); removeIfExists(opts.codequality); removeIfExists(opts.json);
      return { exit: 2, error: e.message };
    }
    throw new UsageError(`cannot read --input ${opts.input}: ${e.message}`);
  }
  let review;
  try { review = normaliseReview(extractReview(raw)); }
  catch (e) {
    if (!(e instanceof OutputError)) throw e;
    writeOut(opts.markdown, renderMarkdown({ error: e.message }, opts));
    removeIfExists(opts.sarif); removeIfExists(opts.codequality); removeIfExists(opts.json);
    return { exit: 2, error: e.message };
  }

  const allowedKnown = meta && Array.isArray(meta.known_ids) ? new Set(meta.known_ids) : null;
  const known = allowedKnown ? review.known.filter((id) => allowedKnown.has(id)) : review.known;

  const findings = review.findings.map((f, i) => {
    const copy = { ...f, check_id: checkId(i, f) };
    if (opts.repo) copy.location_check = checkLocation(opts.repo, copy);
    return copy;
  });

  let verdictsError = null;
  if (opts.verdicts) {
    const vRaw = fs.readFileSync(opts.verdicts, "utf8");
    const parsed = readVerdicts(vRaw);
    if (parsed.error) verdictsError = parsed.error;
    else {
      for (const f of findings) {
        if (parsed.byId.has(f.check_id)) f.check = parsed.byId.get(f.check_id);
      }
    }
  }

  const blocking = findings.filter((f) => blocks(f, opts, meta));
  const hidden = findings.filter((f) => f.severity === "low" && CONFIDENCES.indexOf(f.confidence) < CONFIDENCES.indexOf(opts.showLow));
  const shown = findings.filter((f) => !hidden.includes(f)).slice(0, LIMITS.findings);
  const partial = Boolean(meta && meta.coverage && Array.isArray(meta.coverage.omitted_files) && meta.coverage.omitted_files.length > 0);

  let exit = 0;
  if (opts.checkPacket && blocking.length) {
    const packetText = fs.readFileSync(opts.packet, "utf8");
    const instrFile = opts.checkInstructions || path.join(__dirname, "verify.md");
    const instrText = fs.readFileSync(instrFile, "utf8");
    writeOut(opts.checkPacket, renderCheckPacket(instrText, packetText, blocking));
    exit = blocking.some((f) => f.confidence === "high") ? 1 : EXIT_SECOND_CHECK;
  } else if (blocking.length) {
    exit = 1;
  } else if (partial && !opts.allowPartial) {
    exit = EXIT_INCOMPLETE;
  }

  const result = {
    status: exit === 0 ? "pass" : exit === EXIT_SECOND_CHECK ? "second_check" : exit === EXIT_INCOMPLETE ? "incomplete" : "fail",
    blocking_count: blocking.length,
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
  };

  writeOut(opts.markdown, renderMarkdown(result, opts));
  if (opts.sarif) writeOut(opts.sarif, `${JSON.stringify(toSarif(shown), null, 2)}\n`);
  if (opts.codequality) writeOut(opts.codequality, `${JSON.stringify(toCodeQuality(shown), null, 2)}\n`);
  if (opts.json) writeOut(opts.json, `${JSON.stringify({ status: result.status, blocking: blocking.length, findings: shown, hidden, known, not_reviewed: review.not_reviewed, profile_updates: review.profile_updates, notes: review.notes, partial }, null, 2)}\n`);
  if (opts.githubAnnotations && exit !== EXIT_SECOND_CHECK) {
    for (const f of shown) {
      if (f.location_check && f.location_check.status === "bad") continue;
      const lvl = f.severity === "critical" || f.severity === "high" ? "error" : "warning";
      process.stdout.write(`::${lvl} file=${f.file},line=${f.line}::[${f.catalogue_id}] ${f.title} (${f.expected_gain})\n`);
    }
  }
  return { exit, result };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { process.stderr.write(`gate: ${e.message}\n`); return 2; }
  if (opts.help) {
    process.stdout.write("Usage: node gate.cjs --input <file> [--meta <file>] [--repo <dir>] [--fail-on high] [--min-confidence medium] [--scope any|file|hunk] [--markdown <file>] [--sarif <file>] [--codequality <file>] [--json <file>] [--check-packet <file> --packet <file>] [--verdicts <file>]\n");
    return 0;
  }
  try {
    const out = run(opts);
    return out.exit;
  } catch (e) {
    process.stderr.write(`gate: ${e.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exit(main());

module.exports = {
  CHANGES,
  CHANGE_MARKER,
  CHECK_FIELDS,
  CHECK_MARKER,
  CONFIDENCES,
  EXIT_INCOMPLETE,
  EXIT_SECOND_CHECK,
  KNOWN_ID,
  LIMITS,
  OutputError,
  PACKET_DATA_END,
  PACKET_DATA_START,
  RESULT_FIELDS,
  SCOPES,
  SEVERITIES,
  TEXT_FIELDS,
  UsageError,
  VERDICTS,
  checkId,
  checkLocation,
  cleanText,
  endMarker,
  escapeMd,
  extractObject,
  extractReview,
  main,
  normaliseFinding,
  normaliseReview,
  parseArgs,
  readVerdicts,
  resolveInSources,
  run,
  toCodeQuality,
  toSarif,
  whyNoObject,
};
