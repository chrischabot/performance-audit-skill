# Part 12: Runtime- and Language-Specific Concerns
Signals: v8, delete, typedarray, float32array, uint8array, stringify, effect, fiber, generator, yield, clone, to_?string, format, vec, hashmap, dyn, trait, arc, mutex, tokio, siphash, unwrap, collect, wrangler, durable, worker, hibernation, alarm, acceptwebsocket, goroutine, waitgroup, defer, asyncio, numpy, pandas, react, usestate, usememo, usecallback, useeffect, virtualiz*, getboundingclientrect, offsetheight, layout, scroll, requestanimationframe, openai, anthropic, gemini, llm, prompt, completion, token, tool_?call, tool_?use, cache_?control, messages, iterrows, itertuples, dataframe
Path signals: \.[cm]?[jt]sx?$, \.(?:rs|go|py|java|kt|kts|scala|cs|fs|rb|php|ex|exs|clj)$, \.(?:vue|svelte|astro|css|scss|html?)$, wrangler, durable, component, components, ui, web, agent, llm, prompt

#### When to use this file

Reach for this file to catch performance traps specific to the language, runtime, browser engine, serverless platform, or LLM/agent execution model of the unit. Each section below carries tight language/runtime signals so only the runtimes actually present in a unit are loaded into its review packet.

## Core discipline (include in every agent prompt for this domain)

```
- Apply ONLY the sections that match the actual runtime and language of the code under review.
- Verify against the runtime's real semantics (V8 hidden classes, Rust borrow/async executor rules, Workers/DO billing & hibernation model, browser layout/paint pipeline, LLM provider prompt-caching prefix rules).
- Keep runtime micro-optimisations focused on hot paths or dominant cost centres (for LLM agents, model latency and token cost almost always dominate local CPU).
```

## JavaScript, TypeScript, and effect-system performance classes
Signals: javascript, typescript, v8, delete, object_keys, json_stringify, json_parse, map, set, typedarray, uint8array, float64array, effect, fiber, pipe, flatmap, generator, yield, retry, concurrency, event_loop
Only in: \.[cm]?[jt]sx?$, \.vue$, \.svelte$, \.astro$

**[12.1] JavaScript and TypeScript on V8**
The engine optimises code that behaves predictably. Look for objects created with differing property orders or with properties added and deleted later (`delete obj.prop`), which defeats the engine's object-shape (hidden class) caching; for hot call sites that receive many different shapes (megamorphic dispatch); for arrays with holes or mixed element types; for plain objects used as large dictionaries where a `Map` would serve; for `JSON.parse(JSON.stringify(x))` used to clone; for closures allocated inside hot loops; for numeric work on ordinary arrays where typed arrays fit; and for long synchronous sections that block the event loop.

**[12.2] Effect systems and functional abstractions**
Effect libraries, fibres, generator-based control flow, and deep composition pipelines provide structure at a per-operation cost in allocation and indirection. Look for such abstractions wrapped around individual elements inside tight loops where the loop could run as plain code inside a single effect, for needless fibre creation, and for hand-written batching, caching, retry, or concurrency-limiting logic that duplicates what the library already provides in tested form.

## Rust performance classes
Signals: rust, rs, cargo, clone, to_string, vec, box, dyn, trait, impl, arc, mutex, rwlock, hashmap, siphash, fxhash, ahash, tokio, lto, codegen_units, unwrap, borrow, smallvec
Only in: \.rs$, cargo\.toml$

**[12.3] Rust**
Look for `.clone()` used to satisfy the borrow checker on hot paths; for `String` and `Vec<T>` taken by value where `&str` and `&[T]` slices would do; for `.collect()` into an intermediate `Vec` that is iterated at once; for `Box<dyn Trait>` dynamic dispatch in inner loops; for `Arc<Mutex<_>>` around state that could be owned by one task; for the default SipHash hasher on hot `HashMap`/`HashSet` instances whose keys are not attacker-controlled (where `rustc-hash`/`ahash` may fit — never weaken DoS protection on attacker-controlled keys); for `format!` and `to_string()` in hot code; for a `tokio::sync::Mutex` held across a network or database `.await`, which makes every task wait for that call (`[6.1]`); for a `std::sync::Mutex` held during long work, which blocks a worker thread (holding its guard across an `.await` does not compile in a task that `tokio::spawn` can move between threads, so look for that only in `LocalSet` or `block_on` code); for blocking calls on the asynchronous executor; for very large futures bloating task frames (consider boxing rare cold sub-futures); and for a release profile without link-time optimisation (`lto`) or a reduced `codegen-units` count.

## Edge and serverless runtime performance classes
Signals: cloudflare, wrangler, workerd, durable_object, durableobject*, kvnamespace, r2bucket, d1database, setalarm, getalarm, hibernation, acceptwebsocket, cold_start, subrequest, wait_until, exportedhandler, lambda, lambda_handler, apigateway*, serverless, edge_runtime
Path signals: wrangler, durable, lambda, lambdas, serverless

**[12.4] Edge and serverless runtimes**
Platforms such as Cloudflare Workers and Durable Objects (and similar serverless platforms) impose their own cost model, which should be checked against current platform documentation. Look for heavy work in global scope that lengthens cold starts, for large bundles, for many subrequests per invocation, for processor time spent on parsing or cryptography that approaches the CPU limit, for a single Durable Object that all traffic must pass through (global hot bottleneck), for storage reads and writes issued one key at a time instead of batched, for timers used to poll where alarms or events fit, for WebSocket connections held without hibernation (`acceptWebSocket`), and for a storage product (key-value, relational, object, or coordinated state) mismatched to the access pattern.

## JVM, Go, Python, and general managed-runtime performance classes
Signals: go, golang, goroutine, chan, defer, sync_pool, waitgroup, errgroup, sync, mutex, escape, jvm, java, kotlin, scala, gc, heap, python, django, flask, fastapi, asyncio, gil, numpy, pandas, torch, multiprocessing, cython, global, iterrows, itertuples, dataframe
Only in: \.(?:go|java|kt|kts|scala|cs|fs|py|pyi|rb|php|ex|exs|clj)$, go\.mod$

**[12.5] Garbage-collected and interpreted runtimes in general**
On the JVM, in Go, and in similar runtimes, look for allocations that defeat escape analysis (e.g., passing pointers to interfaces or returning slice/pointer references unnecessarily), for heap sizing and collector settings left at defaults unsuited to the workload, and for leaked goroutines or threads (blocked channel sends/receives without cancellation). In interpreted languages such as Python, look for element-wise loops over numeric data that vectorised library calls (NumPy/Polars/etc.) would replace, for processor-bound threads serialised by a global interpreter lock (GIL), and for repeated attribute and global lookups inside the hottest loops.

## Client-side rendering performance classes
Signals: react, react_dom, vue, svelte, solid_js, nextjs, dom, offsetheight, offsetwidth, getboundingclientrect, getcomputedstyle, queryselector*, createelement, innerhtml, requestanimationframe, scrolltop, onscroll, resizeobserver, rerender, usestate, usememo, usecallback, useeffect, uselayouteffect, virtualiz*, jsx, tsx, classname, img, img_src, hydrat*, css
Only in: \.[cm]?[jt]sx?$, \.(?:vue|svelte|astro|css|scss|html?|erb|cshtml|razor)$
Path signals: \.[jt]sx$, \.(?:vue|svelte|astro|css|scss)$, component, components

**[12.6] Client-side rendering**
In browser code the costs are download, parse, layout, and paint. Look for large script bundles loaded before first render, for the absence of code splitting and lazy loading, for layout thrashing caused by interleaved reads and writes of layout properties (`offsetHeight`/`getBoundingClientRect` interleaved with style/DOM mutations in a loop), for long lists rendered in full where virtualisation would show only the visible rows, for components that re-render when their inputs have not changed (unstable inline objects/callbacks or oversized context providers), for scroll and input handlers without throttling/debouncing or passive listeners, and for unoptimised images (missing dimensions, modern formats, lazy loading, or responsive sizes).

## Model calls and agent-system performance classes
Signals: llm, prompt, system_prompt, messages_create, chat_completions, anthropic, openai, gemini, claude, gpt, bedrock, ollama, vertexai, langchain, llamaindex, generatetext, streamtext, max_tokens, prompt_cache, prompt_tokens, cache_control, tool_call, tool_calls, tool_use, embedding, embeddings, token, completion
Path signals: llm, prompt, prompts, agent, agents

**[12.7] Model calls in agent systems**
In software that calls language models, those calls usually dominate both latency and cost, and so belong in the audit although they are not classical computer science. Look for prompts whose stable prefix changes between calls (e.g., volatile timestamps, random IDs, or reordered tool/context blocks placed before static instructions) and so defeats provider-side prompt caching; for conversation or agent context that grows without summarisation, compaction, or pruning; for independent tool calls or model calls made in sequence instead of concurrently; for a large/frontier model used where a small fast model would satisfy the task; for identical calls (embeddings, classifications, extractions) repeated without a cache; and for responses awaited whole where streaming would let downstream work or UI rendering begin sooner.

## Universal moves (apply across the above)

- Check language idioms that silently multiply allocations or round trips (`.clone()` in Rust, `JSON.parse(JSON.stringify(...))` and `delete` in JS/TS, element-wise Python loops, sequential LLM/tool calls in agent loops).
- For LLM/agent systems, inspect prompt assembly order: static system instructions and stable tool schemas first, volatile state/timestamps last, so prefix caching hits!
- For browser code, inspect the critical rendering path (bundle imports, top-level lists, scroll/resize listeners, layout read/write loops).

## Validation rules (apply before reporting ANY finding here)

1. For `[12.3]` (Rust non-cryptographic hashers), never suggest replacing SipHash on a map keyed by untrusted/attacker-controlled input (note HashDoS risk, cross-reference `[2.9]`).
2. For `[12.1]` (V8 shapes) and `[12.2]` (effect wrappers), require a hot loop or high-frequency call site; do not nitpick cold setup code.
3. For `[12.7]` (LLM calls), confirm the exact prefix instability, sequential tool execution, or unbounded context growth in the prompt builder/agent loop, and note quality/accuracy trade-offs when suggesting a smaller model.
4. For `[12.6]` (client rendering), confirm list cardinality or re-render frequency before proposing memoisation or virtualisation (avoid premature `useMemo` everywhere).
