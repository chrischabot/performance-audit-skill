"use strict";

/** Finds the result object in the raw output of any supported harness. */

const sanitize = require("./sanitize.cjs");

/** @typedef {import("./types").Json} Json */
/**
 * One line of a harness event stream. Only the fields that some harness uses; every one is unchecked.
 * @typedef {object} StreamEvent
 * @property {string} [type]
 * @property {string} [event]
 * @property {{ content?: unknown }} [data]
 * @property {{ text?: unknown }} [part]
 * @property {Json} [result]
 */

/**
 * @param {unknown} value
 * @returns {value is Json}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const RESULT_FIELDS = Object.freeze(["findings", "verdicts", "flows", "entries", "finding_ids"]);

class OutputError extends Error {}

/**
 * @param {string} text
 * @returns {unknown}
 */
function tryParse(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return undefined;
  }
}

/**
 * @param {string} field
 * @returns {(value: unknown) => value is Json}
 */
function hasResult(field) {
  // The result of an apply batch has no list that is always there: its `status` marks it.
  const type = field === "status" ? "string" : "object";
  return /** @type {(value: unknown) => value is Json} */ (
    (value) => isRecord(value) && typeof value[field] === type && (type === "string" || Array.isArray(value[field]))
  );
}

/** @param {string} text */
function embeddedObjects(text) {
  /** @type {string[]} */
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
    else if (c === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (c === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) found.push(text.slice(start, i + 1));
    }
  }
  return found;
}

/**
 * @param {unknown} e
 * @returns {e is StreamEvent}
 */
const isCopilotEvent = (e) => isRecord(e) && typeof e.type === "string" && e.type.startsWith("assistant.");

/**
 * @param {StreamEvent[]} events
 * @param {string} who
 */
function copilotReply(events, who) {
  const last = events
    .flatMap((e) => (e.type === "assistant.message" && typeof e.data?.content === "string" ? [e.data.content] : []))
    .pop();
  if (last === undefined) throw new OutputError(`the ${who} stream has no assistant.message`);
  return last;
}

/**
 * @param {unknown} e
 * @returns {e is StreamEvent}
 */
const isOpencodeEvent = (e) => isRecord(e) && (e.type === "text" || e.type === "step_finish") && isRecord(e.part);

/**
 * @param {StreamEvent[]} events
 * @param {string} who
 */
function opencodeReply(events, who) {
  const parts = events.flatMap((e) => (e.type === "text" && typeof e.part?.text === "string" ? [e.part.text] : []));
  if (!parts.length) throw new OutputError(`the ${who} stream has no text event`);
  return parts.join("\n");
}

const REFUSAL = /\b(cannot|can't|unable to|refuse|declin)/i;

/**
 * @param {string} text
 * @param {string} field
 * @param {string} who
 */
function whyNoObject(text, field, who) {
  if (!text) return `${who} output is empty`;
  if (REFUSAL.test(text.slice(0, 300))) {
    return `${who} declined the task (refusal: ${sanitize.cleanText(text, 120)})`;
  }
  return `${who} output is cut off or not valid JSON with \`${field}\``;
}

/**
 * @param {string} who
 * @param {unknown} cause
 */
const runError = (who, cause) => `the ${who} run ended with an error (${sanitize.cleanText(cause, 80)})`;

/**
 * The last object in `raw` that has an array under `field`. Throws OutputError when there is none.
 * @param {unknown} raw
 * @param {string} field
 * @param {string} who
 * @returns {Json}
 */
function extractObject(raw, field, who) {
  const wanted = hasResult(field);
  const text = String(raw || "")
    .replace(/^\uFEFF/, "")
    .trim();
  if (!text) throw new OutputError(whyNoObject("", field, who));
  let value = tryParse(text);
  if (value === undefined && text.includes("\n")) {
    const events = text.split("\n").map(tryParse).filter(isRecord);
    const copilot = events.filter(isCopilotEvent);
    if (copilot.length) return extractObject(copilotReply(copilot, who), field, who);
    const result = events.filter((e) => e.type === "result").pop();
    const agyResult = events.filter((e) => e.event === "result" && isRecord(e.result)).pop();
    const opencode = events.filter(isOpencodeEvent);
    if (result) value = result;
    else if (agyResult) value = agyResult.result;
    else if (opencode.length) return extractObject(opencodeReply(opencode, who), field, who);
  }
  if (isCopilotEvent(value)) return extractObject(copilotReply([value], who), field, who);
  if (isOpencodeEvent(value)) return extractObject(opencodeReply([value], who), field, who);
  if (isRecord(value) && value.event === "result" && isRecord(value.result)) value = value.result;
  if (Array.isArray(value)) value = value.filter((e) => isRecord(e) && e.type === "result").pop();
  if (isRecord(value)) {
    const agyEnvelope =
      typeof value.status === "string" &&
      ("conversation_id" in value || (!wanted(value) && ("response" in value || "error" in value)));
    if (agyEnvelope) {
      if (value.status !== "SUCCESS") throw new OutputError(runError(who, value.error || value.status));
      if (wanted(value.structured_output)) return value.structured_output;
      if (typeof value.response !== "string") throw new OutputError(`the ${who} run has no result text`);
      return extractObject(value.response, field, who);
    }
    if (value.is_error === true) throw new OutputError(runError(who, value.result || "unknown"));
    if (wanted(value)) return value;
    /** @type {unknown} */
    let inner;
    for (const key of ["structured_output", "result", "response", "text", "output", "message", "content"]) {
      inner = value[key];
      if (wanted(inner)) return inner;
      if (typeof inner !== "string" || !inner.trim()) continue;
      try {
        return extractObject(inner, field, who);
      } catch (error) {
        if (!(error instanceof OutputError)) throw error;
      }
    }
  }
  const last = embeddedObjects(text).map(tryParse).filter(wanted).pop();
  if (last) return last;
  throw new OutputError(whyNoObject(text, field, who));
}

/** @param {unknown} raw */
function extractReview(raw) {
  return extractObject(raw, "findings", "reviewer");
}

module.exports = {
  OutputError,
  RESULT_FIELDS,
  copilotReply,
  extractObject,
  extractReview,
  isCopilotEvent,
  isRecord,
  isOpencodeEvent,
  opencodeReply,
  tryParse,
  whyNoObject,
};
