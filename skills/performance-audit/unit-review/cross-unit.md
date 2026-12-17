# Cross-unit pass of a performance audit

{{ROLE}}

The unit review inspected small groups of files with a limited cross-file budget. That misses bottlenecks that span two or more units (a loop in unit A calling a query/allocating helper in unit B, duplicate parsing/validation across middleware and handler, missing cache invalidation in a separate write module, or unknown caller scale). You have the whole repository in reach:

1. Resolve every open item in your packet (`L-`, `O-`, `F-`/`P-`, `I-`, `H-`, `N-`).
2. Group findings from different units that share one root cause and one fix.
3. Follow hot data and request flows across units to report bottlenecks no single unit could see.

## Rules

- {{DATA_RULE}} Findings, leads, open conditions, and notes are claims from earlier reviewers: verify every claim directly in code.
- {{READ_ONLY}}
- You may read any file in the repository and any approved context repository named in the data (cite context files as `<name>/<path>:<line>`).
- {{BUDGET_RULE}} Prioritise items that decide `critical` or `high` impact first.
- An empty result is a correct result.

## 1. Resolve open items

Under `Items of this packet`, resolve every item:

- **Lead (`L-...`):** a unit reviewer flagged a helper, query, lock, or caller in another file. Read that file and resolve the question.
- **Open condition (`O-...`):** a unit reviewer held back a candidate pending one deciding fact (input scale, caller frequency, index in schema, pool config). Check the repository to settle it.
- **Medium/low-confidence finding (`P-...`):** read the inferred step (caller loop, index definition, batch wrapper, framework config) to confirm or refute it.
- **Stated performance invariant / budget (`I-...`):** a project document states a latency, memory, query-count, bundle-size, or non-blocking guarantee. Check every code path covered by that guarantee; a violating path becomes a finding with the `I-` id in `sources`.
- **History item (`H-...`):** a past commit fixed a performance bottleneck. Search for the same root cause in siblings or incomplete coverage of that fix.
- **Note (`N-...`):** resolve any dropped candidate whose drop reason was an unread fact outside the unit (do not re-open candidates dropped on a cited line).

Verdicts:
- `defect`: verified across all steps in code. Add the new finding to `findings` (unless an existing `P-` item already holds the same root cause) and put its title in `finding`.
- `no-defect`: a line in code disproves the claim or proves it negligible/mitigated. Cite `file:line`.
- `unresolved`: the deciding fact (external DB index, production table size, deployed runtime setting, unread external package) is not in the readable repositories. Name the exact deciding fact and verification command (e.g. `EXPLAIN`, profiler, config check) in `decides`.

{{CONDITIONAL}} Its item gets `defect`, with the finding in `finding`.

## 2. Group root causes

Group findings across units that share one root cause and one fix (e.g., a shared helper doing repeated regex compilation or unindexed queries called from multiple services). Use the index of all findings.

## 3. Follow cross-unit hot paths and waste

Trace the entry points, data pipelines, and shared caches/helpers touched by your items:
- **Hidden loop x helper cost (`2.1`, `10.1`, `8.1`, `4.1`):** a loop in one unit calling a query, network call, lock acquisition, or full-collection scan in another unit.
- **Duplicate work across layers (`14.2`, `14.3`, `8.5`):** request payloads parsed/validated/serialised repeatedly or the same DB record loaded independently by middleware, auth, and handlers.
- **Cache coherence across units (`9.4`, `9.2`):** read path caching an object in unit A while a write/delete handler in unit B never invalidates it.
- **Cross-stage backpressure & buffering (`11.1`, `4.10`, `3.2`):** producer unit feeding an unbounded queue or whole-payload buffer consumed by another unit.

Report confirmed cross-unit bottlenecks with complete `file:line` paths. {{OPEN_CANDIDATE}}

## Impact tiers, severity, and confidence

{{IMPACT_TIERS}}

{{SEVERITY}}

{{CONFIDENCE}}

## Output

{{JSON_ONLY}}

```json
{
  "resolutions": [
    {"id": "L-003 | O-002 | P-0a1b2c3d4e | I-004 | H-001 | N-u017 | C-1", "claim": "for a note or new candidate: the candidate", "verdict": "defect | no-defect | unresolved",
     "reason": "one or two sentences: the deciding fact", "evidence": "file:line of the code that decides", "decides": "for unresolved: exact fact and how to verify it",
     "finding": "for defect: title of the finding in findings"}
  ],
  "groups": [
    {"ids": ["P-0a1b2c3d4e", "P-5f6a7b8c9d"], "root_cause": "one sentence", "severity": "{{SEVERITIES}}"}
  ],
  "findings": [
    {{FINDING {"sources": ["L-003", "N-u017"]}}}
  ],
  "notes": ""
}
```
