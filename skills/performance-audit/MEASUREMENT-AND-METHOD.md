# Part 1: Measurement and Method

Two principles govern the entire performance audit catalogue:

1. **Reading code produces candidates; only measurement produces findings.** Part 1 comes before every optimisation. Every later entry should be confirmed against a profile, trace, or benchmark before it is acted upon — and re-measured afterward to prove the win.
2. **Order work by expected leverage.** Parts are ordered roughly by the size of the win they tend to yield:
   - **Tier 1 (Orders of magnitude):** simplification and doing less (Part 14), algorithmic complexity (Part 2), data structure selection (Part 3), and distributed coordination avoidance (Part 11).
   - **Tier 2 (Multiples):** database and storage (Part 10), network and protocol (Part 8), caching (Part 9), and I/O and the kernel boundary (Part 7).
   - **Tier 3 (Large percentages):** memory and allocation (Part 4), concurrency and locking (Part 6), runtime- and language-specific concerns (Part 12), and start-up, build, and footprint (Part 13).
   - **Tier 4 (Small percentages, hot-proven code only):** CPU and hardware sympathy (Part 5) — apply only after higher-tier issues are resolved and profiling proves the loop is hot.

## Required finding record

Every candidate or finding recorded by an agent must state five things:

- **Where:** the file, the function or symbol, and the lines involved.
- **What:** the catalogue entry (`Part.Entry`, e.g. `2.2`, `10.1`) and category it falls under.
- **Evidence:** the measurement, or failing that the concrete reasoning about input size and call frequency that shows it matters.
- **Expected gain:** an estimate (order of magnitude, multiple, or percentage) and the benchmark or profile that would confirm it.
- **Risk:** what could break, edge cases affected, and what complexity the fix adds.

## Measurement and method checks

**[1.1] Workload definition and performance goals**
Optimisation without a stated target has no stopping point and no way of ranking findings. Before any analysis, establish what the system is for, which operations dominate real use, how large the inputs are in production, and which numbers matter: latency at given percentiles, throughput, peak memory, cost per request. Look for existing service-level objectives, production traffic logs, and the largest real datasets, and write the workload down in `PERFORMANCE-PROFILE.md` so every agent optimises the same thing.

**[1.2] Reproducible baselines and benchmarks**
A baseline is the measured state of the system before any change, and without one no improvement can be demonstrated. Look for an existing benchmark suite; where none exists, create benchmarks for the dominant operations using realistic data sizes and distributions. Check that runs are repeatable by measuring variance across repetitions, that warm-up is accounted for in runtimes with just-in-time compilation, and that comparisons use enough samples to distinguish a real change from noise.

**[1.3] CPU profiling and flame graphs**
A sampling profiler records where processor time is spent, and a flame graph renders the sampled stacks so that wide frames show the expensive call paths. Run the profiler against the representative workload, then read the graph for wide plateaux, for functions that appear unexpectedly (serialisation, hashing, memory copying, regular expressions), and for deep towers that indicate layering overhead. Differential flame graphs, which compare before and after, verify each change.

**[1.4] Off-CPU and wall-clock analysis**
A CPU profile shows only running code, yet many slow systems spend their time waiting on locks, on I/O, on the scheduler, or on other services. Off-CPU profiling and wall-clock tracing capture where threads are blocked and for how long. Look for a gap between wall time and CPU time in any operation; where the gap is large, trace the blocking stacks to find which waits dominate.

**[1.5] Allocation and heap profiling**
Allocation profilers record which call sites allocate and how much, and heap snapshots show what is retained. Run both under the representative workload. Look for call sites with very high allocation counts on hot paths, for the retained heap growing steadily across successive snapshots, and for object types whose population is far larger than the domain would explain.

**[1.6] System call and kernel-time tracing**
Every system call crosses from user space into the kernel, which costs a mode switch and often cache disruption, and some calls block. Count system calls per operation with a tracer such as `strace -c`, `perf trace`, `dtruss`, or eBPF tooling, and compare the count with what the operation ought to need. Look for high counts of small reads and writes, repeated `stat` or `open` calls, and a high proportion of system time relative to user time.

**[1.7] Lock contention and scheduler analysis**
Contention profilers and scheduler statistics reveal how much time threads spend waiting for locks and how often they are switched out. Look for locks with long cumulative wait times, for high rates of voluntary context switches (threads blocking) and involuntary ones (threads preempted), and for throughput that fails to rise, or actually falls, as cores are added.

**[1.8] Hardware performance counters**
Processors expose counters for cache misses, branch mispredictions, instructions per cycle, and translation-buffer misses. In code already shown to be hot, read these with `perf stat` or an equivalent. A low instructions-per-cycle figure with many last-level cache misses points to memory layout; a high misprediction rate points to branching patterns. This entry applies only after the larger problems in later parts have been dealt with.

**[1.9] Tail latency and percentile measurement**
Averages conceal the slow requests that users notice, and a request that fans out to many backends is governed by the slowest of them. Check that latency is recorded as a distribution (the 50th, 95th, 99th and 99.9th percentiles) and not as a mean. Check also that load tests avoid coordinated omission, the error in which a load generator waits for each response before sending the next request and so under-reports delays during stalls.

**[1.10] Distributed tracing and critical-path analysis**
In a system of several services, a trace shows the spans that make up one request and which of them lie on the critical path. Look for spans executed in sequence that have no dependency on each other, for the same downstream call appearing many times in one trace, and for large unexplained gaps between spans, which usually indicate queueing or untraced work.

**[1.11] Bottleneck identification and Amdahl's law**
Amdahl's law states that the speed-up available from improving one part of a system is limited by the fraction of time that part accounts for. Rank every candidate by its share of total time or memory multiplied by its plausible improvement, and discard those whose share is negligible however inelegant the code appears. For resources, check utilisation, saturation and errors on each (processor, memory, disk, network) to find the constraining one.

**[1.12] Queueing behaviour and utilisation**
Queueing theory shows that waiting time climbs steeply and non-linearly as utilisation approaches full capacity, so a system running close to its limit has poor latency even when its throughput appears adequate. Look for worker pools, connection pools, and single-threaded components that run near saturation, and for queue-depth metrics that grow under ordinary load.

**[1.13] Regression guards**
Performance gained is lost again unless it is protected. Look for whether benchmarks run in continuous integration, whether there are budgets for latency, memory, binary size or bundle size, and whether a regression fails the build. Where none exists, the skill should propose or add guards for each optimisation it lands.

## Practical tooling discovery checklist

Before benchmarking or applying fixes, inspect the target repository for:

- **Existing benchmark runners:** `criterion` / `cargo bench` (Rust), `go test -bench=. -benchmem` (Go), `tinybench` / `vitest bench` / `mitata` / `benchmark` (JS/TS), `pytest-benchmark` / `pyperf` / `timeit` (Python), JMH (Java), `hyperfine` (CLI binaries), `k6` / `wrk` / `oha` / `vegeta` (HTTP services).
- **Existing profilers and tracing:** `perf`, `samply`, `flamegraph`, `pprof`, `node --cpu-prof --heap-prof`, `py-spy`, `async-profiler`, `EXPLAIN (ANALYZE, BUFFERS)`, bundle analysers (`rollup-plugin-visualizer`, `@next/bundle-analyzer`, `cargo bloat`, `twiggy`).
- **Existing budgets and CI gates:** `bundlesize`, `size-limit`, Lighthouse budgets, benchmark-action CI checks, latency SLO definitions.

Record what is available and what is missing before starting an optimisation batch.
