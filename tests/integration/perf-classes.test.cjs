"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe } = require("node:test");
const { it } = require("node:test");
const promptTemplates = require("../../skills/performance-audit/lib/prompt-templates.cjs");
const vocab = require("../../skills/performance-audit/lib/vocabulary.cjs");
const classes = require("../../skills/performance-audit/perf-classes.cjs");
const { VALID_LANES } = require("../../skills/performance-audit/validate-coverage-ledger.cjs");

const SKILL_DIR = path.join(__dirname, "../../skills/performance-audit");

const ALL_PROMPTS = [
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

describe("perf-classes check integrity and selection", () => {
  it("contains all 14 parts and all 164 check entries (1.1..14.8) with zero gaps", () => {
    const idx = classes.catalogueIndex(SKILL_DIR);
    assert.equal(idx.size, 164);
    for (const [partStr, meta] of Object.entries(vocab.CATALOGUE_PARTS)) {
      const part = Number(partStr);
      for (let e = 1; e <= meta.entries; e += 1) {
        const id = `${part}.${e}`;
        assert.ok(idx.has(id), `missing check entry ${id}`);
        assert.equal(idx.get(id).file, meta.file, `entry ${id} in unexpected file`);
        assert.equal(vocab.isValidCatalogueId(id), true);
        assert.equal(vocab.tierForCatalogueId(id), meta.tier);
      }
      assert.equal(vocab.isValidCatalogueId(`${part}.${meta.entries + 1}`), false);
    }
    assert.equal(vocab.isValidCatalogueId("13.17"), false);
    assert.equal(vocab.isValidCatalogueId("0.1"), false);
    assert.equal(vocab.isValidCatalogueId("15.1"), false);
    assert.equal(vocab.isValidCatalogueId("bad"), false);
  });

  it("matches exact check ID regex across all JSON schemas (rejecting invalid IDs like 13.17)", () => {
    const pat = vocab.catalogueIdPattern();
    const re = new RegExp(pat);
    assert.equal(re.test("13.4"), true);
    assert.equal(re.test("13.17"), false);
    assert.equal(re.test("12.8"), false);
    assert.equal(re.test("10.17"), true);

    const schemas = ["diff-review/review-schema.json", "report-schema.json", "apply-schema.json"];
    for (const rel of schemas) {
      const raw = fs.readFileSync(path.join(SKILL_DIR, rel), "utf8");
      assert.ok(raw.includes(JSON.stringify(pat)), `${rel} does not match exact catalogueIdPattern()`);
    }
  });

  it("renders always-included blocks, compact 164-check index, and HOTPATH blocks without Signal lines", () => {
    const ord = classes.reviewerSection(SKILL_DIR);
    assert.match(ord, /\[2\.2\] Accidentally quadratic patterns/);
    assert.match(ord, /\[3\.2\] Unbounded buffers and queues/);
    assert.match(ord, /\[14\.3\] Duplicate work within a request/);
    assert.match(ord, /## Index of the other checks/);
    const index = ord.slice(ord.indexOf("## Index of the other checks"));
    assert.doesNotMatch(index, /`2\.2`/, "a check that the packet prints in full is not listed again");
    assert.match(index, /`2\.13`/, "a check that is printed only on a signal is listed");
    assert.match(ord, /`1\.1`/);
    assert.match(ord, /`10\.17`/);
    assert.doesNotMatch(ord, /^Signals:/m);

    const hot = classes.render(classes.HOTPATH, SKILL_DIR);
    assert.match(hot, /\[3\.2\] Unbounded buffers and queues/);
    assert.match(hot, /\[4\.10\] Streaming in place of whole-payload buffering/);
    assert.match(hot, /\[8\.8\] Timeouts, retries and backoff/);
    assert.match(hot, /\[10\.1\] N\+1 queries/);
    assert.match(hot, /\[10\.2\] Index design/);
    assert.match(hot, /\[12\.7\] Model calls in agent systems/);
    assert.doesNotMatch(hot, /^Signals:/m);
  });

  it("parses all 10 companion files and More-to-check blocks cleanly without harness-specific syntax", () => {
    const parts = classes.companionParts(SKILL_DIR);
    assert.equal(parts.size, 10);
    for (const file of classes.COMPANION_FILES) {
      const raw = fs.readFileSync(path.join(SKILL_DIR, file), "utf8");
      assert.doesNotMatch(raw, /subagent_type:/, `${file} should not contain harness-specific subagent_type`);
      const p = parts.get(file);
      assert.ok(p.core.length > 50, `${file} missing core discipline`);
      assert.ok(p.rules.length > 50, `${file} missing validation rules`);
      assert.ok(p.sections.length >= 1, `${file} missing sections`);
    }
    const more = classes.moreChecks(SKILL_DIR);
    assert.equal(more.length, 6);
  });

  it("selects accurate domain and runtime companions for 5 focused single-file samples across languages", () => {
    const cases = [
      {
        name: "Django N+1",
        files: [
          {
            path: "app/views.py",
            text: 'from django.http import JsonResponse\ndef list_orders(request):\n  orders = Order.objects.all()\n  return JsonResponse([{"id": o.id, "user": o.user.email} for o in orders], safe=False)\n',
          },
        ],
        expectFiles: ["DATABASE-AND-STORAGE.md", "RUNTIME-AND-LANGUAGE.md"],
        expectSections: [/Query patterns/i, /Python/i],
      },
      {
        name: "Go goroutine fan-out",
        files: [
          {
            path: "pkg/fetch.go",
            text: 'package fetch\nimport "sync"\nfunc FetchAll(urls []string) []string {\n  var wg sync.WaitGroup\n  out := make([]string, len(urls))\n  for i, u := range urls {\n    wg.Add(1)\n    go func(i int, u string) { defer wg.Done(); out[i] = get(u) }(i, u)\n  }\n  wg.Wait()\n  return out\n}\n',
          },
        ],
        expectFiles: ["CONCURRENCY-AND-LOCKING.md", "RUNTIME-AND-LANGUAGE.md"],
        expectSections: [/concurrency bounds/i, /Go/i],
      },
      {
        name: "React unvirtualised list",
        files: [
          {
            path: "src/components/Feed.tsx",
            text: 'import React from "react";\nexport function Feed({ items }: { items: Item[] }) {\n  return <div className="feed">{items.map(it => <div key={it.id} onClick={() => select(it)}>{it.name}</div>)}</div>;\n}\n',
          },
        ],
        expectFiles: ["RUNTIME-AND-LANGUAGE.md"],
        expectSections: [/Client-side rendering/i],
      },
      {
        name: "C ring buffer",
        files: [
          {
            path: "src/ring_buffer.c",
            text: "#include <stdint.h>\ntypedef struct { uint32_t head; uint32_t tail; uint32_t cap; uint64_t data[1024]; } ring_t;\nvoid push(ring_t *r, uint64_t v) { r->data[r->head % r->cap] = v; r->head++; }\n",
          },
        ],
        expectFiles: ["CPU-AND-HARDWARE.md"],
        expectSections: [/Cache, branching/i],
      },
      {
        name: "LLM agent unbounded cache",
        files: [
          {
            path: "src/agent.ts",
            text: 'import Anthropic from "@anthropic-ai/sdk";\nconst cache = new Map<string, string>();\nexport async function ask(prompt: string) {\n  if (cache.has(prompt)) return cache.get(prompt);\n  const res = await client.messages.create({ model: "claude", messages: [{ role: "user", content: prompt }] });\n  cache.set(prompt, res.content[0].text);\n  return cache.get(prompt);\n}\n',
          },
        ],
        expectFiles: ["CACHING.md", "RUNTIME-AND-LANGUAGE.md"],
        expectSections: [/Bounds, keys, invalidation/i, /Model calls/i],
      },
    ];

    for (const tc of cases) {
      const res = classes.companionSection(tc.files, SKILL_DIR, "change");
      assert.ok(Buffer.byteLength(res.text) <= classes.COMPANION_LIMITS.bytes, `${tc.name} exceeded byte budget`);
      for (const f of tc.expectFiles) {
        assert.ok(
          res.chosen.some((c) => c.file === f),
          `${tc.name}: expected ${f}, got ${JSON.stringify(res.chosen)}`,
        );
      }
      const allSections = res.chosen.flatMap((c) => c.sections || []);
      for (const pat of tc.expectSections) {
        assert.ok(
          allSections.some((s) => pat.test(s)),
          `${tc.name}: expected section ${pat}, got ${JSON.stringify(allSections)}`,
        );
      }
    }
  });

  it("avoids whole-word false positives (status/div/client) and prevents .ts from displacing domain companions", () => {
    const probe = [
      {
        path: "src/client_status.tsx",
        text: "export function StatusCard({ status }: { status: string }) {\n  return <div><span>{status}</span><span>{status}</span><span>{status}</span></div>;\n}\n",
      },
    ];
    const res = classes.companionSection(probe, SKILL_DIR, "unit");
    assert.ok(!res.chosen.some((c) => c.file === "IO-AND-KERNEL.md"), "status should not trigger IO-AND-KERNEL.md");
    assert.ok(
      !res.chosen.some((c) => c.file === "CPU-AND-HARDWARE.md"),
      "<div> should not trigger CPU-AND-HARDWARE.md",
    );
    assert.ok(
      !res.chosen.some((c) => c.file === "STARTUP-BUILD-AND-FOOTPRINT.md"),
      "client should not trigger STARTUP-BUILD-AND-FOOTPRINT.md",
    );

    // Multi-domain .ts file: RUNTIME-AND-LANGUAGE.md is independent and must not displace DB or Caching.
    const multiTs = [
      {
        path: "src/orders/handler.ts",
        text: "import { prisma } from './db';\nexport async function getOrders(redis, ids: string[]) {\n  const cached = await redis.get('orders');\n  if (cached) return JSON.parse(cached);\n  const rows = await prisma.order.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'desc' } });\n  await redis.set('orders', JSON.stringify(rows));\n  return rows;\n}\n",
      },
    ];
    const multiRes = classes.companionSection(multiTs, SKILL_DIR, "unit");
    assert.ok(multiRes.chosen.some((c) => c.file === "DATABASE-AND-STORAGE.md"));
    assert.ok(multiRes.chosen.some((c) => c.file === "CACHING.md"));
    assert.ok(multiRes.chosen.some((c) => c.file === "RUNTIME-AND-LANGUAGE.md"));

    // Observability More-to-check
    const obsUnit = [
      {
        path: "src/metrics/reporter.ts",
        text: "import { Counter, Histogram } from 'prom-client'; const prometheusCounter = new Counter({ name: 'req_total', labelNames: ['userId', 'requestId'] }); export function trackSpan(otelSpan, telemetry) { prometheusCounter.inc(); }",
      },
    ];
    const obsRes = classes.companionSection(obsUnit, SKILL_DIR, "unit");
    assert.ok(obsRes.text.includes("[14.7] Observability overhead"));
  });

  const pick = (file, text) => {
    const { chosen } = classes.companionSection([{ path: file, text }], SKILL_DIR, "change");
    return {
      files: chosen.map((c) => c.file.replace(/-.*|\.md$/g, "").toLowerCase()),
      sections: chosen.flatMap((c) => c.sections ?? []).join("; "),
      more: chosen.flatMap((c) => c.more).join("; "),
    };
  };

  it("finds the domains of ordinary services in each language, and no advice for another language", () => {
    const java = pick(
      "src/main/java/com/acme/OrderProcessor.java",
      '@Service class OrderProcessor { @Transactional public void run(List<Long> ids) { for (Long id : ids) { Order o = orderRepository.findById(id).get(); for (Item i : o.getItems()) new RestTemplate().getForObject("http://tax/" + i.getSku(), String.class); } } }',
    );
    assert.deepEqual(java.files, ["database", "network", "runtime"]);
    assert.doesNotMatch(java.sections, /Client-side|JavaScript/);

    const csharp = pick(
      "Controllers/OrdersController.cs",
      "public class OrdersController : ControllerBase { private readonly ShopContext _context; public IActionResult Get() { var orders = _context.Orders.ToList(); foreach (var o in orders) o.Items = _context.Items.Where(i => i.OrderId == o.Id).ToList(); return Ok(orders); } }",
    );
    assert.deepEqual(csharp.files, ["database", "runtime"]);

    const go = pick(
      "internal/billing/service.go",
      'package billing\nimport ("sync"; "github.com/jackc/pgx/v5/pgxpool"; "github.com/redis/go-redis/v9")\ntype Service struct { mu sync.Mutex; pool *pgxpool.Pool; redis *redis.Client }\nfunc (s *Service) Charge(ctx context.Context, ids []int64) { s.mu.Lock(); defer s.mu.Unlock(); for _, id := range ids { s.pool.QueryRow(ctx, "SELECT total FROM invoices WHERE id=$1", id); s.redis.Get(ctx, "k") } }',
    );
    for (const domain of ["database", "caching", "concurrency"])
      assert.ok(go.files.includes(domain), `${domain}: ${go.files}`);
    assert.ok(!go.files.includes("distributed"), "`service` in a file name is not a distributed system");
    assert.doesNotMatch(go.sections, /Model calls/, "context.Context is not the context of a model");

    const rust = pick(
      "src/routes/search.rs",
      'use regex::Regex; use sqlx::PgPool;\npub async fn search(pool: PgPool, terms: Vec<String>) { for t in &terms { let re = Regex::new(t).unwrap(); sqlx::query("SELECT * FROM docs").fetch_all(&pool).await.unwrap(); } }',
    );
    assert.ok(rust.files.includes("database") && rust.files.includes("startup"), rust.files.join());
    assert.doesNotMatch(rust.sections, /Edge/, "fetch_all is not a subrequest");

    const ts = pick(
      "src/enrich.ts",
      'for (const r of rows) { const res = await fetch("https://api/x/" + r.id); r.x = await res.json(); }',
    );
    assert.match(ts.sections, /JavaScript/);
    assert.doesNotMatch(ts.sections, /Edge/);
  });

  it("does not take the words of UI state for a database, nor one name for two signals", () => {
    const ui = pick(
      "src/ui/table_state.ts",
      'export function reduce(s, a) { switch (a.type) { case "delete": return { ...s, count: s.count - 1 }; case "limit": return { ...s, limit: a.limit, offset: 0 }; case "select": return { ...s, offset: a.offset, count: a.count, index: a.index }; } }',
    );
    assert.deepEqual(ui.files, ["runtime"]);
    assert.equal(pick("src/url.ts", 'export const isUrl = (s) => s.startsWith("http");').more, "", "no trie advice");
    const router = pick("src/url.ts", 'export const isApi = (s) => s.startsWith("http"); // each route has a prefix');
    assert.match(router.more, /Tries/);
  });

  it("matches a signal however the code joins its words", () => {
    const count = (signal, text) => classes.signalCounter([{ path: "a", text }])(signal);
    for (const [signal, ...spellings] of [
      ["order_by", "ORDER BY id", "orderBy(id)", "q.order_by(id)", "ORDER\n  BY"],
      ["json_stringify", "JSON.stringify(x)"],
      ["cache_control", "Cache-Control: no-store", "cacheControl"],
      ["arc_make_mut", "Arc::make_mut(&mut x)"],
      ["if_none_match", "If-None-Match"],
      ["opt_level", 'opt-level = "s"'],
      ["img_src", "<img src=x>"],
      ["usestate", "useState(0)"],
      ["atomicu*", "AtomicU64::new(0)"],
      ["cache*", "caching.cached"],
    ])
      for (const text of spellings) assert.ok(count(signal, text) > 0, `${signal} in ${text}`);
    assert.equal(count("order_by", "order(by)"), 0);
    assert.equal(count("order_by", "border bypass"), 0);
    assert.equal(count("cache", "cache ".repeat(50)), 8, "one word cannot decide alone");
  });

  it("has no signal that code cannot match", () => {
    const blocks = [...classes.companionParts(SKILL_DIR).values()].flatMap((p) => [...p.sections, ...p.more]);
    const dead = [...blocks, ...classes.moreChecks(SKILL_DIR)]
      .flatMap((b) => b.words)
      .filter((w) => !classes.signalCounter([{ path: "a", text: w.replace("*", "").replaceAll("_", " ") }])(w));
    assert.deepEqual(dead, []);
  });

  it("expands prompt-parts.md cleanly with zero leftover placeholders and zero verbatim duplication", () => {
    const parts = promptTemplates.promptParts(SKILL_DIR);
    for (const rel of ALL_PROMPTS) {
      const raw = fs.readFileSync(path.join(SKILL_DIR, rel), "utf8");
      const out = promptTemplates.withParts(raw, { MARKER: "=== DATA ===", BUDGET: 12, MINUTES: "" }, SKILL_DIR);
      const leftover = out.match(/\{\{[A-Z_]+[^}]*\}\}/g);
      assert.equal(leftover, null, `${rel} has unexpanded placeholders: ${JSON.stringify(leftover)}`);

      for (const [name, part] of parts) {
        assert.ok(!raw.includes(part.text), `${rel} duplicates full prompt-parts.md section ${name}`);
        for (const line of part.text
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 45)) {
          assert.ok(!raw.includes(line), `${rel} duplicates line from prompt-parts.md (${name}): ${line}`);
        }
      }
    }
  });

  it("documents exact CLI commands, all 14 valid lane names, and passes hidden-char check", () => {
    const recon = fs.readFileSync(path.join(SKILL_DIR, "RECONNAISSANCE.md"), "utf8");
    const valRep = fs.readFileSync(path.join(SKILL_DIR, "VALIDATION-AND-REPORTING.md"), "utf8");
    const diffDoc = fs.readFileSync(path.join(SKILL_DIR, "DIFF-REVIEW.md"), "utf8");
    const skillDoc = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");

    assert.doesNotMatch(recon, /validate-coverage-ledger\.cjs[^\n]*--skill/);
    assert.doesNotMatch(valRep, /validate-coverage-ledger\.cjs[^\n]*--skill/);
    assert.match(valRep, /validate-coverage-ledger\.cjs[^\n]*--final/);
    for (const lane of VALID_LANES) {
      assert.ok(recon.includes(`\`${lane}\``), `RECONNAISSANCE.md missing canonical lane ${lane}`);
    }
    assert.match(diffDoc, /--baseline "\$OUT\/baseline\.json"/);
    assert.match(diffDoc, /unclear/i);
    assert.doesNotMatch(skillDoc, /`ORDINARY`/);
  });

  it("computes deterministic 12-char skillVersion hash", () => {
    const v1 = classes.skillVersion(SKILL_DIR);
    const v2 = classes.skillVersion(SKILL_DIR);
    assert.match(v1, /^[0-9a-f]{12}$/);
    assert.equal(v1, v2);
  });
});
