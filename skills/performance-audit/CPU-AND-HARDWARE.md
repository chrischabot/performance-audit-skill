# Part 5: CPU and Hardware Sympathy
Signals: simd, avx, avx2, neon, sse, vectoriz*, cache_?line, align, alignas, alignof, padding, atomic, _Atomic, memory_order, unsafe, raw_?ptr, virtual, dyn, vtable, trait, inline, lto, codegen_?units, pgo, opt_?level, numa, affinity, sched_setaffinity, branch, likely, unlikely, __builtin_expect, modulo, stride, ring_?buffer, ring, crc32, checksum, uint32_t, uint64_t, size_t
Path signals: simd, kernel, math, codec, crypto, hash, engine, render, sim, physics, dsp, ring, cargo\.toml, cmakelists, makefile

#### When to use this file

Reach for this file **only for code that is CPU-bound and already proven hot** (or build/compiler configuration affecting the whole binary). Hardware-level tuning yields small percentages compared to algorithmic or I/O wins, and often trades simplicity for speed. Apply Part 5 only after higher-tier issues (Parts 14, 2, 3, 10, 8, 9, 7, 4, 6) have been addressed or ruled out.

## Core discipline (include in every agent prompt for this domain)

```
- Hardware sympathy applies ONLY to hot-proven CPU code or global release build settings. Do not suggest branchless tricks, SIMD, or struct packing on cold paths or I/O-bound handlers.
- Every finding in this domain MUST state the exact hot loop or global build config, why higher-tier bottlenecks do not dominate it, and the profiler or hardware counter (`perf stat`, IPC, LLC misses, branch-misses) that would confirm the win.
- Explicitly weigh maintainability and portability risk in `risk`.
```

## Cache, branching, and data-level performance classes
Signals: loop, array, stride, matrix, node, pointer, linked, counter, atomic, atomicu*, shared, thread, branch, variant, enum, match, simd, vectoriz*, checksum, crc, byte, scan, parse, ring, ring_buffer, modulo, head, tail, capacity, align, alignas, cache_line, padding, struct, volatile, uint32, uint64, size_t

**[5.1] Cache locality**
A main-memory access that misses the processor caches costs on the order of a hundred times more than one that hits, so the arrangement of data often matters more than the instruction count. Look for hot loops that chase pointers through linked nodes or boxed objects, for traversal orders that jump across memory (column-wise iteration over row-major data), and for hot fields separated by cold ones within large records.

**[5.2] False sharing**
When two threads write to different variables that happen to occupy the same cache line (64 bytes on most x86-64, 128 on Apple silicon), the line is passed back and forth between cores and both threads slow markedly. Look for per-thread counters or state held in adjacent array slots or adjacent struct fields, and for scaling that worsens as threads are added without any visible lock. Padding or alignment removes it. Use 128 bytes, not 64: Intel processors also fetch lines in adjacent pairs, and `CachePadded` of crossbeam uses 128 on x86-64 and aarch64 for this reason.

**[5.3] Branch prediction**
Modern processors guess the outcome of each branch, and a wrong guess costs a pipeline flush. Look, in hot loops only, for branches whose outcome depends on effectively random data, for type or variant checks inside loops over mixed collections that could be partitioned beforehand, and for error checks that could be hoisted out of the loop or expressed without a branch.

**[5.4] Vectorisation and SIMD**
Single-instruction multiple-data operations process several values at once, and compilers apply them automatically to simple loops over contiguous data. Look for numerical or byte-processing loops that the compiler cannot vectorise because of data-dependent exits, function calls in the body, possible aliasing, or non-contiguous storage, and for byte scanning, comparison, checksum, or encoding work done one element at a time where vectorised library routines exist.

## Dispatch, arithmetic, and code-layout performance classes
Signals: virtual, dyn, interface, trait, callback, vtable, inline, bounds, index, modulo, rem, divide, division, float, error, log, format, hot, cold

**[5.5] Dispatch and inlining**
Indirect calls through interfaces, trait objects, virtual methods, or function pointers prevent inlining and the optimisations that follow from it. Look for dynamic dispatch inside the innermost loops, for small accessor functions that cross module or crate boundaries without inlining, and for callbacks invoked per element where a specialised loop would allow the compiler to see the whole body.

**[5.6] Bounds checks and expensive arithmetic**
Safe languages check every indexed access, and division and modulo are far slower than addition, multiplication, or shifts. Look for indexed loops where an iterator form would let the compiler remove the checks, for modulo used to wrap ring-buffer indices where a power-of-two capacity allows a bit mask, and for repeated conversion between integers and floating point in tight loops.

**[5.7] Hot and cold path separation**
Code that handles rare cases, when interleaved with the common path, enlarges it and displaces useful instructions from the cache. Look for large error-handling, logging, or formatting blocks inline in hot functions, and for general routines that test for many special cases before reaching the common one. A fast path for the common case, with the rare cases moved to separate cold functions, is the usual remedy.

## Compiler, build, and machine-topology performance classes
Signals: lto, pgo, opt_level, release, debug, assert, target_cpu, march, minify, tree_shake, codegen, cargo, cmake, webpack, vite, esbuild, numa, affinity, pin, core

**[5.8] Compiler and build configuration**
Build settings can change performance by tens of percent with no source change. Check the optimisation level actually used in production, whether link-time optimisation (LTO) and profile-guided optimisation (PGO) are enabled, whether debug assertions or development modes are left on, whether the target instruction set is needlessly conservative, and for bundled code whether minification and dead-code elimination are applied.

## More performance classes

**[5.9] NUMA, affinity and core pinning**
Signals: numa, affinity, sched_setaffinity, pthread_setaffinity, core_pin, socket, multi_socket
On machines with several memory nodes, a thread that reads memory belonging to another node pays a penalty, and a thread that migrates between cores loses its warm caches. Look, on large multi-socket deployments only, for latency-sensitive threads without affinity and for memory allocated by one thread and used predominantly by others.

## Universal moves (apply across the above)

- Check release build profiles (`Cargo.toml`, `CMakeLists.txt`, `Makefile`, `Dockerfile`, bundler configs) before touching micro-architectural source code — `[5.8]` is often a free 10–30% gain with zero code complexity.
- Inspect every inner loop over >10,000 elements for pointer chasing, virtual calls, inline formatting/logging, and non-contiguous strides.
- Inspect per-thread mutable arrays/structs for cache-line sharing (`[5.2]`).

## Validation rules (apply before reporting ANY finding here)

1. Except for `[5.8]` (production build flags), never report a Part 5 candidate as `high` or `critical` unless profiling or tight-loop analysis proves the code is CPU-bound and accounts for a major share of wall time.
2. Name the exact micro-architectural mechanism (cache misses, cache-line bouncing, branch misprediction, blocked auto-vectorisation, blocked inlining) and the benchmark or `perf stat` counter that will confirm it.
3. Never apply `[5.1]`–`[5.7]` or `[5.9]` blindly during Apply mode: require a before/after benchmark on representative data showing a statistically significant win above noise.
