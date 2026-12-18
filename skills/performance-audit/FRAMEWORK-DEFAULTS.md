# Framework, runtime, and build performance defaults

The planner of unit review and the packet builder of diff review (`framework-defaults.cjs`) put the section of a framework or toolchain into a packet only when a file of the unit, or a changed file, is a configuration of that framework or runtime. A file is a configuration when its path matches a pattern of `Files:`. When the section has an `Imports:` line, the text of the file must also hold one of those texts, unless its path matches a pattern of `Always:`: a `postgresql.conf` that never names `work_mem` runs with the default, and that is what the section is about. A pattern without `/` matches the file name; a pattern with `/` matches the end of the path; `*` matches any characters except `/`.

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
- Bundling and tree-shaking: check `optimizePackageImports` for large barrel packages of your own or less common ones. Next.js already optimises `lucide-react`, `date-fns`, `lodash-es`, `@mui/material`, `@mui/icons-material`, `recharts` and others, so do not report those. Plain `lodash` is CommonJS and is not covered. Also check `output: "standalone"` for container cold-start footprint (`[13.2]`, `[13.4]`).
- Caching: check `Cache-Control` headers in `headers()` and whether dynamic routes disable static/ISR caching unintentionally (`[8.10]`). Note version-dependent defaults: in Next.js 14 `fetch()` cached responses by default; starting in Next.js 15 `fetch()`, `GET` route handlers, and client router caches are uncached by default unless opted in (`cache: "force-cache"`, `revalidate`, or `use cache`) — verify the installed Next.js version in `package.json` / lockfile before assuming caching behaviour.

## Vite
Files: vite.config.js, vite.config.mjs, vite.config.cjs, vite.config.ts
Kind: supplement

- Production source maps and minification: `build.minify` is on by default for client builds and off for SSR builds, and `build.sourcemap` is `false` by default — check overrides that disable minification or ship inline source maps (`[5.8]`, `[13.2]`).
- Code splitting: check the manual chunks (`build.rollupOptions.output.manualChunks`; from Vite 8 the options live in `build.rolldownOptions`) and large dynamic-import boundaries when the main entry bundle grows large (`[12.6]`, `[13.2]`).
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
- Connection pooling: up to Prisma 6 the pool holds `num_physical_cpus * 2 + 1` connections per process, set by `?connection_limit=` in the URL. From Prisma 7 the driver adapter owns the pool (`pg` defaults to 10) and ignores that URL parameter. Either way, many replicas or serverless functions can overwhelm PostgreSQL without an external pooler (`[10.7]`).
- Query defaults: `findMany` without `take` returns unbounded rows (`[10.4]`), and `include` without `select` fetches all columns including large text/JSON blobs.

## Django
Files: settings.py, settings/*.py
Imports: INSTALLED_APPS, django

- Debug mode: `DEBUG = True` records every SQL query with its text, up to 9,000 on each connection (`[5.8]`). A web request clears the record when it starts. Management commands, Celery workers and other long-lived processes do not, so they carry it until `reset_queries()`.
- Database connections: `CONN_MAX_AGE` defaults to `0`, closing and reopening the database connection on every single HTTP request unless persistent connections or PgBouncer are configured (`[10.7]`, `[8.2]`).
- Templates: Django caches compiled templates by default. Only a `TEMPLATES` entry with its own `OPTIONS["loaders"]` that leaves out `django.template.loaders.cached.Loader` compiles them on every render (`[13.3]`).
- Caching: default `CACHES` uses `LocMemCache`, which is per-process and not shared across workers (`[9.8]`).

## Express / Fastify
Files: *.js, *.mjs, *.cjs, *.ts, *.mts, *.cts
Imports: express(), express.Router(, fastify(

- Node environment: Express disables view caching and runs slower error/template paths when `NODE_ENV` is not `production` (`[5.8]`).
- Compression and ETags: Express has no response compression middleware enabled by default (`[8.4]`), and `etag` defaults to weak ETags (computed by hashing the full response body in memory).
- Request parsing and streaming: `express.json()` buffers the whole payload in memory before the handler runs (`[4.10]`).
- JSON serialisation: Fastify achieves fast serialisation only when response JSON schemas are provided (`fast-json-stringify`); without schemas it falls back to `JSON.stringify` (`[8.5]`).

## nginx
Files: nginx.conf, nginx/*.conf, conf.d/*.conf, sites-enabled/*, sites-available/*, *.nginx
Imports: server_name, proxy_pass, location, listen

- Upstream keep-alive: before nginx 1.29.7, `proxy_http_version` defaults to `1.0` with `Connection: close`, so every proxied request opens a connection unless `proxy_http_version 1.1; proxy_set_header Connection "";` and `keepalive` in `upstream` are set (`[8.2]`). From 1.29.7, HTTP/1.1 and a cache of 32 connections are the default. Find the version before you report this.
- Kernel zero-copy and small packets: `sendfile` and `tcp_nopush` are `off` by default; check them for static files (`[7.4]`, `[8.3]`). `tcp_nodelay` is `on` by default, so report only an explicit `tcp_nodelay off;`.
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
- Runtime flags: check `NODE_ENV=production`, `PYTHONOPTIMIZE`, JVM container-aware heap limits (`-XX:MaxRAMPercentage`), and Go `GOMAXPROCS` against the cgroup CPU limit (`[6.5]`, `[12.5]`). Read the `go` line of `go.mod` first: from Go 1.25 the runtime follows the limit by itself on Linux, and setting `GOMAXPROCS` by hand turns that off.

## FastAPI / Flask / Starlette
Files: *.py
Imports: FastAPI(, APIRouter(, Flask(, Starlette(

- Event-loop blocking (FastAPI/Starlette): `async def` endpoints run directly on the asyncio event loop; calling synchronous database drivers, `requests`, or CPU work inside `async def` stalls every concurrent request on that worker (`[6.6]`, `[12.5]`). Plain `def` endpoints run in AnyIO's default 40-thread pool, which can itself saturate under blocking downstream I/O.
- Serialisation and validation: returning large ORM collections through Pydantic models without projection or pagination incurs per-field Python validation and serialisation overhead (`[8.5]`, `[10.4]`).
- Worker model: Flask's built-in development server is single-process/unsuitable for load; Gunicorn/Uvicorn worker count and worker class (`sync` vs `uvicorn.workers.UvicornWorker`) govern concurrency vs GIL contention (`[6.5]`, `[12.5]`).

## Ruby on Rails
Files: config/application.rb, config/environments/production.rb, config/database.yml, config/puma.rb
Imports: Rails, ActiveRecord, Puma

- Eager loading and N+1: ActiveRecord associations lazy-load by default; missing `includes` / `preload` / `eager_load` in controllers or views causes N+1 queries (`[10.1]`), and `strict_loading` is off by default.
- Connection pool and Puma threads: `config/database.yml` `pool` defaults to 5; if Puma `max_threads_count` exceeds `pool`, threads block waiting for a DB connection (`[10.7]`).
- Production flags: check `config.cache_classes = true` / `config.enable_reloading = false`, `config.eager_load = true`, and `config.cache_store` (default memory store is per-process, `[9.8]`).

## Spring Boot / JVM
Files: application.yml, application.yaml, application.properties, application-*.yml, application-*.yaml, application-*.properties, pom.xml, build.gradle, build.gradle.kts

- Open Session in View (`spring.jpa.open-in-view`): enabled (`true`) by default in Spring Boot, holding a JDBC database connection open across the entire HTTP request rendering phase and silently triggering lazy N+1 queries during JSON serialisation (`[10.1]`, `[10.6]`, `[10.7]`).
- Connection pool (HikariCP): default `maximum-pool-size` is 10 per instance; verify sizing against PostgreSQL/MySQL connection limits and replicas (`[10.7]`).
- Hibernate batching: `hibernate.jdbc.batch_size` is unset (`0`) by default, turning bulk saves into individual `INSERT`/`UPDATE` statements (`[10.5]`), and `IDENTITY` ID generation disables JDBC insert batching.
- JVM heap & GC: check container-aware heap sizing (`-XX:MaxRAMPercentage`), GC choice (`G1GC`, `ZGC`) for latency-sensitive services, and virtual threads / Tomcat thread-pool bounds (`[6.5]`, `[12.5]`).

## Go (`net/http` & `database/sql`)
Files: *.go
Imports: net/http, database/sql

- HTTP server and client timeouts: `http.Server` and `http.DefaultClient` have **zero** timeouts by default (`ReadHeaderTimeout`, `ReadTimeout`, `WriteTimeout`, `IdleTimeout`, `Client.Timeout` are all unbounded, `[8.8]`).
- HTTP transport connection pooling: `http.DefaultTransport` sets `MaxIdleConnsPerHost = 2` (despite `MaxIdleConns = 100`), causing connection churn and TIME_WAIT exhaustion under concurrent requests to the same upstream (`[8.2]`). Creating a new `&http.Transport{}` per request leaks idle connections and skips keep-alive.
- `database/sql` pooling: `SetMaxOpenConns` defaults to `0` (unlimited!), `SetMaxIdleConns` defaults to `2` (closing and reopening connections under modest concurrency), and `SetConnMaxLifetime` defaults to `0` (`[10.7]`).

## SQLAlchemy
Files: *.py
Imports: create_engine, create_async_engine, sqlalchemy

- Pool defaults: `QueuePool` defaults to `pool_size=5` and `max_overflow=10` (15 connections per process) with `pool_pre_ping=False`; check sizing across worker processes and connection staleness (`[10.7]`).
- Lazy loading: ORM relationships default to `lazy="select"`, firing an extra SQL query per parent row inside loops unless `selectinload` / `joinedload` is used (`[10.1]`).
- Bulk writes: a loop of `session.add()` pays unit-of-work overhead for every row (`[10.5]`). In SQLAlchemy 2.0, pass the rows to one statement: `session.execute(insert(Model), rows)`. `bulk_save_objects` and `bulk_insert_mappings` are legacy since 2.0; suggest them only for 1.4.

## Redis / Valkey
Files: docker-compose.yml, docker-compose.yaml, compose.yml, compose.yaml
Imports: redis, valkey
Always: redis.conf, valkey.conf, *.redis.conf, *.valkey.conf

- Eviction policy: `maxmemory` defaults to `0` (unlimited on 64-bit) and `maxmemory-policy` defaults to `noeviction`, causing writes to fail with OOM once memory fills rather than evicting LRU/LFU keys (`[9.3]`).
- Single-threaded command stalls: `KEYS *`, unbounded `SMEMBERS`/`HGETALL`/`LRANGE 0 -1`, and large `DEL` (instead of `UNLINK`) block the main event loop (`[9.6]`, `[6.6]`).
- Persistence & pipelining: `appendfsync always` fsyncs on every command (`[7.6]`), whereas pipelining or `MGET`/`MSET` avoids per-key RTTs (`[8.1]`, `[9.11]`).

## PostgreSQL (`postgresql.conf`)
Files: postgresql.conf, *.postgresql.conf

- Memory defaults: stock PostgreSQL defaults (`shared_buffers = 128MB`, `work_mem = 4MB`, `effective_cache_size = 4GB`) are far below what a production server can use, and a small `work_mem` makes sorts and hashes spill to disk (`[10.3]`). `work_mem` applies to each sort or hash of each connection, so raise it with the connection count in mind.
- Connections & autovacuum: high `max_connections` without PgBouncer degrades snapshot scalability (`[10.7]`), and disabled or overly throttled `autovacuum` causes table/index bloat and transaction-ID wraparound risk (`[10.15]`).

## webpack
Files: webpack.config.js, webpack.config.cjs, webpack.config.mjs, webpack.config.ts
Kind: supplement

- Mode and source maps: omitting `mode: "production"` disables minification and tree-shaking (`[5.8]`, `[13.2]`); `devtool: "eval"` or `"inline-source-map"` in production inflates bundle size.
- Code splitting and caching: check `optimization.splitChunks` and persistent filesystem cache (`cache: { type: "filesystem" }`) for bundle and build speed (`[13.2]`).

## Kubernetes workloads
Files: *.yaml, *.yml
Imports: kind: Deployment, kind: StatefulSet, kind: DaemonSet, kind: CronJob

- CPU limits and CFS throttling: setting tight `resources.limits.cpu` on bursty Go/JVM/Node services causes Linux CFS quota throttling spikes in p99 latency, and mismatches between `limits.cpu` and runtime thread pools (`GOMAXPROCS` before Go 1.25, `UV_THREADPOOL_SIZE`, JVM `ActiveProcessorCount`) cause oversubscription (`[6.5]`, `[12.5]`).
- Memory limits and OOMKill: missing `resources.requests`/`limits.memory` or setting JVM/Node max heap above container memory limits triggers abrupt OOMKills under traffic spikes (`[4.15]`).
- Autoscaling lag: HPA scaling on slow or lagging metrics without `minReplicas` headroom or pre-warmed readiness probes causes cold-start cascades during traffic surges (`[11.12]`, `[13.1]`).
