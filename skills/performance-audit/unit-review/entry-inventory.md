# Entry-point and query-surface performance inventory

{{ROLE}}

Inventory every external entry point, API/RPC handler, queue/job consumer, and major list/query accessor in the units listed below, together with the performance safeguards each one applies. A follow-up pass groups peers by kind and flags outliers (for example, one list endpoint missing `LIMIT`/pagination when all its peers paginate, or one outbound client missing a timeout/pool).

## Rules

- {{DATA_RULE}}
- {{READ_ONLY}}
- {{BUDGET_RULE}}
- Record ONLY safeguards you verified directly in code with their `file:line`. Do not guess.

## Method

For every route, RPC method, GraphQL query/resolver, message consumer, batch job, or data-list endpoint in your assigned units, record:
- `id`: short unique label (e.g. `GET /api/orders` or `consumer:events`)
- `kind`: `http-list | http-detail | http-write | rpc | graphql | consumer | batch-job | cli | query-accessor`
- `file`, `line`, `function`
- `safeguards`: list of safeguards present (with `file:line` in `evidence`), choosing from:
  - `bounded-limit` (explicit `LIMIT` / `take` / max page size)
  - `keyset-pagination` (cursor/keyset rather than unbounded `OFFSET`)
  - `projection` (explicit column/field selection rather than `SELECT *`)
  - `batch-loader` (eager join / `IN` query / DataLoader avoiding N+1)
  - `streaming` (streamed response/export/upload rather than whole-payload buffering)
  - `http-cache` (`Cache-Control` / `ETag` / conditional requests)
  - `app-cache` (bounded in-process or distributed cache)
  - `timeout` (explicit request/downstream deadline)
  - `concurrency-cap` (semaphore / bounded worker pool on fan-out)
  - `rate-or-load-shed` (rate limit / admission control / backpressure)
  - `async-nonblocking` (no sync I/O or heavy CPU inline on event loop)
- `cost_flags`: list of visible red flags (`unbounded-query`, `offset-pagination`, `select-star`, `exact-count-star`, `full-payload-buffer`, `unbounded-fanout`, `sync-side-effect`, `no-timeout`, `per-call-client-init`).

## Output

{{JSON_ONLY}}

```json
{
  "entries": [
    {
      "id": "GET /api/orders",
      "kind": "http-list",
      "file": "src/api/orders.ts",
      "line": 42,
      "function": "listOrders",
      "safeguards": ["bounded-limit", "projection"],
      "cost_flags": ["offset-pagination", "exact-count-star"],
      "evidence": "limit capped at src/api/orders.ts:48"
    }
  ],
  "notes": ""
}
```
