"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");
const SKILL = path.join(ROOT, "skills/performance-audit");
const STUB = path.join(ROOT, "tests/fixtures/stub-reviewer.cjs");

/** The multi-line scripts of a CI file, in order. */
function scripts(file) {
  const found = [];
  const lines = fs.readFileSync(path.join(SKILL, file), "utf8").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*(?:- |run: )\|$/.test(lines[i])) continue;
    const indent = /^\s*/.exec(lines[i + 1])[0];
    const body = [];
    for (i += 1; i < lines.length && (lines[i] === "" || lines[i].startsWith(indent)); i += 1)
      body.push(lines[i].slice(indent.length));
    i -= 1;
    found.push(body.join("\n"));
  }
  return found.filter((s) => /\.cjs/.test(s));
}

/** Runs the scripts of an example on a change that adds a second query for each order. */
describe("the diff-review CI examples", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ci-examples-")));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  // Stands in for Claude Code: it takes the same arguments, and wraps the reply of the stub in the same envelope.
  fs.writeFileSync(
    path.join(bin, "claude"),
    `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
if (process.env.NO_REPLY) process.exit(1);
const args = process.argv.slice(2);
if (!args.includes("--strict-mcp-config") || !args.includes("--disallowedTools")) process.exit(1);
const file = require("node:path").join(process.env.STUB_DIR, "prompt." + process.pid);
fs.writeFileSync(file, args[args.indexOf("-p") + 1]);
const result = execFileSync(process.execPath, [${JSON.stringify(STUB)}, file], { encoding: "utf8" });
console.log(JSON.stringify({ type: "system", subtype: "init", tools: ["Read", "Grep", "Glob"] }));
console.log(JSON.stringify({ type: "result", subtype: "success", result }));
`,
    { mode: 0o755 },
  );

  const runExample = (file, name, env = {}) => {
    const work = path.join(dir, name);
    const repo = path.join(work, "repo");
    fs.cpSync(path.join(ROOT, "evals/cases/shop-api/repo"), repo, { recursive: true });
    const git = (...args) =>
      execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args]);
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const orders = path.join(repo, "src/orders.js");
    const query = '    order.refunds = await db.query("SELECT id FROM refunds WHERE order_id = $1", [order.id]);\n';
    fs.writeFileSync(orders, fs.readFileSync(orders, "utf8").replace("    result.push(", `${query}    result.push(`));
    git("commit", "-qam", "refunds");

    const output = path.join(work, "github-output");
    fs.writeFileSync(output, "");
    let status = 0;
    fs.mkdirSync(path.join(work, "data"));
    for (const script of scripts(file)) {
      if (status !== 0) break;
      const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", local(script, work)], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          STUB_DIR: work,
          GITHUB_BASE_REF: "main",
          GITHUB_OUTPUT: output,
          REVIEW_MODEL: "stub",
          ...env,
        },
      });
      status = run.status;
    }
    const read = (rel) => fs.readFileSync(path.join(work, rel), "utf8");
    return { status, output: read("github-output"), read, repo };
  };
  /** The example with the temporary directories of this test. */
  const local = (script, work) =>
    script.replaceAll("/tmp/performance-audit-skill", ROOT).replaceAll("/tmp/perf-diff", path.join(work, "data"));

  it("GitHub Actions: checks the finding twice, blocks the change, and tells the later steps what to upload", () => {
    const { status, output, read } = runExample("diff-review/examples/github-actions.yml", "github");
    assert.equal(status, 0, "the last step fails the job, not the gate step");
    assert.deepEqual(output.trim().split("\n"), ["exit_code=0", "exit_code=1", "comment=true", "sarif=true"]);
    assert.match(read("data/comment.md"), /FAIL \(1 blocking\)[\s\S]*Second check:\*\* `confirmed`/);
  });

  it("GitLab CI: checks the finding twice and fails the job", () => {
    const { status, repo } = runExample("diff-review/examples/gitlab-ci.yml", "gitlab");
    assert.equal(status, 1);
    assert.match(fs.readFileSync(path.join(repo, "perf-comment.md"), "utf8"), /Second check:\*\* `confirmed`/);
    assert.ok(fs.existsSync(path.join(repo, "gl-perf-codequality.json")));
  });

  it("fails with a comment that says so when the agent does not answer", () => {
    const { output, read } = runExample("diff-review/examples/github-actions.yml", "silent", { NO_REPLY: "1" });
    assert.deepEqual(output.trim().split("\n"), ["exit_code=0", "exit_code=2", "comment=true"]);
    assert.match(read("data/comment.md"), /Not completed/);
  });

  it("starts no agent without the read-only limits, and asks hashFiles() only about the workspace", () => {
    for (const kind of ["diff-review", "unit-review"])
      for (const file of ["github-actions.yml", "gitlab-ci.yml"]) {
        const text = fs.readFileSync(path.join(SKILL, kind, "examples", file), "utf8");
        assert.doesNotMatch(text, /^\s*claude /m, `${kind}/${file}`);
        assert.doesNotMatch(text, /hashFiles\('\//, `${kind}/${file}`);
      }
  });
});
