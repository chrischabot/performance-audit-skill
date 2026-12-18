"use strict";

/** Input reading and field checks shared by the validators of the deep six-phase audit. */

const fs = require("node:fs");
const { openWithoutFollowing } = require("./safe-open.cjs");
const { readOpen } = require("./target-files.cjs");

const FINGERPRINT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\](){}$#-]*$/;

const MAX_INPUT_BYTES = 5 * 1024 * 1024;

/**
 * @param {string} file
 * @param {{ label: string; unsafeOpen: boolean }} options
 */
function readRegularUtf8(file, { label, unsafeOpen }) {
  const fd = openWithoutFollowing(file, { label, unsafeOpen });
  try {
    const read = readOpen(fd, fs.fstatSync(fd).size, MAX_INPUT_BYTES);
    if (read.skip !== undefined) throw new Error(`${label} exceeds ${MAX_INPUT_BYTES} bytes`);
    return read.text;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
const nonEmptyStr = (value) => typeof value === "string" && /\S/.test(value);

/**
 * @param {unknown} value
 * @returns {value is string}
 */
const isFingerprint = (value) => typeof value === "string" && FINGERPRINT_RE.test(value);

module.exports = { isFingerprint, nonEmptyStr, readRegularUtf8 };
