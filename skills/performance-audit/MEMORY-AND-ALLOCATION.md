# Part 4: Memory and Allocation
Signals: alloc*, malloc, calloc, realloc, memcpy, memmove, clone, deepcopy, structuredClone, buffer, bytebuffer, ring_?buffer, ringbuffer, slice, stream, arena, sync_?pool, weakref, weakmap, mmap, gc, heap, rss, retain, leak, addEventListener, removeEventListener, subscribe, unsubscribe, setInterval, clearInterval, stringbuilder, utf8, utf16, readFile, readFileSync, readAll, push_back, emplace_back, make_shared, make_unique, shared_ptr, unordered_map, std::string, std::vector, std::map
Path signals: mem, alloc, pool, arena, buffer, ring, stream, parser, codec, runtime

#### When to use this file

Reach for this file when code handles buffers, streams, parsers, large payloads, long-lived registries, event subscriptions, caches, high-rate request paths, or allocation-sensitive loops. Memory inefficiency hurts twice: direct allocator/copy/GC time and indirect cache eviction and OOM risk.

## Core discipline (include in every agent prompt for this domain)

```
- Separate allocation rate (objects/bytes per request or iteration) from live retained heap and peak memory.
- Name the lifetime and multiplicity: how many instances exist simultaneously, how often the path runs, and how large the payload or collection is.
- Never propose unsafe memory tricks, manual pooling, or custom arenas without showing that the allocation sits on a hot path or drives measurable GC/peak-memory pressure.
- Distinguish genuine leaks (reachable objects that grow without bound) from bounded caches or one-time startup allocations.
```

## Hot-path allocation and copying performance classes
Signals: alloc*, clone, copy, slice, buffer, concat, format, string, builder, spread, pool, arena, scratch, temporary, bytes, push_back, emplace_back, make_shared, make_unique, vector, reserve

**[4.1] Allocations on hot paths**
Each allocation costs time in the allocator and later in reclamation, and scatters data across memory. Using the allocation profile (or hot-loop inspection), look for per-iteration or per-request allocation of temporary objects, closures, boxed numbers, intermediate arrays, formatted strings, and error objects created on paths where no error occurs. The aim is for the hot path to allocate nothing, or a small fixed amount.

**[4.2] Pooling, arenas and buffer reuse**
Objects or buffers that are created and discarded at a high rate can be reused. Look for byte buffers allocated per read or per message, for scratch collections created in each call that could be cleared and reused, and for groups of objects with a common lifetime (everything belonging to one request, one parse, or one frame) that an arena could allocate together and free in a single step.

**[4.3] Unnecessary copies**
Data is often copied for no reason other than habit. Look for defensive clones of values that are never modified, conversions between owned and borrowed forms that immediately convert back, slices and spreads that duplicate large arrays, parameters passed by value where a reference would do, and buffers copied between layers that could hand over ownership.

**[4.4] Zero-copy views**
A view refers to a region of existing memory without duplicating it. Look for substring, subarray, and sub-buffer operations that copy where the language offers a slice or view type, for parsers that copy every field out of the input when they could borrow from it, and for messages that are decoded in full when only one or two fields are read.

**[4.9] String construction and encoding**
Strings are immutable in most languages, so building them piecemeal creates many intermediates, and converting between encodings copies the content. Look for strings assembled in loops without a builder, for repeated conversion between text and bytes or between UTF-8 and UTF-16, for formatting calls on hot paths, and for strings used as composite keys where a tuple or integer would serve.

## Leaks, retention, and GC pressure performance classes
Signals: leak, retain*, map, registry, listener, subscribe, unsubscribe, timer, setinterval, closure, weakmap, weakref, gc, heap, finalizer, evict*

**[4.5] Leaks and unbounded growth**
In managed runtimes a leak is memory that remains reachable but will never be used. Look for maps and caches with insertion but no eviction, for registries keyed by request, session, or connection identifier whose entries are not removed on completion (including error paths), for event listeners and subscriptions never unregistered, for timers never cancelled, and for any module-level collection that only grows.

**[4.6] Accidental retention**
A small live reference can keep a large structure alive. Look for closures that capture an entire enclosing scope when they need one value, for a short substring or slice that pins a large parent buffer, for callbacks stored in long-lived objects that reference request-scoped data, and for completed work items still held by a results list.

**[4.7] Object size and layout**
The size of each object, multiplied by its population, determines memory use and cache efficiency. Look at the most numerous types in the heap profile (or large in-memory collections) and check for fields that are rarely set and could move to a side table, for padding caused by field ordering in languages with explicit layout, for boxed values and optional wrappers, and for pointer indirection that could be replaced with inline storage.

**[4.8] Garbage collector pressure**
In collected runtimes, a high allocation rate drives frequent collections, and a large live heap makes each major collection longer. Look for time spent in collection in the profile, for pause times in latency traces, for short-lived objects that survive just long enough to be promoted to the old generation, and for very large object graphs that the collector must traverse repeatedly.

## Streaming, laziness, and peak-memory performance classes
Signals: stream, pipe, chunk, readfile, readall, buffer, export, upload, download, lazy, eager, generator, iterator, peak, oom, concurrency

**[4.10] Streaming in place of whole-payload buffering**
Reading an entire file, response, or result set into memory makes peak memory proportional to payload size and delays the first byte of output. Look for read-all calls followed by processing that could proceed piece by piece, for responses assembled fully in memory before being sent, and for large exports, uploads, or transformations that do not use a stream.

**[4.11] Lazy versus eager evaluation**
Eager evaluation computes values that may never be used; lazy evaluation defers the work until it is needed. Look for expensive values computed up front and used only on some branches, for whole collections materialised when only a prefix is consumed, and for fields initialised at construction that most instances never read. Note the opposite failure as well: lazy generators carry per-item overhead that can exceed the cost of a plain array in a tight loop.

**[4.15] Peak memory and budgets**
The peak, and not the average, determines whether a process is killed or begins to swap. Look for stages that hold both the input and the output of a transformation at once, for concurrency that multiplies per-task memory without a limit, and for the absence of any stated memory budget per request or per worker against which usage could be checked.

## More performance classes

**[4.12] Allocator choice and fragmentation**
Signals: jemalloc, mimalloc, tcmalloc, malloc, allocator, rss, fragmentation, heap
The general-purpose allocator may be a poor fit for a workload with many threads or many small objects, and long-running processes can fragment so that resident memory greatly exceeds live data. Look for resident memory that grows while the live heap stays flat, for allocator lock contention in profiles of multithreaded programs, and consider an alternative allocator such as jemalloc or mimalloc where the language permits.

**[4.13] Memory mapping, page cache and huge pages**
Signals: mmap, memmap, page_cache, hugepage, tlb, madvise, large_file
Mapping a file into memory lets the operating system page it in on demand and share it between processes, and huge pages reduce translation-buffer misses for large heaps. Look for large read-mostly files loaded by copying into the heap, for the same file cached both by the application and by the operating system's page cache, and for high translation-buffer miss counts in programs with very large working sets. A mapping has its own costs, which belong in `risk`: access after another process truncates the file, or a disk error, raises `SIGBUS`; a page that is not in memory blocks the thread at a plain memory read, which stalls an event loop or an async worker; and unmapping interrupts the other cores that run the process.

**[4.14] Copy-on-write**
Signals: cow, copy_on_write, clone, snapshot, fork, config, arc_make_mut
Copy-on-write shares data between holders until one of them modifies it, at which point only the modifier pays for a copy. Look for values that are cloned eagerly on every hand-off but modified rarely, for configuration or snapshot data duplicated per consumer, and for process or state forking that copies everything in advance.

## Universal moves (apply across the above)

- Trace the largest payload (upload, export, query result, message) from ingress to egress and mark every point where the entire payload is resident in memory at once.
- For every module-level or singleton map, array, set, listener list, or timer registry, trace both insertion and removal — including error, timeout, and disconnect paths.
- Inspect hot loops for hidden allocations: implicit boxing, closure captures, string interpolation, `slice`/`spread`, and per-iteration regex or formatter creation.

## Validation rules (apply before reporting ANY finding here)

1. Name the allocation site, retained structure, or full-payload buffer with `file:line`, and explain the frequency or payload bound that makes it matter.
2. For pooling or arena recommendations, explicitly state the reset/lifetime risk (stale state across reuses, memory pinned at peak size) in `risk`.
3. For leaks, confirm that no eviction, TTL, weak reference, or lifecycle cleanup removes entries on another path.
4. Confirm with an allocation profile, heap snapshot diff, or peak RSS measurement before treating micro-allocation changes as confirmed wins.
