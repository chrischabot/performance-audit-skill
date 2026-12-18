#!/usr/bin/env node
"use strict";

/**
 * Drives every workflow of the skill end to end on evals/cases/shop-api, as a user's agent would, and keeps what each
 * step produced. The scripts, git, the fix and its benchmark are real; only the model is replaced, by
 * tests/fixtures/stub-reviewer.cjs.
 *
 * Usage: node scripts/verify-app.cjs [--out <dir>]   (default: a new directory under the system temp directory)
 */

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { cliMain, readArgs } = require("../skills/performance-audit/lib/cli.cjs");

const ROOT = path.resolve(__dirname, "..");
const SKILL = path.join(ROOT, "skills/performance-audit");
const STUB = path.join(ROOT, "tests/fixtures/stub-reviewer.cjs");

/** @typedef {{ name: string; command: string; status: number | null; output: string }} Step */

/** @param {string} out */
function journey(out) {
  const repo = path.join(out, "repo");
  /** @type {Step[]} */
  const steps = [];
  /**
   * Runs one script of the skill and stops the journey when its exit status is not the documented one.
   * @param {string} name
   * @param {string} script
   * @param {string[]} args
   * @param {number} [expected]
   */
  const step = (name, script, args, expected = 0) => {
    const res = spawnSync(process.execPath, [path.join(SKILL, script), ...args], { encoding: "utf8" });
    const command = `node ${script} ${args.join(" ")}`;
    steps.push({ name, command, status: res.status, output: res.stdout });
    if (res.status !== expected)
      throw new Error(
        `${name}: expected exit status ${expected}, got ${res.status}\n$ ${command}\n${res.stdout}${res.stderr}`,
      );
    return res.stdout;
  };
  /** @param {string[]} args */
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  /** @param {string} name @param {string} packets @param {string} replies @param {string} marker */
  const review = (name, packets, replies, marker) =>
    step(name, "delegate/run-agents.cjs", [
      ...["--harness", "command", "--command", `"${process.execPath}" "${STUB}" {prompt_file}`],
      ...["--packets", packets, "--replies", replies, "--repo", repo, "--marker", marker, "--yes"],
    ]);

  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(path.join(ROOT, "evals/cases/shop-api/repo"), repo, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "journey");
  git("config", "user.email", "journey@example.test");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-qm", "import");

  // Full audit: plan, review, second check, cross-unit passes, final report.
  const audit = path.join(out, "audit");
  const at = (/** @type {string} */ rel) => path.join(audit, rel);
  fs.writeFileSync(path.join(out, "advice.txt"), step("advise", "advise.cjs", ["--repo", repo, "--request", "apply"]));
  step("plan units", "unit-review/plan-units.cjs", ["--repo", repo, "--out", at("plan"), "--max-files", "4"]);
  review("review units", at("plan/packets"), at("unit"), "=== REVIEW DATA ===");
  const merge = ["--plan", at("plan/plan.json"), "--results", at("unit"), "--out", at("report"), "--repo", repo];
  step("merge", "unit-review/merge-units.cjs", [...merge, "--check-packets", at("check")]);
  review("second check", at("check"), at("verdicts"), "=== FINDINGS TO CHECK ===");
  step("merge verdicts", "unit-review/merge-units.cjs", [
    ...merge,
    "--verdicts",
    at("verdicts"),
    "--sarif",
    at("report/audit.sarif"),
  ]);
  const cross = ["--report", at("report/findings.json"), "--plan", at("plan/plan.json"), "--repo", repo];
  for (const [pass, flags] of /** @type {const} */ ([
    ["round1", []],
    ["variants", ["--variants"]],
  ])) {
    step(`${pass} packets`, "unit-review/cross-unit.cjs", [...cross, ...flags, "--out", at(`${pass}/packets`)]);
    review(`${pass} review`, at(`${pass}/packets`), at(`${pass}/replies`), "=== CROSS-UNIT DATA ===");
    const replies = ["--packets", at(`${pass}/packets`), "--replies", at(`${pass}/replies`), "--out", at(pass)];
    step(`${pass} merge`, "unit-review/cross-unit.cjs", [...cross, ...replies]);
  }
  step("final report", "unit-review/final-report.cjs", ["--out", audit, "--repo", repo]);

  // Diff review: a change that adds a second query for each order must be blocked.
  const diff = path.join(out, "diff");
  const orders = path.join(repo, "src/orders.js");
  const original = fs.readFileSync(orders, "utf8");
  fs.writeFileSync(
    orders,
    original.replace(
      "    result.push(",
      '    order.refunds = await db.query("SELECT id FROM refunds WHERE order_id = $1", [order.id]);\n    result.push(',
    ),
  );
  const meta = path.join(diff, "meta.json");
  const packets = path.join(diff, "packets");
  const change = ["--base", "HEAD", "--head", "WORKTREE", "--baseline", at("baseline.json")];
  step("diff packet", "diff-review/build-packet.cjs", [
    "--repo",
    repo,
    ...change,
    "--out",
    path.join(packets, "d001.md"),
    "--meta",
    meta,
  ]);
  review("diff review", packets, path.join(diff, "replies"), "=== CHANGE DATA ===");
  const reports = ["--markdown", path.join(diff, "comment.md"), "--sarif", path.join(diff, "review.sarif")];
  step(
    "diff gate",
    "diff-review/gate.cjs",
    ["--input", path.join(diff, "replies/d001.txt"), "--meta", meta, "--repo", repo, ...reports],
    1,
  );
  fs.writeFileSync(orders, original);

  // Apply: keep one measured fix, revert one that did not work, defer one.
  const apply = path.join(out, "apply");
  const planFile = path.join(apply, "apply-plan.json");
  step("apply plan", "apply/plan-apply.cjs", ["--findings", at("final.json"), "--repo", repo, "--out", apply]);
  /** @type {import("../skills/performance-audit/lib/types").ApplyPlan} */
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  /** @param {string} batch @param {string} action */
  const snapshot = (batch, action) =>
    step(`${batch} ${action}`, "apply/snapshot.cjs", [
      "--plan",
      planFile,
      "--batch",
      batch,
      "--repo",
      repo,
      "--action",
      action,
    ]);
  const [first, second, third] = plan.batches;
  if (!first || !second || !third) throw new Error(`expected 3 batches, planned ${plan.batches.length}`);
  /** @param {typeof first} batch @param {object} result */
  const record = ({ batch_id, finding_ids, catalogue_ids }, result) =>
    fs.writeFileSync(
      path.join(apply, "results", `${batch_id}.json`),
      JSON.stringify({ plan_id: plan.plan_id, batch_id, finding_ids, catalogue_ids, ...result }, null, 2),
    );

  snapshot(first.batch_id, "save");
  const before = timeDedupe(repo);
  fs.writeFileSync(path.join(repo, "src/catalog.js"), FIXED_CATALOG);
  const after = timeDedupe(repo);
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(repo, "test/catalog.test.js"), CATALOG_TEST);
  const tested = spawnSync(process.execPath, ["--test", "test/catalog.test.js"], {
    cwd: repo,
    env: withoutTestRunner(),
  });
  snapshot(first.batch_id, "patch");
  record(first, {
    status: "kept",
    proof: "benchmark",
    files_modified: ["src/catalog.js", "test/catalog.test.js"],
    measurement: {
      command: "node -e <time dedupeRows on 20,000 distinct rows>",
      metric: "dedupe time",
      unit: "ms",
      direction: "lower_is_better",
      input_scale: "20,000 distinct rows",
      before,
      after,
    },
    correctness: { commands: ["node --test test/catalog.test.js"], passed: tested.status === 0 },
    regression_guard: { added: true, location: "test/catalog.test.js", description: "order and first-wins behaviour" },
    reason: "Linear instead of quadratic",
  });

  snapshot(second.batch_id, "save");
  fs.appendFileSync(orders, "// an attempt that did not work\n");
  fs.appendFileSync(path.join(repo, "test/catalog.test.js"), "// and a change to a file of the kept batch\n");
  fs.writeFileSync(path.join(repo, "scratch.js"), "");
  snapshot(second.batch_id, "restore");
  record(second, { status: "reverted", reason: "The join returned items in another order" });
  record(third, { status: "deferred", reason: "The owner has to choose the cache size" });
  step("apply report", "apply/record-apply.cjs", [
    "--plan",
    planFile,
    "--results",
    path.join(apply, "results"),
    "--out",
    apply,
    "--repo",
    repo,
  ]);

  const changed = git("status", "--porcelain", "--untracked-files=all").trimEnd().split("\n").sort();
  if (changed.join() !== " M src/catalog.js,?? test/catalog.test.js")
    throw new Error(`only the kept batch may leave changes, found: ${changed.join(", ")}`);
  git("apply", "-R", "--check", path.join(apply, "patches", `${first.batch_id}.patch`));
  fs.writeFileSync(path.join(out, "journey.json"), `${JSON.stringify(steps, null, 2)}\n`);
  return steps;
}

const FIXED_CATALOG = `"use strict";

const normalise = (sku) => sku.trim().toUpperCase();

function dedupeRows(rows) {
  const unique = new Map();
  for (const row of rows) {
    const sku = normalise(row.sku);
    if (!unique.has(sku)) unique.set(sku, { ...row, sku });
  }
  return [...unique.values()];
}

module.exports = { dedupeRows };
`;
const CATALOG_TEST = `"use strict";
const { it } = require("node:test");
const assert = require("node:assert/strict");
const { dedupeRows } = require("../src/catalog");
it("keeps the first row of each SKU, in order", () => {
  const rows = [{ sku: "b", n: 1 }, { sku: " B ", n: 2 }, { sku: "a", n: 3 }];
  assert.deepEqual(dedupeRows(rows), [{ sku: "B", n: 1 }, { sku: "A", n: 3 }]);
});
`;

/** A test runner that started this process must not take over the test run of the fixture. */
function withoutTestRunner() {
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  return env;
}

/** @param {string} repo */
function timeDedupe(repo) {
  const script = `
    const { dedupeRows } = require("./src/catalog");
    const rows = Array.from({ length: 20000 }, (_, i) => ({ sku: "sku-" + i }));
    const samples = [];
    for (let i = 0; i < 6; i += 1) {
      const start = process.hrtime.bigint();
      dedupeRows(rows);
      samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    console.log(JSON.stringify(samples.slice(1)));`;
  /** @type {number[]} */
  const samples = JSON.parse(execFileSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8" }));
  return samples;
}

const main = cliMain({
  name: "verify-app",
  usage: "Usage: node scripts/verify-app.cjs [--out <dir>]",
  parse: (argv) => ({
    out: path.resolve(
      readArgs(argv, { values: ["--out"] }).value("--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "verify-app-")),
    ),
  }),
  run({ out }) {
    fs.rmSync(out, { recursive: true, force: true });
    const steps = journey(out);
    for (const s of steps) process.stdout.write(`ok  ${s.name}\n`);
    process.stdout.write(
      `\n${steps.length} steps passed. Read the results in ${out}:\n  audit/FINAL-REPORT.md\n  diff/comment.md\n  apply/APPLY-REPORT.md\n`,
    );
    return 0;
  },
});

module.exports = { journey, main };

if (require.main === module) process.exit(main());
