"use strict";

/** The closed vocabularies every workflow shares: check IDs, impact tiers, severities, confidences, packet markers. */

// Check-file metadata (Parts 1..14, with Amdahl leverage tier).
/**
 * Part metadata of the check files, with the Amdahl leverage tier.
 * @type {Readonly<Record<number, { name: string; file: string; entries: number; tier: import("./types").ImpactTier; tierRank: number }>>}
 */
const CATALOGUE_PARTS = Object.freeze({
  1: {
    name: "Measurement and Method",
    file: "MEASUREMENT-AND-METHOD.md",
    entries: 13,
    tier: "tier-1-order-of-magnitude",
    tierRank: 1,
  },
  2: {
    name: "Algorithmic Complexity",
    file: "PERFORMANCE-CLASSES.md",
    entries: 14,
    tier: "tier-1-order-of-magnitude",
    tierRank: 1,
  },
  3: {
    name: "Data Structure Selection",
    file: "PERFORMANCE-CLASSES.md",
    entries: 12,
    tier: "tier-1-order-of-magnitude",
    tierRank: 1,
  },
  4: {
    name: "Memory and Allocation",
    file: "MEMORY-AND-ALLOCATION.md",
    entries: 15,
    tier: "tier-3-large-percent",
    tierRank: 3,
  },
  5: {
    name: "CPU and Hardware Sympathy",
    file: "CPU-AND-HARDWARE.md",
    entries: 9,
    tier: "tier-4-hot-proven-micro",
    tierRank: 4,
  },
  6: {
    name: "Concurrency and Locking",
    file: "CONCURRENCY-AND-LOCKING.md",
    entries: 15,
    tier: "tier-3-large-percent",
    tierRank: 3,
  },
  7: {
    name: "I/O and the Kernel Boundary",
    file: "IO-AND-KERNEL.md",
    entries: 13,
    tier: "tier-2-multiple",
    tierRank: 2,
  },
  8: {
    name: "Network and Protocol",
    file: "NETWORK-AND-PROTOCOL.md",
    entries: 14,
    tier: "tier-2-multiple",
    tierRank: 2,
  },
  9: { name: "Caching", file: "CACHING.md", entries: 11, tier: "tier-2-multiple", tierRank: 2 },
  10: {
    name: "Database and Storage",
    file: "DATABASE-AND-STORAGE.md",
    entries: 17,
    tier: "tier-2-multiple",
    tierRank: 2,
  },
  11: {
    name: "Distributed Systems and Data Flow",
    file: "DISTRIBUTED-SYSTEMS.md",
    entries: 12,
    tier: "tier-1-order-of-magnitude",
    tierRank: 1,
  },
  12: {
    name: "Runtime- and Language-Specific Concerns",
    file: "RUNTIME-AND-LANGUAGE.md",
    entries: 7,
    tier: "tier-3-large-percent",
    tierRank: 3,
  },
  13: {
    name: "Start-up, Build and Footprint",
    file: "STARTUP-BUILD-AND-FOOTPRINT.md",
    entries: 4,
    tier: "tier-3-large-percent",
    tierRank: 3,
  },
  14: {
    name: "Simplification and Doing Less",
    file: "PERFORMANCE-CLASSES.md",
    entries: 8,
    tier: "tier-1-order-of-magnitude",
    tierRank: 1,
  },
});

/** @type {readonly import("./types").ImpactTier[]} */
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

/**
 * Returns the canonical impact tier for a check ID like "2.2" or "10.1", or null if invalid.
 * @param {unknown} id
 * @returns {import("./types").ImpactTier | null}
 */
function tierForCatalogueId(id) {
  const m = CATALOGUE_ID_RE.exec(String(id || "").trim());
  if (!m) return null;
  const part = Number(String(id).split(".")[0]);
  const meta = CATALOGUE_PARTS[part];
  return meta ? meta.tier : null;
}

/** @param {unknown} id */
function isValidCatalogueId(id) {
  return CATALOGUE_ID_RE.test(String(id || "").trim());
}

/**
 * The checks whose defect is a failure that waits to happen, not a slow path. Closing one often makes nothing faster,
 * so a test that shows the failure before and not after proves the fix. Every other check needs a measurement.
 */
const HAZARD_CHECKS = Object.freeze(
  "2.9 3.2 4.5 4.6 4.15 6.6 6.8 6.11 6.14 7.6 8.6 8.8 9.2 9.3 9.4 9.5 9.6 10.4 10.6 10.7 10.15 11.1 11.2 11.4 11.8 11.11".split(
    " ",
  ),
);

/** Lowest first. @type {readonly import("./types").Severity[]} */
const SEVERITIES = ["low", "medium", "high", "critical"];

/** Lowest first. @type {readonly import("./types").Confidence[]} */
const CONFIDENCES = ["low", "medium", "high"];

/** @type {readonly import("./types").Change[]} */
const CHANGES = ["introduced", "reopened", "amplified"];

const KNOWN_ID = /^[PX]-[0-9a-f]{10}(-\d{1,3})?$/;

const CHECK_MARKER = "=== FINDINGS TO CHECK ===";

const CHANGE_MARKER = "=== CHANGE DATA ===";

/** @param {string} marker */
const endMarker = (marker) => marker.replace("=== ", "=== END OF ");

const PACKET_DATA_END = endMarker(CHANGE_MARKER);

/**
 * @param {unknown} value
 * @returns {value is import("./types").Severity}
 */
function isSeverity(value) {
  return SEVERITIES.some((s) => s === value);
}

/**
 * @param {unknown} value
 * @returns {value is import("./types").Confidence}
 */
function isConfidence(value) {
  return CONFIDENCES.some((c) => c === value);
}

/**
 * @param {unknown} value
 * @returns {value is import("./types").Change}
 */
function isChange(value) {
  return CHANGES.some((c) => c === value);
}

/**
 * @param {unknown} value
 * @returns {value is import("./types").ImpactTier}
 */
function isImpactTier(value) {
  return IMPACT_TIERS.some((t) => t === value);
}

module.exports = {
  isChange,
  isConfidence,
  isImpactTier,
  isSeverity,
  CATALOGUE_PARTS,
  CHANGES,
  CHANGE_MARKER,
  CHECK_MARKER,
  CONFIDENCES,
  HAZARD_CHECKS,
  IMPACT_TIERS,
  KNOWN_ID,
  PACKET_DATA_END,
  SEVERITIES,
  catalogueIdPattern,
  endMarker,
  isValidCatalogueId,
  tierForCatalogueId,
};
