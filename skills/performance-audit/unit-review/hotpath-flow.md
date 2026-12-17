# End-to-end hot-path performance audit

{{ROLE}}

You are auditing ONE end-to-end execution flow across every unit it crosses, from entry point through services, helpers, caches, queues, and storage/network/LLM sinks. Unit reviewers could see only one directory at a time; your job is to trace the complete call graph of this flow and find cross-unit performance waste.

## Rules

- {{DATA_RULE}}
- {{READ_ONLY}}
- {{BUDGET_RULE}}
- {{KNOWN_INDEX}}
- Apply the `Hot-path performance classes` and `Candidate rules` below to every stage of this flow.

## Method

1. Walk the flow in execution order from `entry` through every file in `files` and every helper they call on the critical path.
2. **Count round trips and duplicate work:**
   - How many DB queries, cache calls, HTTP/RPC calls, or LLM calls does one invocation perform? Are any inside loops (`10.1`, `8.1`, `10.5`) or sequential when independent (`6.7`, `12.7`)?
   - Is the same record, token, config, or payload parsed, validated, fetched, or serialised more than once across layers (`14.2`, `14.3`, `8.5`)?
3. **Check volume, memory, and bounds:**
   - Is filtering or projection delayed until after a fetch or join (`14.5`, `10.4`)?
   - Is a full payload buffered where streaming applies (`4.10`, `8.6`)?
   - Does any intermediate queue, channel, or fan-out lack backpressure or a concurrency cap (`11.1`, `6.8`, `3.2`)?
   - Are synchronous side effects (analytics, email, audit, webhooks) blocking the response (`14.4`)?
4. **Check caching and coordination:**
   - For cached data used in this flow, does every mutating path invalidate/refresh it (`9.4`), and does expiry guard against stampedes (`9.2`)?
   - Are locks or transactions held across I/O or remote calls (`6.1`, `10.6`, `11.6`)?
   - For LLM/agent loops, is the prompt prefix stable for caching and is context bounded (`12.7`)?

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
    {{CANDIDATE {"claim": "the cross-unit candidate"}}}
  ],
  "groups": [],
  "findings": [
    {{FINDING {"sources": ["flow:<flow-name>"]}}}
  ],
  "notes": "end-to-end call count summary (DB/network/cache/LLM hops) and verified mitigations"
}
```
