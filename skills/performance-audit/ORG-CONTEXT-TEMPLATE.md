# Performance context: <organisation or repository name>

<!--
A template for the optional organisation context file of this skill (org-context.cjs). Copy it to
`.performance-audit/context.md` in a repository, or pass its path with `--org-context <file>` to
unit-review/plan-units.cjs, diff-review/build-packet.cjs, and unit-review/cross-unit.cjs.

Each `## ` section is one topic. The `Signals:` line under its heading holds the words that select the topic, in
lower case, with `_` for a word break: a word matches each word of the code that starts with it. A packet gets the
topics whose words its code uses most, at most 2 KB in all. Put production workload facts, scale numbers, or
topology constraints that a reviewer cannot read in the code. The skill does not read comments, and a topic without
a valid Signals: line is not used.

Replace each topic below with your own, and delete the topics that you do not use.
-->

## <Production input sizes and cardinalities>
Signals: replace_me, replace_me_too
- <Typical and 99th-percentile counts for key domain collections, rows per table, payload sizes, and tenant fan-out.> Does this code assume small counts that are actually 10^4–10^6 in production?

## <Hot request paths and call frequencies>
Signals: replace_me, replace_me_too
- <Which endpoints, RPCs, workers, or loops account for >80% of CPU, memory, or database load, and their approximate QPS.> Prioritize findings on these paths and discount cold admin/migration paths.

## <Database, cache, and queue topology>
Signals: replace_me, replace_me_too
- <Engine versions, read-replica lag tolerance, connection-pooler layer (e.g. PgBouncer), Redis tiering, broker partition counts, and cross-region hops.> Check whether queries, transactions, and cache lifetimes match this topology.

## <Platform limits and cost drivers>
Signals: replace_me, replace_me_too
- <Memory ceiling per container/worker, serverless CPU/subrequest caps, LLM token/latency budgets, or billing dimensions.> Focus on candidates that move these concrete budgets.
