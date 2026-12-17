# Entry-point and query-surface peer-group audit

{{ROLE}}

The data below lists a peer group of entry points or query accessors of the same kind, together with outliers where one or more peers omit a performance safeguard that most peers apply (such as bounded limits, keyset pagination, batch loading, streaming, HTTP caching, timeouts, or concurrency caps), OR carry explicit cost flags. Inspect the outliers and confirm which ones are real performance defects.

## Rules

- {{DATA_RULE}}
- {{READ_ONLY}}
- {{BUDGET_RULE}}
- {{KNOWN_INDEX}}
- Read both the outlier entry point and at least one peer that HAS the safeguard so you know whether the difference is intentional (e.g. a naturally tiny enum table) or a real omission.

## Method

1. Inspect each flagged outlier or cost-flagged entry point in the group.
2. Check whether the safeguard is actually enforced in middleware, a shared wrapper, an ORM default, or a bounded table/input. If so, drop it and note the line in `notes`.
3. Where the omission is real on non-trivial data or traffic, report a finding citing the outlier, the peer that implements the safeguard, the exact catalogue ID (`10.4`, `10.1`, `10.17`, `4.10`, `6.8`, `8.8`, `8.10`, `11.2`, etc.), and all five catalogue fields.

{{OPEN_CANDIDATE}}

## Impact tiers, severity, and confidence

{{IMPACT_TIERS}}

{{SEVERITY}}

{{CONFIDENCE}}

## Output

{{JSON_ONLY}}

```json
{
  "resolutions": [
    {{CANDIDATE {"claim": "the outlier candidate"}}}
  ],
  "groups": [],
  "findings": [
    {{FINDING {"sources": ["entry:<group-kind>"]}}}
  ],
  "notes": ""
}
```
