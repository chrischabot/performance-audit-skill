Do this batch as `<out>/apply/INSTRUCTIONS.md` says. Read that file once, before your first batch: it also has the performance profile.

=== OPTIMISATION BATCH DATA ===

## Batch `a001`

- Plan ID: `<plan-id>`
- Target file(s): `src/catalog.js`
- Priority tier: `tier-1-order-of-magnitude` | Top severity: `high`
- Check IDs: `2.2`
- Before editing: `node "$SKILL_DIR/apply/snapshot.cjs" --plan "<out>/apply/apply-plan.json" --batch a001 --repo "<out>/repo" --action save`
- To measure: `node "$SKILL_DIR/apply/run-bench.cjs" --plan "<out>/apply/apply-plan.json" --batch a001 --repo "<out>/repo" --before "<old version>" --after "<new version>"`
- To revert: `node "$SKILL_DIR/apply/snapshot.cjs" --plan "<out>/apply/apply-plan.json" --batch a001 --repo "<out>/repo" --action restore`
- To keep: `node "$SKILL_DIR/apply/snapshot.cjs" --plan "<out>/apply/apply-plan.json" --batch a001 --repo "<out>/repo" --action patch`
- Detected test/benchmark tooling: test: npm test (node --test)

## Findings in this batch

```json
[
  {
    "id": "P-d0c3f2b749",
    "step": "unit review",
    "severity": "high",
    "confidence": "high",
    "catalogue_id": "2.2",
    "category": "planted",
    "impact_tier": "tier-1-order-of-magnitude",
    "title": "Every row scans the whole result",
    "file": "src/catalog.js",
    "line": 9,
    "function": "",
    "path": "src/server.js -> src/catalog.js:9",
    "evidence": "src/catalog.js:9 runs for every request",
    "expected_gain": "measure with the repository benchmark",
    "risk": "result order",
    "fix": "see the check",
    "check": {
      "verdict": "confirmed",
      "severity": "high",
      "reason": "the path is hot and has no mitigation",
      "evidence": "src/catalog.js:9"
    },
    "tracked": null,
    "holds_if": null,
    "first_seen": "<commit>",
    "location_check": {
      "status": "ok"
    },
    "also": []
  }
]
```

=== END OF OPTIMISATION BATCH DATA ===
