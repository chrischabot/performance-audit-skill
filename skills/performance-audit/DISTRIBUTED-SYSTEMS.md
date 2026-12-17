# Part 11: Distributed Systems and Data Flow
Signals: queue, broker, kafka, sqs, rabbitmq, nats, pubsub, consumer, producer, partition, offset, backpressure, rate_?limit, throttle, admission, load_?shed, batch, idempotency, dedup, quorum, consensus, raft, distributed_?lock, redlock, two_?phase, 2pc, saga, outbox, cdc, debezium, fan_?out, circuit_?breaker, bulkhead, deadline, autoscale, hpa, dlq, dead_?letter
Path signals: queue, worker, consumer, producer, broker, kafka, pubsub, pipeline, stream, distributed, sync, rpc, service, gateway, mesh, infra

#### When to use this file

Reach for this file when code coordinates across multiple processes, services, queues, brokers, or stores: event pipelines, message consumers, distributed locks, dual writes, fan-out feeds, rate limiters, circuit breakers, or microservice chains. Distributed inefficiencies cause cascading failures, unbounded lag, and orders-of-magnitude latency inflation.

## Core discipline (include in every agent prompt for this domain)

```
- Every queue or channel between stages must have an explicit capacity bound and an overload policy (backpressure, shedding, or spilling).
- Treat cross-service RPCs, consensus, distributed locks, and 2PC as orders of magnitude slower than local calls — flag them whenever they sit on a hot request path.
- Never relax consistency, idempotency, or durability guarantees without stating the exact failure mode and data-consistency risk in `risk`.
```

## Backpressure, admission control, and batching performance classes (subagent_type: `general`)
Signals: queue, channel, buffer, backpressure, bounded, unbounded, rate_limit, concurrency_limit, admission, shed, timeout, deadline, cancel, batch, flush, consumer, broker, kafka, sqs, partition, lag, dlq

**[11.1] Backpressure and bounded queues**
Every queue between a producer and a consumer must have a bound and a policy for when the bound is reached, or else a slow consumer turns into unbounded memory growth and unbounded latency. Look for in-memory queues, channels, and buffers with no capacity limit between stages, and for producers that receive no signal when consumers fall behind.

**[11.2] Load shedding and admission control**
A system offered more work than it can do must refuse some of it, since otherwise it does all of it slowly and may collapse. Look for the absence of rate limits, concurrency limits, or queue-depth limits at entry points, for work that continues on requests whose callers have already timed out, and for an inability to tell essential traffic from deferrable traffic under overload.

**[11.3] Batching against latency**
Grouping items into batches amortises fixed costs but makes each item wait for the batch. Look for per-item processing where the fixed overhead per call dominates, and introduce batching bounded by both a size and a time limit; look also for batches so large or so slow to fill that they add needless delay.

**[11.8] Message queue consumption**
Throughput through a broker depends on how messages are fetched, acknowledged, and parallelised. Look for consumers that fetch and acknowledge one message at a time, for too few partitions to allow parallel consumption, for consumer lag that grows under normal load, and for a single failing message that blocks its partition because there is no dead-letter path.

## Coordination, consistency, and data-flow topology performance classes (subagent_type: `general`)
Signals: idempotency, dedup, consensus, quorum, linearizable, strong_consistency, distributed_lock, redlock, lease, 2pc, two_phase, fanout, fan_out, dual_write, outbox, cdc, change_stream, index, microservice, forward, proxy

**[11.4] Idempotency and deduplication cost**
Reliable delivery means messages may arrive more than once, so consumers must tolerate duplicates. Look for heavyweight machinery such as distributed transactions used to prevent duplicates where an idempotency key and a conditional write would do, and for deduplication stores that grow without bound.

**[11.5] Consistency level**
Strong consistency requires coordination, which costs latency and availability. Look for linearisable or quorum reads used for data where a slightly stale answer would be perfectly acceptable, for synchronous cross-region replication on paths that do not need it, and for strict global ordering imposed where ordering per key would suffice.

**[11.6] Coordination avoidance**
Consensus, distributed locks, and two-phase commit are among the slowest operations a distributed system performs. Look for them on the hot path: a distributed lock taken per request, a coordination service consulted on every operation, or cross-service transactions for routine writes. Partitioning ownership so that a single node decides, using leases, or designing operations to commute removes the need.

**[11.7] Fan-out on write versus fan-out on read**
A derived view can be assembled when data is read or maintained when data is written, and the right choice depends on the ratio of reads to writes and on the distribution of fan-out. Look for read paths that gather and merge from many sources on every request, and for write paths that eagerly update an enormous number of derived records for a few high-fan-out entities.

**[11.9] Derived data and change capture**
Keeping several stores in agreement through dual writes from application code is both slow and prone to divergence. Look for code that writes the same change to a database, a search index, and a cache in sequence, and consider treating one store as the source of truth and deriving the others from its change stream (transactional outbox / CDC).

**[11.10] Service granularity**
A function call takes nanoseconds and a remote call takes milliseconds, so a boundary drawn through a tight interaction is costly. Look for services that exchange many calls to complete one user request, for data repeatedly serialised to cross a boundary between components that are always deployed together, and for intermediaries that merely forward.

## Cascading failures and scaling performance classes (subagent_type: `general`)
Signals: circuit_breaker, bulkhead, pool, downstream, deadline, propagate, context, cancel, autoscale, scaling, hpa, warm, startup, bottleneck, single_point

**[11.11] Cascading-failure protections**
One slow dependency can consume every thread or connection in its callers and spread the failure. Look for the absence of circuit breakers around remote dependencies, for a single shared pool serving all downstream calls where separate pools (bulkheads) would isolate a failing one, and for missing deadline propagation, so that work continues after the original caller has given up.

**[11.12] Capacity and scaling behaviour**
Resources should follow load without lagging so far behind that latency suffers. Look for scaling triggered by a metric that moves too late, for slow instance start-up that makes scaling ineffective, for fixed over-provisioning where demand is strongly periodic, and for a single unscalable component that caps the whole system.

## Universal moves (apply across the above)

- Trace every message/event pipeline end to end: producer -> broker/queue -> consumer -> downstream store, checking bounds (`[11.1]`), batching (`[11.3]`, `[11.8]`), poison-pill/DLQ handling (`[11.8]`), and idempotency-store retention (`[11.4]`).
- Search request handlers for sequential writes to multiple independent stores (`[11.9]`), per-request distributed locks (`[11.6]`), and missing request-context cancellation/deadline propagation (`[11.2]`, `[11.11]`).

## Validation rules (apply before reporting ANY finding here)

1. For `[11.1]` (unbounded queues), check whether upstream rate limiting or the broker protocol already bounds in-flight messages.
2. For `[11.5]` and `[11.6]` (consistency/coordination), identify what invariant the lock or quorum protects before proposing weaker consistency or partitioned ownership; never silently weaken a correctness invariant.
3. For `[11.10]` (service granularity) and `[11.12]` (scaling), confirm the topology from repository manifests/code or record an `open` / `holds_if` fact when deployment topology lives outside the repo.
