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
const STUB_AGENT = ["--harness", "command", "--command", `"${process.execPath}" "${STUB}" {prompt_file}`];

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
      ...STUB_AGENT,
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

  // Full audit: plan, review, second check, every cross-unit pass, final report.
  const audit = path.join(out, "audit");
  const at = (/** @type {string} */ rel) => path.join(audit, rel);
  fs.writeFileSync(path.join(out, "advice.txt"), step("advise", "advise.cjs", ["--repo", repo, "--request", "apply"]));
  const whole = ["--repo", repo, "--out", audit, "--max-files", "4", "--minutes", "0", ...STUB_AGENT];
  step("ask before the audit", "run-audit.cjs", whole, 4);
  step("audit", "run-audit.cjs", [...whole, "--yes"]);
  // An interrupted audit goes on where it stopped, and changes nothing that is done.
  const unit = fs.readdirSync(at("results")).find((f) => /^u\d+\.txt$/.test(f)) ?? "";
  const readReports = () => ["FINAL-REPORT.md", "final.json"].map((f) => fs.readFileSync(at(f), "utf8")).join("");
  const complete = readReports();
  for (const lost of [path.join("results", unit), "FINAL-REPORT.md", "report"])
    fs.rmSync(at(lost), { recursive: true });
  step("resume the audit", "run-audit.cjs", [...whole, "--yes"]);
  if (readReports() !== complete) throw new Error("the resumed audit has another result");
  fs.writeFileSync(path.join(out, "status.txt"), step("status", "status.cjs", ["--out", audit, "--file", "orders.js"]));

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

  // Apply: every batch is edited, then everything is tested and measured once. One batch stays, one goes back, and one
  // was not possible.
  const apply = path.join(out, "apply");
  const planFile = path.join(apply, "apply-plan.json");
  step("apply plan", "apply/plan-apply.cjs", [
    ...["--findings", at("final.json"), "--repo", repo, "--out", apply, "--min-severity", "medium"],
  ]);
  /** @type {import("../skills/performance-audit/lib/types").ApplyPlan} */
  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const base = ["--plan", planFile, "--repo", repo];
  /** @param {string} batch @param {string} action */
  const snapshot = (batch, action) =>
    step(`${action} ${batch}`, "apply/snapshot.cjs", [...base, "--batch", batch, "--action", action]);
  /** @param {string} file */
  const batchOf = (file) => {
    const batch = plan.batches.find((b) => b.files.includes(file));
    if (!batch) throw new Error(`no batch has ${file}`);
    return batch;
  };
  const results = path.join(apply, "results");
  /** @param {string} name @param {object} result */
  const write = (name, result) => fs.writeFileSync(path.join(results, `${name}.json`), JSON.stringify(result, null, 2));

  snapshot("all", "save");
  const old = path.join(out, "before");
  fs.cpSync(path.join(repo, "src"), path.join(old, "src"), { recursive: true });

  const catalog = batchOf("src/catalog.js");
  fs.writeFileSync(path.join(repo, "src/catalog.js"), FIXED_CATALOG);
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(repo, "test/catalog.test.js"), CATALOG_TEST);
  write(catalog.batch_id, {
    fixed: catalog.finding_ids,
    skipped: {},
    other_files: { "test/catalog.test.js": "No test covered the order and the first-wins behaviour" },
  });
  const failed = batchOf("src/orders.js");
  fs.appendFileSync(orders, "syntax error here\n");
  fs.writeFileSync(path.join(repo, "join.js"), "");
  write(failed.batch_id, {
    fixed: failed.finding_ids,
    skipped: {},
    other_files: { "join.js": "Holds the joined query" },
  });
  const owner = batchOf("src/pricing.js");
  write(owner.batch_id, {
    fixed: [],
    skipped: Object.fromEntries(owner.finding_ids.map((id) => [id, "The owner has to choose the cache size"])),
  });
  // Someone else works in the same checkout: nothing here may touch their files.
  fs.writeFileSync(path.join(repo, "colleague.js"), "// new work\n");

  const loads = () => spawnSync(process.execPath, ["--check", orders]).status === 0;
  if (loads()) throw new Error("the bad fix should not load");
  snapshot(failed.batch_id, "restore");
  const env = withoutTestRunner();
  const tested = spawnSync(process.execPath, ["--test", "test/catalog.test.js"], { cwd: repo, env });
  const bench = (/** @type {string} */ dir) => `"${process.execPath}" "${path.join(out, "bench.cjs")}" "${dir}"`;
  fs.writeFileSync(path.join(out, "bench.cjs"), BENCH);
  step("measure", "apply/run-bench.cjs", [
    ...[...base, "--name", "upload", "--before", bench(old), "--after", bench(repo)],
    ...["--same-output", "/rows=\\d+/", "--metric", "dedupe=/time=([0-9.]+)/ms"],
    ...["--input-scale", "20,000 distinct rows"],
  ]);
  snapshot("all", "patch");
  write("all", {
    correctness: {
      commands: ["node --check src/orders.js", "node --test test/catalog.test.js"],
      passed: loads() && tested.status === 0,
    },
    reverted: { [failed.batch_id]: "It did not load" },
  });
  step("apply report", "apply/record-apply.cjs", [...base, "--results", results, "--out", apply]);

  const changed = git("status", "--porcelain", "--untracked-files=all").trimEnd().split("\n").sort();
  if (changed.join() !== " M src/catalog.js,?? colleague.js,?? test/catalog.test.js")
    throw new Error(`only the kept batch and the colleague may leave changes, found: ${changed.join(", ")}`);
  git("apply", "-R", "--check", path.join(apply, "patches", `${catalog.batch_id}.patch`));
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

const BENCH = `"use strict";
const { dedupeRows } = require(process.argv[2] + "/src/catalog");
const rows = Array.from({ length: 20000 }, (_, i) => ({ sku: "sku-" + i }));
const start = process.hrtime.bigint();
const found = dedupeRows(rows).length;
console.log("time=" + Number(process.hrtime.bigint() - start) / 1e6 + " rows=" + found);
`;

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
