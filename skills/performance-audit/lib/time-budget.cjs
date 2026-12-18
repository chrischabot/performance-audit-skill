"use strict";

/**
 * How much work fits into a time limit. The numbers come from an audit of 212 units and the fixes that followed it: one
 * agent took about 7 minutes for a prompt, and reading everything took five hours that nobody had asked for.
 */

/** Minutes of one read-only agent for one prompt. */
const AGENT_MINUTES = 7;
/** The share of an audit for the unit reviews. The checks and the passes across units need the rest. */
const REVIEW_SHARE = 0.4;
/** Minutes of an agent that edits, for one finding. Six agents side by side needed a little less. */
const FIX_MINUTES = 2;
/** Minutes at the end of Apply mode for the one build, test run and benchmark. */
const PROOF_MINUTES = 20;

/**
 * The number of units to review; null without a limit.
 * @param {number} minutes 0: no limit
 * @param {number} parallel
 */
const unitsThatFit = (minutes, parallel) =>
  minutes ? parallel * Math.max(1, Math.floor((minutes * REVIEW_SHARE) / AGENT_MINUTES)) : null;

/**
 * The time for editing, and the findings that one agent can fix in it.
 * @param {number} minutes 0: no limit
 */
function editBudget(minutes) {
  if (!minutes) return { minutes: 0, findings: Number.POSITIVE_INFINITY };
  const edit = Math.max(Math.ceil(minutes / 2), minutes - PROOF_MINUTES);
  return { minutes: edit, findings: Math.max(1, Math.floor(edit / FIX_MINUTES)) };
}

/**
 * @param {number} agents
 * @param {number} parallel
 */
const hoursOf = (agents, parallel) => Math.round(((agents * AGENT_MINUTES) / parallel / 60) * 10) / 10;

module.exports = { editBudget, hoursOf, unitsThatFit };
