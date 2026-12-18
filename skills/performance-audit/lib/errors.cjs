"use strict";

/** Reads facts from a caught value, which can be anything. */

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Node.js error code, for example `ENOENT`, or "" when there is none.
 * @param {unknown} error
 */
function codeOf(error) {
  const code = error instanceof Error && "code" in error ? error.code : null;
  return typeof code === "string" ? code : "";
}

module.exports = { codeOf, messageOf };
