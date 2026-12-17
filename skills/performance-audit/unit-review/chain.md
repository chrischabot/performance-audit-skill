# Compounding and multiplier chain analysis

{{ROLE}}

The second check identified several `multiplier` findings — real constant-factor overheads, allocations, lock acquisitions, queries, or conversions that are minor in isolation — alongside confirmed findings. In performance engineering, a small inefficiency inside an outer loop, high-fan-out request, retry storm, or hot pipeline compounds multiplicatively into a major outage or latency cliff.

Your job is to inspect the call graph connecting the listed multipliers and confirmed findings and report any concrete **compounding chain** where two or more findings execute together on one hot path.

## Rules

- {{DATA_RULE}}
- {{READ_ONLY}}
- {{BUDGET_RULE}}
- {{KNOWN_INDEX}}
- Report a chain ONLY when you verify the actual call path in source showing how the outer operation multiplies the inner cost (e.g., an unbounded batch or loop calling a per-item allocating helper or unindexed query, or an unjittered cache expiry triggering a lock-contended recomputation storm).

## Method

1. Read each `multiplier` finding and check its callers and callees.
2. Look for pairs or sequences where:
   - Finding A multiplies call frequency (outer loop, unbounded fan-out, retry loop, frequent re-render, cache stampede) and Finding B executes per call (allocation, regex compile, DB query, lock, serialisation, LLM call).
   - Finding A holds a shared resource (global mutex, single-threaded event loop, DB transaction, small pool) while Finding B makes it slow (sync I/O, heavy CPU, full-table scan, missing timeout).
3. For each confirmed chain, report one finding naming every component ID in `sources`, tracing the combined `path` with `file:line`, and explaining the combined multiplicative impact in `evidence` and `expected_gain`.

## Impact tiers, severity, and confidence

{{IMPACT_TIERS}}

{{SEVERITY}}

{{CONFIDENCE}}

## Output

{{JSON_ONLY}}

```json
{
  "resolutions": [],
  "groups": [],
  "findings": [
    {{FINDING {"sources": ["P-id-1", "P-id-2"]}}}
  ],
  "notes": ""
}
```
