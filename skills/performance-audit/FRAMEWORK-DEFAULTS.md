# Framework, runtime, and build performance defaults

The planner of unit review and the packet builder of diff review (`framework-defaults.cjs`) put the section of a framework or toolchain into a packet only when a file of the unit, or a changed file, is a configuration of that framework or runtime. A file is a configuration when its path matches a pattern of `Files:`, and, when the section has an `Imports:` line, its text holds one of those texts. A pattern without `/` matches the file name; a pattern with `/` matches the end of the path; `*` matches any characters except `/`.

Each section lists performance defaults to check. A default applies when the configuration does not override it. Verify the actual version in the lockfile or build file before reporting. Cite each step as the `Candidate rules` say.

## Rust (Cargo)
Files: Cargo.toml

- Release profile (`[profile.release]`): by default `lto = false` and `codegen-units = 16`, which trades 10–30% runtime performance and binary size for faster compiles (`[5.8]`, `[12.3]`). Check `lto = "thin"` or `true`, `codegen-units = 1`, and `strip = "symbols"` for shipped binaries (`[13.2]`).
- Debug assertions: `debug-assertions` is off in release by default; check custom profiles (e.g., `[profile.staging]`, `[profile.bench]`) that inherit from `dev` instead of `release`.
- Allocator and panic strategy: `panic = "abort"` reduces binary size and unwinding tables where catching panics is unnecessary; check allocator choice for multi-threaded allocation-heavy services (`[4.12]`).
- Dependencies: check heavy default features (`default-features = false` when only a small subset is used, `[13.2]`, `[13.4]`).

## Cloudflare Workers (wrangler)
Files: wrangler.toml, wrangler.json, wrangler.jsonc, wrangler.*.toml, wrangler.*.json, wrangler.*.jsonc

- CPU and subrequest limits: Workers enforce CPU-time and subrequest ceilings per invocation (`[12.4]`); verify `limits.cpu_ms` if configured and check global-scope work that penalises every cold start (`[13.1]`).
- Durable Objects: a single named Durable Object instance serialises all traffic routed to it (`[12.4]`, `[6.1]`). Check whether WebSockets use hibernation (`acceptWebSocket`) instead of holding open in-memory sockets, and whether polling timers can use `storage.setAlarm()`.
- Storage fit: check KV (eventual consistency, read-heavy), D1 (SQLite), R2 (large objects), and DO storage (strongly consistent, batched `get`/`put` with arrays rather than per-key loops).
- Smart Placement: check whether `placement = { mode = "smart" }` is needed when a Worker makes multiple round trips to a single-region backend (`[8.14]`).

## Next.js
Files: next.config.js, next.config.mjs, next.config.cjs, next.config.ts

- Compression and images: `compress` is `true` by default; `images.unoptimized: true` disables automatic image resizing and modern formats (`[12.6]`).
- Source maps: `productionBrowserSourceMaps: true` ships source maps and enlarges build/transfer footprint (`[13.2]`).
- Bundling and tree-shaking: check `optimizePackageImports` for large icon/component barrel libraries (`lucide-react`, `@mui/icons-material`, `lodash`), and check `output: "standalone"` for container cold-start footprint (`[13.2]`, `[13.4]`).
- Caching: check `Cache-Control` headers in `headers()` and whether dynamic routes disable static/ISR caching unintentionally (`[8.10]`).

## Vite
Files: vite.config.js, vite.config.mjs, vite.config.cjs, vite.config.ts
Kind: supplement

- Production source maps and minification: `build.minify` is enabled by default (`esbuild`), and `build.sourcemap` is `false` by default — check overrides that disable minification or ship inline source maps (`[5.8]`, `[13.2]`).
- Code splitting: check `build.rollupOptions.output.manualChunks` and large dynamic-import boundaries when the main entry bundle grows large (`[12.6]`, `[13.2]`).
- Asset inlining: `build.assetsInlineLimit` defaults to 4 KB; raising it aggressively bloats the initial JS/CSS bundle.

## Node.js (package.json / tsconfig)
Files: package.json, tsconfig.json, tsconfig.*.json
Kind: supplement

- Dependency footprint: check `dependencies` vs `devDependencies` for heavy libraries bundled or loaded at runtime for trivial utilities (`moment`, full `lodash`, unnecessary polyfills, `[13.4]`), and check `"sideEffects": false` in library packages for tree-shaking (`[13.2]`).
- TypeScript target: outdated `target` (e.g. `ES5`/`ES2017`) emits verbose async/generator helper code and polyfills that hurt V8 optimisation and bundle size (`[5.8]`, `[13.2]`).
- Module format and barrel files: check `exports` / `main` entrypoints that re-export the whole package when callers import one helper (`[13.1]`, `[13.2]`).

## Prisma / ORM schemas
Files: schema.prisma, prisma/*.prisma, drizzle.config.*

- Indexes: Prisma creates indexes automatically only for `@id` and `@unique`, NOT for `@relation` foreign keys on PostgreSQL (`[10.2]`). Check `@@index([...])` on foreign keys and hot composite filter/sort columns.
- Connection pooling: default Prisma pool size is `num_physical_cpus * 2 + 1` per process; across serverless functions or many replicas this can overwhelm PostgreSQL without PgBouncer/external pooling (`[10.7]`).
- Query defaults: `findMany` without `take` returns unbounded rows (`[10.4]`), and `include` without `select` fetches all columns including large text/JSON blobs.

## Django
Files: settings.py, settings/*.py
Imports: INSTALLED_APPS, django

- Debug mode: `DEBUG = True` retains every executed SQL query in `connection.queries` (unbounded memory leak per request!) and disables template caching (`[5.8]`, `[4.5]`).
- Database connections: `CONN_MAX_AGE` defaults to `0`, closing and reopening the database connection on every single HTTP request unless persistent connections or PgBouncer are configured (`[10.7]`, `[8.2]`).
- Templates: check that `django.template.loaders.cached.Loader` is active in production (`[13.3]`).
- Caching: default `CACHES` uses `LocMemCache`, which is per-process and not shared across workers (`[9.8]`).

## Express / Fastify
Files: *.js, *.mjs, *.cjs, *.ts, *.mts, *.cts
Imports: express(), fastify(

- Node environment: Express disables view caching and runs slower error/template paths when `NODE_ENV` is not `production` (`[5.8]`).
- Compression and ETags: Express has no response compression middleware enabled by default (`[8.4]`), and `etag` defaults to weak ETags (computed by hashing the full response body in memory).
- Request parsing and streaming: `express.json()` buffers the whole payload in memory before the handler runs (`[4.10]`).
- JSON serialisation: Fastify achieves fast serialisation only when response JSON schemas are provided (`fast-json-stringify`); without schemas it falls back to `JSON.stringify` (`[8.5]`).

## nginx
Files: nginx.conf, nginx/*.conf, conf.d/*.conf, sites-enabled/*, sites-available/*, *.nginx
Imports: server_name, proxy_pass, location, listen

- Upstream keep-alive: `proxy_http_version` defaults to `1.0` and `Connection: close`, disabling upstream keep-alive unless `proxy_http_version 1.1; proxy_set_header Connection "";` and `keepalive` in `upstream` are set (`[8.2]`).
- Kernel zero-copy and small packets: check `sendfile on;` and `tcp_nopush on;` for static files (`[7.4]`, `[8.3]`), and `tcp_nodelay on;` for low-latency proxying.
- Compression and caching: `gzip` is off by default (and `gzip_comp_level` > 6 wastes CPU for minimal savings, `[8.4]`); check `open_file_cache` for static roots (`[7.7]`).
- Buffering: `proxy_buffering` defaults to `on`, which buffers SSE/streaming responses unless disabled on streaming locations (`[8.6]`).

## Envoy
Files: envoy.yaml, envoy.yml, envoy.json, envoy*.yaml, envoy*.yml, envoy*.json
Imports: static_resources, listeners, envoy.

- Circuit breaking and pooling: default Envoy circuit-breaker thresholds (`max_connections: 1024`, `max_pending_requests: 1024`, `max_requests: 1024`, `max_retries: 3`) may over-saturate small upstreams or starve bursty services (`[11.11]`, `[8.2]`).
- Timeouts and retries: route `timeout` defaults to 15s (which can pile up slow requests, `[8.8]`); verify `retry_on` is restricted to idempotent requests and bounded by a retry budget.
- Compression: gzip/brotli HTTP filters are not enabled by default (`[8.4]`).

## Docker / Container builds
Files: Dockerfile, Containerfile, Dockerfile.*, *.dockerfile

- Build and runtime footprint: single-stage images shipping compilers, dev dependencies, and build caches bloat pull time and cold starts (`[13.1]`, `[13.2]`). Check multi-stage builds and `.dockerignore`.
- Runtime flags: check `NODE_ENV=production`, `PYTHONOPTIMIZE`, JVM container-aware heap limits (`-XX:MaxRAMPercentage`), Go `GOMAXPROCS` awareness for cgroup CPU quotas (`[6.5]`, `[12.5]`).
