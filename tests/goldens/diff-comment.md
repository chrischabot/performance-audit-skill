# Performance diff review

**Status:** FAIL (1 blocking) | **Findings:** 1

### [BLOCKING] (HIGH / tier-2-multiple) [10.1] A second query for each order
- **Where:** `src/orders.js:12` (amplified)
- **What:** Check `10.1` (`planted`) — confidence `high`
- **Path:** src/server.js -> src/orders.js:12
- **Evidence:** src/orders.js:12 runs for every request
- **Expected gain:** measure with the repository benchmark
- **Risk:** result order
- **Fix:** see the check
