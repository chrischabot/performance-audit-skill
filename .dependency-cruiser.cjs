"use strict";

const SKILL = "^skills/performance-audit";

/** @type {import("dependency-cruiser").IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-cycles",
      comment: "A cycle gives one module an empty object at load time. Move the shared part to lib/.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "lib-is-the-bottom",
      comment: "lib/ holds what every workflow shares, so it may not know about any workflow.",
      severity: "error",
      from: { path: `${SKILL}/lib/` },
      to: { path: `${SKILL}/`, pathNot: `${SKILL}/lib/` },
    },
    {
      name: "selection-below-workflows",
      comment: "The check, framework and context selectors serve every workflow and may use only lib/ and each other.",
      severity: "error",
      from: { path: `${SKILL}/(perf-classes|framework-defaults|org-context|validate-[a-z-]+)\\.cjs$` },
      to: { path: `${SKILL}/(advise\\.cjs|diff-review/|unit-review/|apply/|delegate/)` },
    },
    {
      name: "workflows-are-independent",
      comment: "A workflow that needs something from another one moves it to lib/. Only advise.cjs sees several.",
      severity: "error",
      from: { path: `${SKILL}/(diff-review|unit-review|apply|delegate)/` },
      to: { path: `${SKILL}/(advise\\.cjs|(diff-review|unit-review|apply|delegate)/)`, pathNot: `${SKILL}/$1/` },
    },
    {
      name: "shipped-code-stays-in-skills",
      comment: "Users copy skills/performance-audit alone: nothing outside it exists for them.",
      severity: "error",
      from: { path: "^skills/" },
      to: { pathNot: "^skills/", dependencyTypesNot: ["core"] },
    },
    {
      name: "no-orphans",
      comment: "Nothing requires this module and it is not a script: delete it or use it.",
      severity: "error",
      from: { orphan: true, pathNot: ["\\.d\\.ts$", "\\.test\\.cjs$"] },
      to: {},
    },
  ],
  options: { doNotFollow: { path: "node_modules" }, exclude: { path: "^tests/lint/fixtures" } },
};
