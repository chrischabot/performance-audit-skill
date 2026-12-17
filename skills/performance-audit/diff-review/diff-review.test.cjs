"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const builder = require("./build-packet.cjs");
const gate = require("./gate.cjs");

function git(repo, args) {
  execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
}

describe("diff-review packet builder, host instructions, and gate", () => {
  it("keeps instructions.host.md in sync with instructions.md and prompt-parts.md", () => {
    const onDisk = fs.readFileSync(builder.HOST_INSTRUCTIONS, "utf8");
    const fresh = builder.hostInstructions(path.join(__dirname, ".."));
    assert.equal(onDisk, fresh);
  });

  it("builds a diff packet with profile, companions, and known findings, and gates with optional second check", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "perf-diff-repo-"));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "perf-diff-out-"));
    try {
      git(repo, ["init", "-b", "main"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Test"]);

      fs.mkdirSync(path.join(repo, "src/db"), { recursive: true });
      fs.writeFileSync(path.join(repo, "PERFORMANCE-PROFILE.md"), [
        "# Performance profile: shop",
        "## Hot paths",
        "### HP1 Orders API",
        "- paths: `src/db/**`",
      ].join("\n"));
      fs.writeFileSync(path.join(repo, "src/db/orders.ts"), "export async function listOrders(prisma) {\n  return prisma.order.findMany({ take: 50 });\n}\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "initial"]);

      // Introduce an N+1 query in a branch commit
      git(repo, ["checkout", "-b", "feat-items"]);
      fs.writeFileSync(path.join(repo, "src/db/orders.ts"), [
        "export async function listOrders(prisma) {",
        "  const orders = await prisma.order.findMany({ where: { active: true }, orderBy: { id: 'desc' } });",
        "  for (const o of orders) {",
        "    o.items = await prisma.lineItem.findMany({ where: { orderId: o.id } });",
        "  }",
        "  return orders;",
        "}",
        "",
      ].join("\n"));
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "add order items"]);

      const baselineFile = path.join(out, "baseline.json");
      fs.writeFileSync(baselineFile, JSON.stringify({
        findings: [{ id: "P-1111111111", file: "src/db/orders.ts", line: 1, catalogue_id: "10.4", severity: "medium", title: "Old finding" }],
      }));

      const packetFile = path.join(out, "packet.md");
      const metaFile = path.join(out, "meta.json");
      const built = builder.build(builder.parseArgs([
        "--repo", repo, "--base", "main", "--head", "HEAD",
        "--baseline", baselineFile, "--out", packetFile, "--meta", metaFile,
      ]));
      assert.equal(built.exit, 0);
      assert.match(built.packet, /PERFORMANCE-PROFILE\.md/);
      assert.match(built.packet, /P-1111111111/);
      assert.ok(built.meta.companions.some((c) => c.file === "DATABASE-AND-STORAGE.md"));

      // Simulate medium-confidence blocking finding -> triggers EXIT_SECOND_CHECK (3)
      const replyFile = path.join(out, "reply.json");
      fs.writeFileSync(replyFile, JSON.stringify({
        findings: [{
          title: "N+1 query fetching lineItems per order",
          severity: "high",
          confidence: "medium",
          catalogue_id: "10.1",
          category: "n-plus-one-query",
          change: "introduced",
          file: "src/db/orders.ts",
          line: 4,
          function: "listOrders",
          path: "src/db/orders.ts:2 -> src/db/orders.ts:4",
          evidence: "issues one findMany query per order inside loop with no limit on orders",
          expected_gain: "10x-50x fewer DB round trips; confirm with query counter & EXPLAIN",
          risk: "low; eager include loads related rows in 1-2 queries",
          fix: "use Prisma include: { items: true } or batch IN query",
        }],
        known: ["P-1111111111"],
      }));

      const checkPkt = path.join(out, "check.md");
      const step1 = gate.run(gate.parseArgs([
        "--input", replyFile, "--meta", metaFile, "--repo", repo,
        "--fail-on", "high", "--min-confidence", "medium",
        "--packet", packetFile, "--check-packet", checkPkt,
        "--markdown", path.join(out, "comment.md"),
        "--sarif", path.join(out, "diff.sarif"),
        "--codequality", path.join(out, "cq.json"),
        "--json", path.join(out, "res.json"),
      ]));
      assert.equal(step1.exit, gate.EXIT_SECOND_CHECK);
      assert.ok(fs.existsSync(checkPkt));

      const cid = step1.result.blocking[0].check_id;
      const verdictsFile = path.join(out, "verdicts.json");
      fs.writeFileSync(verdictsFile, JSON.stringify({
        verdicts: [{ id: cid, verdict: "confirmed", severity: "high", reason: "Loop issues unbounded per-order queries", evidence: "src/db/orders.ts:4" }],
      }));
      const step2 = gate.run(gate.parseArgs([
        "--input", replyFile, "--meta", metaFile, "--repo", repo,
        "--fail-on", "high", "--verdicts", verdictsFile,
        "--markdown", path.join(out, "comment2.md"),
        "--sarif", path.join(out, "diff2.sarif"),
      ]));
      assert.equal(step2.exit, 1);
      assert.match(fs.readFileSync(path.join(out, "comment2.md"), "utf8"), /BLOCKING/);

      // Refuted verdict passes the gate
      fs.writeFileSync(verdictsFile, JSON.stringify({
        verdicts: [{ id: cid, verdict: "refuted", severity: "low", reason: "Already batched", evidence: "src/db/orders.ts:4" }],
      }));
      const step3 = gate.run(gate.parseArgs([
        "--input", replyFile, "--meta", metaFile, "--repo", repo,
        "--fail-on", "high", "--verdicts", verdictsFile,
      ]));
      assert.equal(step3.exit, 0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
