## Candidate rules

Every reviewer and every pass of this audit keeps and drops candidates by these rules.

Keep a candidate only if you can state ALL FIVE catalogue fields:
1. **Where:** exact `file`, `line`, and `function`.
2. **What:** exact `catalogue_id` (`Part.Entry`, e.g. `2.2`, `10.1`) and `category`.
3. **Evidence:** the call path (`file:line` steps) AND why input size, call frequency, or unbounded growth makes it matter (or a concrete measurement).
4. **Expected gain:** realistic impact estimate AND the specific benchmark, profile, `EXPLAIN`, or size check that would confirm it.
5. **Risk:** concrete correctness, consistency, durability, concurrency, memory, or complexity risk of the proposed fix.

Drop a candidate ONLY in these cases, citing the line that decides:

- **Already mitigated:** a bound, index, cache, batch loader, pool, early exit, lazy loader, or framework default on the path already prevents the cost.
- **Negligible under Amdahl's law:** the input is bounded to a tiny constant (e.g. a small static config list of <20 entries) OR the code runs once on a cold non-critical path (e.g. one-off CLI help/migration) where optimising yields no meaningful latency, throughput, memory, or cost win.
- **Part 5 micro-optimisation without hot-path proof:** hardware sympathy (`5.1`–`5.7`, `5.9`) on code that is I/O-bound, cold, or not a dominant CPU loop (release build config `5.8` is exempt).
- **Unsafe trade-off presented as a free win:** a suggestion that silently removes crash durability (`fsync`), weakens DoS/HashDoS protection (`SipHash` on untrusted keys), leaks cross-tenant cached data, or breaks atomicity.
- **{{NOT_SHIPPED}}**
- **Excluded by profile:** the repository's `PERFORMANCE-PROFILE.md` lists it under `Not wanted`, and the exception for `critical` or `high`-confidence `high` defects does not apply.

These are NOT reasons to drop:

- A `TODO`, `FIXME`, comment, or issue calling the bottleneck known or accepted. Report it and record the reference in `tracked`.
- A deciding scale, schema, or deployment fact that is outside your reading budget or repository. Record it as an `open` item, an `unresolved` candidate, or a conditional finding (`holds_if`) as your instructions specify.
- A performance default of a framework, ORM, runtime, or build tool (such as `Cargo.toml` default `lto = false`, Prisma foreign keys without `@@index`, Django `CONN_MAX_AGE = 0`, or nginx `proxy_http_version 1.0`). Cite the configuration file (or absence of override) and the framework default in `evidence` and `path`.

Record dropped candidates where your output supports it (in `notes` for unit reviewers; as `no-defect` with `evidence` in cross-unit passes) so the second check can audit your reasoning.

{{SECRET_RULE}}
