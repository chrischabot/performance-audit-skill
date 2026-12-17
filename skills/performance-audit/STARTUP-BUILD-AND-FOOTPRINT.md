# Part 13: Start-up, Build and Footprint
Signals: startup, init, initialize, bootstrap, main, cli, import, require, dynamic_import, lazy, once_cell, oncelock, lazy_static, regex, regexp, compile, validator, schema, ajv, zod, template, bundle, webpack, vite, esbuild, rollup, tsconfig, package_json, cargo_toml, sourcemap, minify, treeshake, polyfill, moment, lodash, dependency, cold_start
Path signals: main, cli, index, init, boot, config, build, webpack, vite, rollup, esbuild, package\.json, cargo\.toml, dockerfile, pyproject

#### When to use this file

Reach for this file when auditing command-line tools, serverless/edge functions, browser bundles, containers, or frequently restarted services — and for any codebase that constructs expensive reusable objects (regexes, schemas, templates, SDK clients, crypto keys) on every call instead of once.

## Core discipline (include in every agent prompt for this domain)

```
- Separate one-time start-up cost (process boot, module graph load, eager connection/cache init) from per-call repeated initialisation (`[13.3]`), which hurts both latency and CPU on every request.
- Check both bundle/binary size (`[13.2]`) and dependency weight (`[13.4]`): removing or lazy-loading a single heavy import often beats weeks of micro-optimisation.
- Check whether `import` / `require` statements sit at top level for rarely invoked subcommands or cold branches.
```

## Start-up and repeated-initialisation performance classes (subagent_type: `general`)
Signals: startup, init, main, cli, import, require, connect, readfilesync, parse, regex, regexp, new_regexp, compile, schema, validator, template, client, key, config, once, lazy

**[13.1] Start-up and cold-start work**
Time spent before the first unit of useful work matters most for command-line tools, serverless functions, and anything restarted often. Profile start-up on its own, and look for modules loaded eagerly that are needed only on rare paths (e.g. heavy subcommands imported at top level), for connections and caches initialised before they are required, for synchronous file reads and network calls during initialisation, and for large static data parsed on every start.

**[13.3] One-time initialisation performed repeatedly**
Some work needs doing once per process and is instead done once per call. Look for regular expressions (`new RegExp`, `Regex::new`, `re.compile`), JSON/validation schemas, validators, templates, HTTP/DB clients, cryptographic keys, date/number formatters (`Intl.DateTimeFormat`), and parsed configuration constructed inside functions that are called repeatedly, and move them to lazily initialised shared values (module scope, `OnceLock`, `sync.Once`, `functools.lru_cache`).

## Build, bundle, and dependency-footprint performance classes (subagent_type: `general`)
Signals: bundle, size, treeshake, sideeffects, sourcemap, debug, generic, monomorph, embed, asset, dependency, package, lodash, moment, polyfill, barrel, export_star

**[13.2] Binary and bundle size**
Size affects download time, load time, cold-start time, and instruction-cache behaviour. Look for dependencies included whole when only a fragment is used (e.g. non-tree-shakeable namespace/barrel imports), for several versions of the same library bundled together, for debug information and source maps shipped to production bundles/binaries, for generic code instantiated for many types where dynamic or inner-non-generic dispatch would shrink code size (monomorphisation bloat), and for large assets embedded that could be fetched on demand.

**[13.4] Dependency weight**
Every dependency brings its own start-up cost, memory, and transitive dependencies. Look for heavy libraries used for something trivial (a full date library for one format call, a utility library for one helper function), for polyfills targeting runtimes no longer supported, and for abstraction layers over a platform feature (`fetch`, `URL`, `Intl`, `crypto.randomUUID`, `structuredClone`) that could be used directly.

## Universal moves (apply across the above)

- Search hot functions and request handlers for `new RegExp(`, `Regex::new(`, `re.compile(`, `Intl.*Format(`, `new Ajv(`, `z.object(`, template compilation, or client construction (`[13.3]`).
- Inspect `package.json`, `Cargo.toml`, `pyproject.toml`, and bundler configs (`vite.config.*`, `next.config.*`, `webpack.config.*`, `esbuild`) for heavy single-use dependencies, barrel re-exports defeating tree-shaking, duplicate library versions, and production debug/sourcemap leakage (`[13.2]`, `[13.4]`).
- For CLI tools and serverless entrypoints, inspect the top-level import graph for eager imports of optional commands, SDKs, or large JSON fixtures (`[13.1]`).

## Validation rules (apply before reporting ANY finding here)

1. For `[13.3]` (repeated one-time init), confirm the constructed object is thread-safe / stateless (or safe to share concurrently) before recommending hoisting it to module/static scope — note mutable state risks in `risk`.
2. For `[13.1]` (cold-start), confirm the target actually runs in a cold-start-sensitive context (CLI, serverless, autoscaling short-lived worker, browser) or that startup time is stated in `PERFORMANCE-PROFILE.md`.
3. For `[13.2]` and `[13.4]`, verify actual bundle/binary impact using the build tool or bundle analyser when applying changes, and verify tree-shaking does not already eliminate the unused export.
