# Hot-path and data-flow inventory

{{ROLE}}

Map the dominant end-to-end execution flows of this repository so that a follow-up pass can inspect each flow across all units it traverses (from ingress to storage/egress) for cross-unit performance waste: N+1 queries/RPCs, duplicate work within a request (`14.3`), redundant serialisation/conversions (`8.5`, `14.2`), sequential awaits (`6.7`), unbounded queues/buffers (`11.1`, `3.2`, `4.10`), and cache invalidation/stampede gaps (`9.2`, `9.4`).

## Rules

- {{DATA_RULE}}
- {{READ_ONLY}}
- {{BUDGET_RULE}}
- Focus on dominant production flows (hot API endpoints, core RPCs, message consumers, batch/export pipelines, render/query loops, agent/LLM loops, CLI hot commands). Ignore test harnesses and one-off scripts.

## Method

1. Read `PERFORMANCE-PROFILE.md` (if present) and the unit list in the data below.
2. Identify up to 25 distinct end-to-end hot flows or data pipelines (e.g., `order-checkout`, `search-query`, `event-ingestion-pipeline`, `user-session-cache`, `agent-turn-loop`).
3. For each flow, list the entry point (`file:line`), the ordered modules/files it traverses, the stores/caches/external services/models it touches, and any write paths that mutate the same cached or derived state.

## Output

{{JSON_ONLY}}

```json
{
  "flows": [
    {
      "name": "short-kebab-name",
      "kind": "request | batch | stream | cache-lifecycle | agent-loop | render | cli",
      "entry": "file:line",
      "files": ["src/api/orders.ts", "src/services/pricing.ts", "src/db/orders.ts"],
      "resources": ["postgres:orders", "redis:prices", "http:billing"],
      "summary": "one sentence describing the end-to-end flow and why it is hot or expensive"
    }
  ],
  "notes": ""
}
```
