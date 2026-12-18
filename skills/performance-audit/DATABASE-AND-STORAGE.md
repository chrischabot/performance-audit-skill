# Part 10: Database and Storage
Signals: sql, order_?by, group_?by, create_?index, find_?many, find_?one, find_?first, find_?unique, insert_?many, update_?many, select_?related, prefetch_?related, objects\.all, objects\.filter, migration, prisma, drizzle, sequelize, typeorm, knex, sqlalchemy, django, activerecord, gorm, sqlx, diesel, rusqlite, postgres, mysql, sqlite, mongo, dynamo, clickhouse, transaction, materialized, vacuum, tombstone, dataloader, select\b[^;]{1,300}?\bfrom, insert\s+into, update\s+\w+\s+set, delete\s+from, create\s+table, find_?by_?id, find_?all, jpa, hibernate, jdbc*, transactional, entitymanager, \w+repository, dbcontext, _context\.\w+, iqueryable, savechanges*, tolistasync, firstordefaultasync, pgx*, query_?row*, exec_?context, cursor\.execute, execute_?many, bulk_?create
Weak signals: select, insert, update, delete, join, where, limit, offset, count, index, begin, commit, partition, replica, schema, cursor, query, to_?list, include, row, rows, shard, isolation
Path signals: db, database, sql, query, repo, repository, model, models, schema, migration, orm, storage, dao, entity, prisma, drizzle, views\.py

#### When to use this file

Reach for this file whenever code queries, writes, models, indexes, migrates, or pools connections to relational, document, key-value, wide-column, or analytical storage engines. Database and storage issues routinely yield 5x–100x speedups when fixed.

## Core discipline (include in every agent prompt for this domain)

```
- Count database round trips per request or job first (`[10.1]`, `[10.5]`, `[10.16]`).
- Cross-reference every hot `WHERE`, `JOIN`, and `ORDER BY` predicate against schema/migration index definitions — never guess that an index exists or is missing without checking the schema files.
- If the schema or query plan is not in the repository, record an `open` condition or `holds_if` naming the exact table, predicate, and `EXPLAIN (ANALYZE, BUFFERS)` check needed.
- Account for write amplification, lock duration, and replication lag before proposing new indexes, denormalisation, or read replicas.
```

## Query patterns, indexing, and over-fetching performance classes
Signals: select, query, find, where, join, loop, map, foreach, resolver, include, eager, lazy, dataloader, index, order_by, offset, limit, cursor, paginat*, count, distinct, explain, like, lower, cast, objects, filter, all, select_related, prefetch_related, orm, django, prisma, sqlalchemy

**[10.1] N+1 queries**
Loading a list and then issuing one further query per item turns one round trip into many. Look for queries inside loops, for lazy-loading relationships traversed while iterating, and for per-field resolvers (e.g., GraphQL) that each fetch their own data. A join, an `IN` query over the collected keys, or a batching data loader replaces the many with one.

**[10.2] Index design**
An index turns a scan into a seek, but each one slows writes and consumes space. Look for frequent filters, joins, and orderings on columns without an index, for composite indexes whose column order does not match the queries (leftmost prefix / equality before range), for queries that could be answered from a covering index without touching the rows, and for indexes that are never used and merely tax every write.

**[10.3] Query plan review**
The database's plan shows what it will actually do. Run the plan explainer (`EXPLAIN (ANALYZE, BUFFERS)` or equivalent) on every significant query against production-sized data, and look for full table scans, for sorts and hash operations that spill to disk, for row estimates that are badly wrong, for implicit type conversions that disable an index, and for functions applied to indexed columns in predicates (e.g., `LOWER(email) = ...` without a functional index).

**[10.4] Over-fetching and pagination**
Retrieving more rows or columns than are needed wastes work at every layer. Look for `SELECT *` where a few columns are used (especially when wide text/JSON/blob columns exist), for queries without a `LIMIT` that return unbounded results, for filtering or aggregation done in application code after fetching everything, and for `OFFSET`-based pagination on large tables, which scans and discards the skipped rows and should be replaced with keyset (cursor) pagination.

**[10.16] Pushing computation to the data**
Moving data to the code is slower than moving the question to the data. Look for joins, filters, sorts, and aggregations performed in application memory over rows fetched from the database, and for multi-step read-modify-write sequences that a single statement, a conditional update, or a stored procedure could perform in one round trip.

**[10.17] Counting and aggregation**
Exact counts over large tables are surprisingly costly in many engines (especially MVCC stores), because every row must be visited. Look for `COUNT(*)` on large tables used to render pagination or badges, and for distinct counts over high-cardinality columns; maintained counters, estimates from table statistics, or approximate sketches usually meet the real need.

## Writes, transactions, and connection pooling performance classes
Signals: insert, update, upsert, bulk, batch, copy, prepared, statement, transaction, begin, commit, rollback, isolation, serializable, lock, for_update, counter, pool, max_connections, pgbouncer, idle

**[10.5] Write batching and prepared statements**
Individual inserts each pay for a round trip, a parse, and often a commit. Look for rows inserted or updated one at a time in loops where a multi-row statement or bulk-load path (`COPY`, `insertMany`, `executemany`) exists, for each statement committed separately where one transaction would group them, and for queries re-parsed on every execution where a prepared statement would be planned once.

**[10.6] Transaction scope and isolation**
Long transactions hold locks, retain old row versions (causing bloat), and block maintenance. Look for transactions held open across remote calls or user interaction, for more work inside the transaction than requires atomicity, for an isolation level stricter than the operation needs, and for single rows such as global counters or sequence records that every transaction must update.

**[10.7] Connection pool sizing**
A database does its best work with a modest number of active connections, and more than that causes contention inside it. Look for pools so large that the database thrashes, for pools so small that requests queue while the database sits idle, for connections held while the application does unrelated work, and for many application instances whose pools sum to more than the database can serve.

## Schema, storage engine, scaling, and lifecycle performance classes
Signals: schema, normaliz*, denormaliz*, jsonb, blob, document, lsm, btree, rocksdb, leveldb, compaction, column, analytics, olap, materialized, summary, view, partition, shard, skew, replica, read_replica, lag, encode, compress*, soft_delete, deleted_at, retention, archive, vacuum, bloat, tombstone

**[10.8] Data model fit**
The shape of the data should match the way it is read and written. Look for heavily normalised schemas that require many joins on the hottest read path, where controlled denormalisation would help; for document-style blobs that are fetched whole and rewritten whole to change one field; and for a mismatch between the natural access pattern (by key, by range, by relationship, by full-text) and the kind of store in use.

**[10.11] Materialised views and precomputed aggregates**
A value that is expensive to compute and read often can be maintained as data changes instead of derived on each read. Look for dashboards, counts, rankings, and summaries computed by aggregating large tables on every request, and replace them with materialised views, summary tables, or incrementally maintained counters.

**[10.12] Partitioning, skew and hot partitions**
Partitioning spreads data and load across nodes, but only when the key distributes evenly. Look for partition keys such as a timestamp, a monotonically increasing identifier, or one very large tenant that send most traffic to a single partition, and for queries that lack the partition key and must therefore be scattered to every partition and gathered.

**[10.13] Replication and read scaling**
Read replicas multiply read capacity at the cost of replication lag. Look for read-heavy workloads sending everything to the primary, and when proposing replicas identify the reads that must observe the user's own recent writes, which need routing to the primary or a consistency token.

**[10.14] Encoding of stored data**
The format in which records are stored affects size, speed, and the ability to evolve. Look for large text-encoded documents stored where a compact binary encoding with a schema would be much smaller, for field names repeated in every record, for columns that would compress well left uncompressed, and for numeric and temporal data stored as strings.

**[10.15] Data lifecycle and bloat**
Data that is never removed makes every operation slower. Look for tables and logs that grow without a retention policy, for soft-deleted rows that outnumber live ones (without partial indexes excluding them), for dead tuples and tombstones accumulating because maintenance is not keeping pace, and for old data that could be archived to cheaper storage or dropped a partition at a time.

## More performance classes

**[10.9] Storage engine fit**
Signals: lsm, rocksdb, leveldb, pebble, cassandra, scylla, btree, compaction, write_amplification, read_amplification, wal
Log-structured merge trees favour write throughput and pay for it in compaction and read amplification, while B-trees give more predictable reads and update in place. Look for write-heavy workloads on an engine struggling with random writes, for read-latency spikes that coincide with compaction, and for write amplification wearing storage or consuming I/O budget.

**[10.10] Row and column orientation**
Signals: olap, analytics, report, reporting, warehouse, parquet, clickhouse, duckdb, bigquery, aggregate, group_by, scan
Transactional queries touch whole rows by key, whereas analytical queries scan a few columns across very many rows and run far faster on column-oriented storage. Look for heavy reporting or aggregation queries running against the transactional database, where they compete with user-facing traffic, and consider a separate analytical store fed by replication or change capture.

## Universal moves (apply across the above)

- Inspect every ORM loop, GraphQL field resolver, and repository helper for hidden per-item queries (`[10.1]`) and per-item inserts/updates (`[10.5]`).
- Inspect every transaction block (`BEGIN` / `$transaction` / `@transactional`) for HTTP calls, queue publishes, or slow computation inside the open transaction (`[10.6]`).
- Check every list endpoint for `LIMIT`, keyset vs `OFFSET` pagination (`[10.4]`), and `COUNT(*)` over large tables (`[10.17]`).
- Check migrations/schemas for missing indexes on foreign keys and hot filter/sort columns, and for functions wrapping indexed columns in `WHERE` clauses (`[10.2]`, `[10.3]`).

## Validation rules (apply before reporting ANY finding here)

1. For `[10.1]` (N+1) and `[10.5]` (write batching), trace the loop to confirm the query executes per element and is not already batched by an ORM loader/eager-load option.
2. For `[10.2]` (missing index), check the repository's schema/migration files before reporting; if schema lives outside the repository, make it a conditional finding (`holds_if`) or `open` item.
3. For `[10.6]` (transaction scope), confirm that moving work outside the transaction preserves required atomicity and isolation; state rollback/consistency implications in `risk`.
4. Confirm query-plan improvements with `EXPLAIN (ANALYZE, BUFFERS)` on realistic table sizes during validation or apply mode.
