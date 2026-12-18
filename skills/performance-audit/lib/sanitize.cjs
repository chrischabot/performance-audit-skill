"use strict";

/** Makes text from a model or from the audited repository safe to print in Markdown, GitHub annotations and prompts. */

/** Longest field kept from a model reply, in characters. */
const FIELD_CHARS = 1200;

const UNSAFE_TEXT =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

/**
 * @param {unknown} value
 * @param {number} [max]
 */
function cleanText(value, max = FIELD_CHARS) {
  const s = String(value == null ? "" : value)
    .replace(/\r\n?/g, "\n")
    .replace(UNSAFE_TEXT, "")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
}

/** @param {unknown} text */
function singleLine(text) {
  return String(text || "")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

/**
 * The shortest code fence that the text cannot close.
 * @param {unknown} text
 */
function fenceFor(text) {
  const matches = String(text || "").match(/`{3,}/g) || [];
  const longest = matches.reduce((m, s) => Math.max(m, s.length), 2);
  return "`".repeat(longest + 1);
}

/**
 * A file of the audited repository, quoted in a prompt. The fence and the escaped markers stop its text from ending
 * the data section, after which an agent would read the rest as its instructions.
 * @param {string} text
 */
function dataBlock(text) {
  const inert = text.trim().replace(/^(\s*)(?==== ?[A-Z])/gm, "$1\\");
  const fence = fenceFor(inert);
  return `${fence}markdown\n${inert}\n${fence}`;
}

/** @param {unknown} text */
function codeSpan(text) {
  const s = singleLine(text);
  const matches = s.match(/`+/g) || [];
  const longest = matches.reduce((m, x) => Math.max(m, x.length), 0);
  const ticks = "`".repeat(longest + 1);
  const pad = s.startsWith("`") || s.endsWith("`") ? " " : "";
  return `${ticks}${pad}${s}${pad}${ticks}`;
}

/**
 * Makes text inert inside one line of Markdown. `>` stays: without `<` it starts no HTML, and call paths use `->`.
 * @param {unknown} text
 */
function escapeMd(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/(^|[\s(])@([A-Za-z0-9][A-Za-z0-9_-]*)/g, "$1`@$2`");
}

/** @param {unknown} text */
function escapeGhProp(text) {
  return String(text || "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

/** @param {unknown} text */
function escapeGhData(text) {
  return String(text || "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

module.exports = {
  FIELD_CHARS,
  cleanText,
  codeSpan,
  dataBlock,
  escapeGhData,
  escapeGhProp,
  escapeMd,
  fenceFor,
  singleLine,
};
