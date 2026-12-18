# Part 7: I/O and the Kernel Boundary
Signals: syscall, lstat, fstat, statSync, readdir, readdirSync, readFileSync, writeFileSync, flush, fsync, fdatasync, sync_all, sendfile, splice, epoll, kqueue, io_uring, bufreader, bufwriter, bufio, logger, logging, console[._]log, execSync, execFile, spawnSync, subprocess, child_process, popen, getaddrinfo, dns, urandom, getpid, mmap, madvise, posix_fadvise
Path signals: io, fs, file, storage, log, proc, exec, socket, dns, transport, server

#### When to use this file

Reach for this file when code reads or writes files, sockets, pipes, logs, spawns child processes, resolves hostnames, or crosses into the OS kernel on hot paths. Each kernel crossing pays a mode switch, cache disruption, and potentially blocking wait time.

## Core discipline (include in every agent prompt for this domain)

```
- Count kernel crossings per logical operation (reads, writes, opens, stats, fsyncs, forks, DNS lookups, clock/env reads).
- Never recommend removing `fsync` or durability flushes on data that requires crash consistency — if durability is missing or excessive, explicitly classify the durability contract.
- Distinguish one-time startup I/O (covered in Part 13) from per-request or per-item I/O on latency-sensitive paths.
```

## Syscalls, buffering, and kernel zero-copy performance classes
Signals: read, write, flush, bufreader, bufwriter, bufio, writev, readv, iovec, sendfile, splice, copy, stream, socket, epoll, kqueue, io_uring, select, poll

**[7.1] System call frequency**
The fewer crossings into the kernel per unit of work, the better. From tracing (`[1.6]`) or hot-path inspection, look for operations issuing many system calls where one or two would do: byte-at-a-time or line-at-a-time reads and writes, a `stat`/existence call before each `open`, repeated reads of the same small file, and sockets written to in many small pieces.

**[7.2] Buffering and flush policy**
User-space buffering gathers many small reads or writes into few large ones. Look for unbuffered file or socket handles used with small operations, for explicit flushes after every line or record, for buffers that are too small for the workload, and for double buffering in which two layers each hold a copy.

**[7.3] Vectored and batched I/O**
Vectored calls such as `readv` and `writev` transfer several buffers in one system call, and batched interfaces submit many operations together. Look for a header and a body written in separate calls, for several buffers concatenated into a new one solely so that a single write can send them, and for many small independent operations issued singly where the platform offers a batch form.

**[7.4] Kernel zero-copy paths**
Moving data from a file to a socket through user space copies it twice and crosses the boundary twice per chunk. Calls such as `sendfile` and `splice`, and zero-copy send flags, keep the data inside the kernel. Look for static-file serving, proxying, and file-to-file copying implemented as a read-then-write loop in user code. On a TLS connection these calls work only with kernel TLS (`kTLS`), because a user-space library must otherwise see the bytes to encrypt them. Check where TLS ends before you suggest them.

**[7.5] Event notification and completion interfaces**
Scalable I/O uses readiness interfaces such as `epoll` and `kqueue`, or completion interfaces such as `io_uring`, which also allow many operations to be submitted and reaped with few system calls. Look for a thread per connection, for older `select` or `poll` loops over large descriptor sets, and for hand-written event loops where the runtime's own would be faster.

## File-system, durability, and request-path I/O performance classes
Signals: fsync, fdatasync, sync, durability, wal, stat, exists, readdir, walk, open, close, file, config, template, cert, page_fault, mmap, madvise, readahead

**[7.6] Durability and fsync policy**
Forcing data to stable storage is among the slowest operations a program performs. Look for a sync after every individual write where group commit would batch many transactions into one sync, for syncs on data that does not need durability (temporary files, caches, rebuildable indexes), and conversely for missing syncs that buy speed at the cost of correctness, which should be reported as a risk.

**[7.7] File-system access patterns**
The file system rewards sequential access and penalises metadata-heavy workloads. Look for repeated existence and status checks on the same paths, for directory trees walked repeatedly, for files opened and closed around each small operation, for very large numbers of tiny files where one packed file would do, and for random access patterns that could be made sequential.

**[7.8] Synchronous I/O on latency-sensitive paths**
Any blocking I/O on the path of a request adds its full duration, including its worst case, to the response time. Look for synchronous file reads of configuration, templates, or certificates during request handling, for synchronous logging to disk or network, and for I/O inside critical sections. Loading once at start-up, caching, or moving the work off the path removes it.

**[7.9] Page faults and read-ahead**
Touching memory that is not yet resident causes a fault the kernel must service, and files read in an unexpected order defeat read-ahead. Look for high major-fault counts, for large allocations touched for the first time on the hot path, for memory-mapped files accessed randomly while cold, and for opportunities to advise the kernel of the access pattern (`madvise`, `posix_fadvise`).

## Logging, subprocesses, DNS, and hidden syscalls performance classes
Signals: log, logger, logging, debug, console, format, exec, spawn, subprocess, child_process, popen, shell, dns, lookup, resolve, getaddrinfo, now, clock, random, getpid, env, getenv

**[7.10] Clock, randomness and other apparently cheap calls**
Some calls look free and are not. Reading the clock is usually served without entering the kernel (vDSO) but falls back to a real system call under some virtualised clock sources, and obtaining secure random bytes, the process identifier, or environment variables has a cost when done per item. Look for these inside hot loops and hoist or batch them.

**[7.11] Logging cost**
Logging frequently dominates the profile of otherwise efficient services. Look for log arguments that are formatted or serialised before the level check discards them, for logging inside inner loops, for synchronous writes to a terminal, file, or network sink, for whole objects dumped where a few fields would do, and for debug verbosity left enabled in production.

**[7.12] Process creation and shelling out**
Creating a process is expensive, and starting an interpreter or command-line tool on top of that more so. Look for external commands invoked per item or per request, for shell pipelines used where a library call exists, and for short-lived worker processes created repeatedly where a long-lived pool would amortise the start-up.

**[7.13] Name resolution**
Resolving a host name can involve network round trips and is sometimes performed synchronously. Look for resolution on every request because connections are not reused, for clients that ignore or lack a resolver cache, and for latency traces in which connection set-up shows a large resolution component.

## Universal moves (apply across the above)

- Check every loop reading or writing files/sockets for unbuffered handles (`File` without `BufReader`/`BufWriter`, raw `read`/`write`, per-line `flush`).
- Check every `logger.debug(...)` / `log.trace(...)` on hot paths for eager string formatting or `JSON.stringify` evaluated before level filtering.
- Search request handlers and loops for `exec` / `spawn` / `Command::new` / `subprocess` and for per-request file `open`/`stat`/`readFileSync`.

## Validation rules (apply before reporting ANY finding here)

1. Cite the exact I/O or syscall call site and explain how often it executes per request or per item.
2. For `[7.6]` (fsync), never suggest dropping durability on crash-critical state — propose group commit or batching instead, and note durability trade-offs in `risk`.
3. For `[7.11]` (logging), verify whether the logger evaluates arguments lazily (closure/structured fields) or eagerly before reporting.
4. Confirm significant syscall wins with `strace -c` / `perf trace` / `dtruss` or wall-clock benchmarks during validation or apply mode.
