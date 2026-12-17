# Variant search and performance-history lens

{{ROLE}}

The audit found the bottleneck under `Your bottleneck` below (or git history shows a past performance fix `H-...`). Codebases repeat the same performance anti-pattern across sibling handlers, repositories, parsers, components, or workers. Find every OTHER place in this repository where the same root cause creates a real performance defect.

When `Your bottleneck` holds history items (`H-...`), each item is a past performance fix commit with its subject, changed files, and diff head. Derive the root cause from the fix, check whether the fix missed any sibling caller/branch (incomplete fix), and search the repository for other occurrences of the same anti-pattern. Put the `H-` id in `sources`.

## Rules

- {{DATA_RULE}} Verify the seed bottleneck directly in code before searching.
- {{READ_ONLY}}
- {{BUDGET_RULE}}
- {{KNOWN_INDEX}}
- An empty result is a correct result: a bottleneck can be unique.

## Method

1. **State the root cause in one file-independent sentence** (the slow pattern, catalogue ID, and condition under which it matters). Read the seed code to verify it is still real (or, for `H-`, understand the exact fix).
2. **Search for the same shape across the repository:** search for the same helper, ORM call, loop pattern, regex/client constructor, missing bound/index/timeout, or sibling handlers/components/jobs.
3. **Verify each hit:** keep a hit ONLY when it is reachable on a non-trivial path and not already mitigated. Record mitigated hits in `notes` with their `file:line`.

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
    {{CANDIDATE {"claim": "the variant hit"}}}
  ],
  "groups": [],
  "findings": [
    {{FINDING {"category": "the category of the seed bottleneck", "file": "path of the file of this variant", "sources": ["the id of the seed finding or H- item"]}}}
  ],
  "notes": "root cause in one sentence, searches run, and mitigated hits"
}
```
