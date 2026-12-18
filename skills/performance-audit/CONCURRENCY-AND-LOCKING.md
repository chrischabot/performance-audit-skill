# Part 6: Concurrency and Locking
Signals: mutex, rwlock, lock, unlock, synchronized, atomic, compare_?and_?swap, threadpool, worker_?threads, chan, channel, async, await, promise, future, spawn, tokio, goroutine, waitgroup, errgroup, wg\.(?:add|done|wait), semaphore, condvar, notify_?all, notify_?one, spinlock, setTimeout, setInterval, event_?loop, promise\.all, join_all, asyncio\.gather, go\s+func, completable_?future, executor_?service, task\.when_?all, thread_?pool_?executor
Path signals: sync, lock, concur, async, worker, pool, queue, sched, actor, task, thread

#### When to use this file

Reach for this file when code uses locks, atomics, thread pools, async/await runtimes, event loops, background workers, channels, timers, or concurrent fan-out. Concurrency mistakes rarely show up in single-threaded unit tests and often appear as throughput collapse or severe tail-latency spikes under real load.

## Core discipline (include in every agent prompt for this domain)

```
- Trace every lock acquisition to its release, including every call, await, I/O operation, and error exit inside the critical section.
- Distinguish cooperative/event-loop runtimes (Node, Tokio, Python asyncio) where one blocking call stalls all tasks on the worker thread from preemptive thread pools.
- Every lock-free or atomic proposal must justify the added correctness complexity with contention evidence and name its memory-ordering/reclamation invariants.
- Check both extremes of concurrency: sequential waits that waste wall time AND unbounded fan-out that exhausts memory, sockets, or downstream capacity.
```

## Locking, contention, and ownership performance classes
Signals: mutex, rwlock, lock, unlock, synchronized, critical, shard, atomic, cas, rcu, arc, shared, counter, stats, refcount, priority, fair

**[6.1] Lock contention and critical-section length**
A lock held for a long time, or acquired very frequently, serialises work that could run in parallel. Look for locks held across I/O, across awaits, across calls into unknown code, or across expensive computation; for one global lock protecting unrelated data; and for acquisition inside tight loops where a single acquisition around the loop, or none, would suffice.

**[6.2] Lock granularity and reader-writer separation**
Splitting one lock into several lets unrelated operations proceed together. Look for a single mutex around a large map that could be divided into independently locked shards, for read-dominated data guarded by an exclusive lock where a reader-writer lock or an atomically swapped immutable snapshot would let readers proceed without waiting, and for locks taken merely to read a value that could be an atomic. A reader-writer lock is not a free win: every reader writes to the shared reader count, so for short, hot reads on many cores it can be slower than a plain mutex. Suggest it only where the read section is long. For short reads, suggest an atomically swapped snapshot (RCU, `ArcSwap`) or shards.

**[6.3] Lock-free techniques and atomics**
Atomic operations and compare-and-swap loops allow threads to coordinate without blocking, and read-copy-update lets readers proceed with no synchronisation at all. Look for simple counters, flags, and pointers protected by full mutexes, and for hot read paths over rarely changing data. These techniques are hard to get right, so each proposal should rest on measured contention and name the memory-reclamation scheme it relies on.

**[6.4] Shared-nothing and single-writer designs**
The cheapest lock is the one that is not needed. Giving each thread or task exclusive ownership of its data, and communicating through messages, removes contention entirely; the single-writer principle confines all mutation of a piece of state to one thread. Look for state shared between threads out of convenience that could be partitioned by key, by connection, or by core.

**[6.13] Contended counters and shared statistics**
A single counter updated by every thread becomes a point of cache-line contention even when it is atomic. Look for global metrics, reference counts on widely shared objects, and identifier generators incremented on every operation. Per-thread counters aggregated on read, batched updates, and identifier ranges reserved in blocks avoid the contention.

**[6.14] Convoys, starvation and priority inversion**
Fair locks can form convoys in which threads queue behind a slow holder; unfair ones can starve a waiter; and a low-priority holder can delay a high-priority waiter. Look for latency spikes correlated with one lock, for background work that shares a lock with the request path, and for long-running tasks sharing a pool or queue with short ones, which calls for separate pools.

## Async runtimes, event loops, and concurrency bounds performance classes
Signals: async, await, promise, future, spawn, tokio, event_loop, sync, fs, hash, compress, sort, promise_all, join_all, gather, semaphore, concurrency, worker, batch, task, chan, channel, go, goroutine, waitgroup, errgroup, fanout, fan_out

**[6.5] Context switches and thread counts**
Each context switch costs direct time and the loss of warm caches. Look for thread pools much larger than the core count running processor-bound work, for a thread created per request or per connection, for work handed between threads several times within one operation, and for high context-switch rates in scheduler statistics. Pools sized to the cores for computation, and asynchronous I/O for waiting, reduce the switching.

**[6.6] Blocking the event loop or asynchronous runtime**
In an event-driven or cooperative runtime, one blocking call or long computation stalls every other task on that thread. Look for synchronous file, network, or subprocess calls in asynchronous code, for processor-heavy work (parsing large payloads, hashing, compression, big sorts) performed inline, and for blocking mutexes or sleeps inside asynchronous functions. Such work belongs on a dedicated worker or blocking pool.

**[6.7] Sequential waits that could be concurrent**
Independent asynchronous operations awaited one after another take the sum of their durations where they could take the maximum. Look for consecutive `await`s whose inputs do not depend on each other's results, and for loops that `await` inside the body over items that could be processed together with a concurrency limit.

**[6.8] Unbounded concurrency**
The opposite fault is to start everything at once. Launching one task per item with no limit exhausts memory, file descriptors, and connection pools, and overwhelms downstream services. Look for unbounded `Promise.all` / `join_all` / `gather` fan-out over collections of arbitrary size, for unbounded task spawning in response to incoming events, and for the absence of semaphores or bounded worker pools around external calls.

**[6.9] Parallelisation opportunities**
Processor-bound work over independent items can be divided among cores. Look for long single-threaded loops over large collections with no dependency between iterations, for batch jobs that process files or records strictly in sequence, and for pipelines whose stages could overlap. Apply Amdahl's law before proposing it: the serial remainder caps the gain.

**[6.10] Task granularity and asynchronous overhead**
Tasks, futures, promises, and channel messages each carry a fixed cost, which dominates when the work per unit is tiny. Look for a task spawned or a message sent per element where batching would amortise the cost, for asynchronous functions on hot paths that never actually wait, and for deep chains of trivial asynchronous wrappers.

## Wakeups, polling, and timers performance classes
Signals: notify, notify_all, broadcast, condvar, sleep, poll, spin, interval, timer, timeout, schedule, cron, jitter, wakeup

**[6.11] Thundering herds on wakeup**
When many waiters are woken for an event that only one can handle, the rest wake, contend, and sleep again. Look for `notify_all` / `broadcast` used where `notify_one` is correct, for many threads or processes all waiting on the same socket or queue, and for large numbers of clients or timers scheduled to act at the same instant, which should be spread with jitter.

**[6.12] Busy-waiting and polling**
A loop that repeatedly checks a condition burns processor time and adds latency equal to its polling interval. Look for sleep-then-check loops, for periodic timers that poll state or remote services for changes, and for spin loops without a bound. Condition variables, channels, notifications, and subscriptions deliver the event when it occurs and cost nothing while idle.

**[6.15] Timers and scheduled work**
Timers are cheap singly and expensive in bulk. Look for a timer created and cancelled for every request (timeouts being the common case), for large populations of timers in a general-purpose heap where a timer wheel or coarse-grained buckets would serve, and for periodic jobs that all fire on the same tick.

## Universal moves (apply across the above)

- Search every `async` function for blocking calls (`*Sync`, `std::sync::Mutex`, `std::fs`, `time.sleep`, `subprocess.run`, heavy synchronous parsing/crypto/compression) and for `await` inside `for` loops.
- Search every `Promise.all` / `join_all` / `asyncio.gather` / `go func()` in loops for an explicit concurrency limit.
- For every shared mutex/lock, list every caller, check whether I/O or unknown callbacks run under the lock, and check read-vs-write ratio.

## Validation rules (apply before reporting ANY finding here)

1. For `[6.1]`–`[6.4]` and `[6.13]`–`[6.14]`, confirm the lock is actually reachable from concurrent threads/tasks (a mutex only accessed by a single startup thread is not contended).
2. For `[6.7]` (sequential awaits), confirm the operations are genuinely independent (no data dependency, no required ordering side effect, no rate-limit requirement) and note any downstream concurrency cap needed (`[6.8]`).
3. For `[6.8]` (unbounded concurrency), trace where the collection size comes from; if bounded to a tiny constant (e.g. 2–5 items), drop it.
4. For `[6.3]` (lock-free), require contention evidence and explicitly assess ABA / memory-reclamation / ordering risks in `risk`.
