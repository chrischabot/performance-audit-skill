# Part 9: Caching
Signals: cache, lru, lfu, ttl, expire, expiry, memoize, memo, redis, memcached, valkey, stale, revalidate, singleflight, invalidat, evict, hit_?ratio, hit_?rate, miss, warm, preload, bloom, negative_?cache, write_?through, write_?behind, cache_?aside
Path signals: cache, memo, redis, memcache, store, session, cdn, edge

#### When to use this file

Reach for this file when code reads or writes in-process caches, distributed caches (Redis, Valkey, Memcached), memoisation wrappers, edge/CDN caches, or repeatedly recomputes expensive read-mostly values. Caching can cut latency and backend load by multiples — or introduce leaks, stampedes, stale data, and negative ROI when poorly designed.

## Core discipline (include in every agent prompt for this domain)

```
- Always evaluate BOTH sides of a cache: hit ratio and savings versus memory bound, invalidation correctness, stampede behaviour, and serialisation cost.
- An unbounded map used as a cache is a memory leak (`[9.3]` / `[4.5]`).
- Never recommend adding a cache to paper over a broken algorithm or missing database index if fixing the source is simpler and cheaper (`[9.10]`).
- Check every write/update/delete path for invalidation consistency (`[9.4]`).
```

## Cache opportunity, stampede, and resilience performance classes (subagent_type: `general`)
Signals: cache, memo, compute, expensive, config, lookup, stampede, thundering, singleflight, lock, stale, revalidate, ttl, expire, jitter, hot_key, negative, not_found, null, bloom

**[9.1] Missing caches and memoisation**
A result that is expensive to produce, requested repeatedly, and slow to change is a candidate for caching. Look for pure functions called repeatedly with the same arguments, for identical queries or remote calls issued many times within a short window, for derived values recomputed on each access, and for configuration or reference data fetched on every request.

**[9.2] Cache stampede prevention**
When a popular entry expires, every concurrent request misses together and all of them recompute it, which can overwhelm the backend. Look for the plain check, miss, compute, store pattern around expensive operations with no coordination. The remedies are a per-key lock or single-flight so that only one caller recomputes, serving the stale value while one caller refreshes, and probabilistic early refresh before expiry.

**[9.5] Negative caching and cache penetration**
Lookups for things that do not exist bypass a cache that stores only hits, so every such request reaches the backend. Look for repeated queries for absent keys, whether from buggy clients or from hostile ones, and cache the negative result for a short time, or place a Bloom filter in front of the store to reject keys that certainly do not exist.

**[9.6] Synchronised expiry and hot keys**
Entries loaded together with the same lifetime expire together, producing a periodic surge of misses; and a single very popular key can concentrate load on one cache node. Look for uniform lifetimes on bulk-loaded entries, which should be given random jitter, and for individual keys that account for a disproportionate share of traffic, which may need local replication or splitting.

## Bounds, keys, invalidation, and cache architecture performance classes (subagent_type: `general`)
Signals: lru, lfu, max_size, capacity, evict, invalidat, stale, key, hit_ratio, hit_rate, metric, tier, l1, l2, warm, cold_start, preload, serialize, clone, write_through, write_behind, cache_aside

**[9.3] Bounds and eviction policy**
A cache without a limit is a memory leak, and a cache with a poor eviction policy discards what it should keep. Look for caches with no maximum size or lifetime, and check that the policy suits the access pattern: least-recently-used for recency-driven workloads, frequency-aware policies such as W-TinyLFU where a few items are persistently popular, and time-based expiry where freshness is the constraint.

**[9.4] Invalidation and staleness**
A cache is correct only if entries are removed or refreshed when the underlying data changes, or if the staleness it permits is acceptable. Look for write paths that fail to invalidate the entries they affect, for races in which an old value is written to the cache after a newer update, and for lifetimes chosen arbitrarily without reference to how stale the data may safely be.

**[9.7] Key design and hit ratio**
A cache is only as good as its hit ratio. Look for whether the ratio is measured at all, for keys that include irrelevant variation (timestamps, request identifiers, unordered parameters) and therefore never match, for keys that omit a relevant dimension and therefore return wrong data, and for granularity so fine that each entry is used once.

**[9.8] Cache tiers and placement**
Caches can sit in the process, in a shared service, at the edge, or in the client, each with a different latency and consistency. Look for remote cache calls on paths hot enough that a small in-process layer in front would pay for itself, for the same data cached redundantly at several tiers with inconsistent lifetimes, and for per-instance caches where a shared one would raise the hit ratio.

**[9.9] Warm-up and cold start**
A freshly started instance with an empty cache is slow, and a fleet restarted together can overload the backend. Look for deployments that produce a latency spike, for caches that could be preloaded with known-hot entries or persisted across restarts, and for restarts that are not staggered.

**[9.10] Caches that cost more than they save**
Caching adds memory, complexity, and invalidation risk, and is not always a net gain. Look for caches in front of operations that are already cheap, for caches with very low hit ratios, for entries that are serialised and deserialised or deep-copied on every access so that a hit costs nearly as much as a miss, and for caches that conceal an inefficiency better fixed at the source.

**[9.11] Write strategies**
How writes interact with the cache determines both consistency and load. Cache-aside loads on a miss; read-through and write-through delegate to the cache layer; write-behind batches writes to the store asynchronously. Look for write-heavy paths that update the store synchronously on every change where batching would be acceptable, and for patterns that leave the cache and the store disagreeing after a failure.

## Universal moves (apply across the above)

- For every cache definition in the repository, verify five things: (1) size/memory cap, (2) eviction/TTL + jitter, (3) key canonicalisation and tenant/auth scoping, (4) stampede/single-flight protection, and (5) invalidation on every write/delete path.
- Check whether cache hits deep-clone or JSON-parse large objects on every read (`[9.10]`).
- Check whether hit/miss ratios are instrumented so ineffective caches can be spotted (`[9.7]`).

## Validation rules (apply before reporting ANY finding here)

1. For `[9.1]` (missing cache), explicitly verify the staleness tolerance and invalidation trigger; do not propose caching rapidly changing or strictly linearisable data without stating the consistency risk.
2. For `[9.3]` (unbounded cache), confirm no external eviction timer, bounded key space (e.g. finite enum), or LRU wrapper caps it.
3. For `[9.4]` (missing invalidation), cite both the cache-populating read path and the mutating write path that fails to invalidate or update it.
4. For `[9.10]` (negative-ROI cache), show why hit cost approaches or exceeds miss cost, or why hit ratio is structurally near zero (e.g. uncanonicalised or unique key component).
