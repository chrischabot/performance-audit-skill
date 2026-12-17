"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const classes = require("./perf-classes.cjs");

const SKILL_DIR = __dirname;

describe("perf-classes catalogue integrity", () => {
  it("contains all 14 parts and all 164 catalogue entries (1.1..14.8) with zero gaps", () => {
    const idx = classes.catalogueIndex(SKILL_DIR);
    assert.equal(idx.size, 164);
    for (const [partStr, meta] of Object.entries(classes.CATALOGUE_PARTS)) {
      const part = Number(partStr);
      for (let e = 1; e <= meta.entries; e += 1) {
        const id = `${part}.${e}`;
        assert.ok(idx.has(id), `missing catalogue entry ${id}`);
        assert.equal(idx.get(id).file, meta.file, `entry ${id} in unexpected file`);
        assert.equal(classes.isValidCatalogueId(id), true);
        assert.equal(classes.tierForCatalogueId(id), meta.tier);
      }
      assert.equal(classes.isValidCatalogueId(`${part}.${meta.entries + 1}`), false);
    }
    assert.equal(classes.isValidCatalogueId("0.1"), false);
    assert.equal(classes.isValidCatalogueId("15.1"), false);
    assert.equal(classes.isValidCatalogueId("bad"), false);
  });

  it("renders ORDINARY and HOTPATH blocks cleanly without Signal lines", () => {
    const ord = classes.reviewerSection(SKILL_DIR);
    assert.match(ord, /\[2\.2\] Accidentally quadratic patterns/);
    assert.match(ord, /\[3\.2\] Unbounded buffers and queues/);
    assert.match(ord, /\[14\.3\] Duplicate work within a request/);
    assert.doesNotMatch(ord, /^Signals:/m);

    const hot = classes.render(classes.HOTPATH, SKILL_DIR);
    assert.match(hot, /\[10\.1\] N\+1 queries/);
    assert.match(hot, /\[6\.7\] Sequential waits that could be concurrent/);
    assert.match(hot, /\[9\.4\] Invalidation and staleness/);
    assert.doesNotMatch(hot, /^Signals:/m);
  });

  it("parses all 10 companion files and More-to-check blocks cleanly", () => {
    const parts = classes.companionParts(SKILL_DIR);
    assert.equal(parts.size, 10);
    for (const file of classes.COMPANION_FILES) {
      const p = parts.get(file);
      assert.ok(p.core.length > 50, `${file} missing core discipline`);
      assert.ok(p.rules.length > 50, `${file} missing validation rules`);
      assert.ok(p.sections.length >= 1, `${file} missing sections`);
    }
    const more = classes.moreChecks(SKILL_DIR);
    assert.equal(more.length, 6);
  });

  it("selects domain-appropriate companions and respects COMPANION_LIMITS byte budget", () => {
    const dbUnit = [{
      path: "src/db/orders_repo.ts",
      text: "async function loadOrders(prisma) { const rows = await prisma.order.findMany({ where: { status: 'open' }, orderBy: { createdAt: 'desc' }, skip: offset }); for (const r of rows) { await prisma.lineItem.findMany({ where: { orderId: r.id } }); } return rows; }",
    }];
    const dbRes = classes.companionSection(dbUnit, SKILL_DIR, "unit");
    assert.ok(dbRes.chosen.some((c) => c.file === "DATABASE-AND-STORAGE.md"), `expected DB companion, got ${JSON.stringify(dbRes.chosen)}`);
    assert.ok(Buffer.byteLength(dbRes.text) <= classes.COMPANION_LIMITS.bytes);

    const llmUnit = [{
      path: "src/agent/runner.ts",
      text: "import OpenAI from 'openai'; export async function runAgent(messages, systemPrompt) { const prompt = `${Date.now()} ${systemPrompt}`; const res = await openai.chat.completions.create({ model: 'gpt-4o', messages: [{ role: 'system', content: prompt }, ...messages], tools }); for (const tc of res.tool_calls) { await executeTool(tc); } }",
    }];
    const llmRes = classes.companionSection(llmUnit, SKILL_DIR, "unit");
    const rt = llmRes.chosen.find((c) => c.file === "RUNTIME-AND-LANGUAGE.md");
    assert.ok(rt, `expected RUNTIME-AND-LANGUAGE.md, got ${JSON.stringify(llmRes.chosen)}`);
    assert.ok(rt.sections.some((s) => /Model calls/i.test(s)), `expected Model calls section, got ${JSON.stringify(rt.sections)}`);

    const rustUnit = [{
      path: "src/engine/worker.rs",
      text: "use std::sync::{Arc, Mutex}; use tokio::task; pub async fn process(state: Arc<Mutex<HashMap<String, Vec<u8>>>>, items: Vec<String>) { let guard = state.lock().unwrap(); for item in items { let s = format!(\"{}\", item.clone()); let b: Box<dyn Trait> = make(s.to_string()); } }",
    }];
    const rustRes = classes.companionSection(rustUnit, SKILL_DIR, "unit");
    const rustRt = rustRes.chosen.find((c) => c.file === "RUNTIME-AND-LANGUAGE.md");
    assert.ok(rustRt && rustRt.sections.some((s) => /Rust/i.test(s)), `expected Rust section, got ${JSON.stringify(rustRes.chosen)}`);

    const obsUnit = [{
      path: "src/metrics/reporter.ts",
      text: "import { Counter, Histogram } from 'prom-client'; const prometheusCounter = new Counter({ name: 'req_total', labelNames: ['userId', 'requestId'] }); export function trackSpan(otelSpan, telemetry) { prometheusCounter.inc(); }",
    }];
    const obsRes = classes.companionSection(obsUnit, SKILL_DIR, "unit");
    assert.ok(obsRes.text.includes("[14.7] Observability overhead"), "expected More to check [14.7] Observability overhead");
  });

  it("expands prompt-parts.md cleanly in every prompt file with zero leftover placeholders", () => {
    const prompts = [
      "unit-review/instructions.md",
      "unit-review/candidate-rules.md",
      "unit-review/verify.md",
      "unit-review/cross-unit.md",
      "unit-review/hotpath-inventory.md",
      "unit-review/hotpath-flow.md",
      "unit-review/entry-inventory.md",
      "unit-review/entry-group.md",
      "unit-review/variant.md",
      "unit-review/chain.md",
      "diff-review/instructions.md",
      "diff-review/verify.md",
      "apply/instructions.md",
    ];
    for (const rel of prompts) {
      const raw = fs.readFileSync(path.join(SKILL_DIR, rel), "utf8");
      const out = classes.withParts(raw, { MARKER: "=== DATA ===", BUDGET: 12 }, SKILL_DIR);
      const leftover = out.match(/\{\{[A-Z_]+[^}]*\}\}/g);
      assert.equal(leftover, null, `${rel} has unexpanded placeholders: ${JSON.stringify(leftover)}`);
    }
  });

  it("computes deterministic 12-char skillVersion hash", () => {
    const v1 = classes.skillVersion(SKILL_DIR);
    const v2 = classes.skillVersion(SKILL_DIR);
    assert.match(v1, /^[0-9a-f]{12}$/);
    assert.equal(v1, v2);
  });
});
