# Performance unit review report

- **Commit:** `<commit>`
- **Scope:** the repository
- **Units:** 3/3 reviewed
- **Second check:** 4 checked (3 confirmed, 0 multipliers, 1 refuted, 0 negligible, 0 unclear)

## Findings (3)

### `P-d0c3f2b749` [HIGH | tier-1-order-of-magnitude] [2.2] Every row scans the whole result
- **Where:** `src/catalog.js:9` (unit `u002`)
- **What:** Check `2.2` (`planted`) — confidence `high`
- **Path:** src/server.js -> src/catalog.js:9
- **Evidence:** src/catalog.js:9 runs for every request
- **Expected gain:** measure with the repository benchmark
- **Risk:** result order
- **Fix:** see the check
- **Second check:** `confirmed` — the path is hot and has no mitigation (`src/catalog.js:9`)

### `P-a98b5e6cf9` [HIGH | tier-2-multiple] [10.1] One query for each order
- **Where:** `src/orders.js:11` (unit `u002`)
- **What:** Check `10.1` (`planted`) — confidence `high`
- **Path:** src/server.js -> src/orders.js:11
- **Evidence:** src/orders.js:11 runs for every request
- **Expected gain:** measure with the repository benchmark
- **Risk:** result order
- **Fix:** see the check
- **Second check:** `confirmed` — the path is hot and has no mitigation (`src/orders.js:11`)

### `P-a007dc4035` [MEDIUM | tier-2-multiple] [9.3] Price cache has no bound
- **Where:** `src/pricing.js:5` (unit `u003`)
- **What:** Check `9.3` (`planted`) — confidence `medium`
- **Path:** src/server.js -> src/pricing.js:5
- **Evidence:** src/pricing.js:5 runs for every request
- **Expected gain:** measure with the repository benchmark
- **Risk:** result order
- **Fix:** see the check
- **Second check:** `confirmed` — the path is hot and has no mitigation (`src/pricing.js:5`)

## Refuted and negligible (1)

- `P-26455df60d` (refuted, [2.1]) `src/shipping.js:11` — Nested loop over countries: nine fixed entries
