# Final Performance & Efficiency Audit Report

- **Commit:** `<commit>`
- **Scope:** the repository
- **Passes run:** round1, entry, hotpath, variants
- **Ran, nothing to do:** chains, history
- **Summary:** 3 findings (3 confirmed, 0 unclear), 0 multipliers, 1 owner questions, 1 refuted/negligible

## 1. Findings (3)

### `P-d0c3f2b749` [HIGH | tier-1-order-of-magnitude] [2.2] Every row scans the whole result
- **Where:** `src/catalog.js:9` (from unit review)
- **What:** Check `2.2` (`planted`) | Confidence: `high` | Second check: `confirmed`
- **Path:** src/server.js -> src/catalog.js:9
- **Evidence:** src/catalog.js:9 runs for every request
- **Expected gain:** measure with the repository benchmark
- **Risk:** result order
- **Fix:** see the check
- **Second-check note:** the path is hot and has no mitigation (`src/catalog.js:9`)

### `P-a98b5e6cf9` [HIGH | tier-2-multiple] [10.1] One query for each order
- **Where:** `src/orders.js:11` (from unit review)
- **What:** Check `10.1` (`planted`) | Confidence: `high` | Second check: `confirmed`
- **Path:** src/server.js -> src/orders.js:11
- **Evidence:** src/orders.js:11 runs for every request
- **Expected gain:** measure with the repository benchmark
- **Risk:** result order
- **Fix:** see the check
- **Second-check note:** the path is hot and has no mitigation (`src/orders.js:11`)

### `P-a007dc4035` [MEDIUM | tier-2-multiple] [9.3] Price cache has no bound
- **Where:** `src/pricing.js:5` (from unit review)
- **What:** Check `9.3` (`planted`) | Confidence: `medium` | Second check: `confirmed`
- **Path:** src/server.js -> src/pricing.js:5
- **Evidence:** src/pricing.js:5 runs for every request
- **Expected gain:** measure with the repository benchmark
- **Risk:** result order
- **Fix:** see the check
- **Second-check note:** the path is hot and has no mitigation (`src/pricing.js:5`)

## 2. Multipliers (0)

None.


## 3. Facts for the owners (1)

- `O-001` [round1] (`src/server.js:16`): how many product IDs are asked for in a day

## 4. Refuted and negligible (1)

- `P-26455df60d` (refuted, [2.1]) `src/shipping.js:11` — Nested loop over countries: nine fixed entries

---
_Note: Read-only audit findings are source-grounded candidates. Follow `MEASUREMENT-AND-METHOD.md` and `APPLY-OPTIMIZATIONS.md` in the skill directory to benchmark baselines and verify every optimisation before merging._
