# Part 8: Network and Protocol
Signals: http, https, fetch, axios, reqwest, urllib, httpx, grpc, rpc, socket, tcp, udp, tls, ssl, keep[-_]?alive, pool, timeout, retry, backoff, jitter, compress*, gzip, brotli, zstd, protobuf, json, serializ*, deserializ*, marshal, unmarshal, websocket, sse, event_?source, cache[-_]?control, etag, if[-_]?none[-_]?match, nodelay, singleflight, hedge, poll, webhook, rest_?template, web_?client, feign_?client, http_?client, url_?open, requests\.(?:get|post|put|delete|session), (?:get|post)_?for_?(?:object|entity)
Path signals: net, http, api, client, server, rpc, grpc, proto, proxy, gateway, webhook, transport, socket, fetch

#### When to use this file

Reach for this file when code makes outbound HTTP/RPC/socket calls, serves network responses, serialises/deserialises wire payloads, manages connection pools or TLS handshakes, handles retries/timeouts, or streams data over the wire. Network round trips and serialisation often dominate wall-clock latency by multiples.

## Core discipline (include in every agent prompt for this domain)

```
- Count network round trips per logical user operation: round trips almost always dominate payload bytes on WAN/cross-AZ paths.
- Check both sides of every client: connection reuse/pooling, timeouts/deadlines, retry/backoff/jitter, compression, and streaming/backpressure.
- Never recommend retrying non-idempotent mutations or hedging without a cap.
- Distinguish deployment/topology facts not visible in source (region placement, CDN edge config) as `open` / `needs_validation` or `holds_if`.
```

## Round trips, pooling, and transport performance classes
Signals: fetch, http, client, request, pool, keepalive, keep_alive, connection, socket, tcp, nodelay, tls, ssl, handshake, resumption, http2, multiplex, pipeline, hol, queue

**[8.1] Round trips and chatty protocols**
Network latency is paid per round trip, so the number of exchanges matters more than their size. Look for loops that issue one remote call per item, for sequences of calls in which each fetches something the previous one could have returned, and for clients that request data in many small pieces. Batch endpoints, pipelining, and multi-get operations collapse them.

**[8.2] Connection reuse and pooling**
Opening a connection costs a transport handshake and usually a cryptographic one. Look for clients constructed per request, for keep-alive disabled or idle timeouts shorter than the request interval, for pools too small (requests queue) or too large (the server is overwhelmed), and for protocols without multiplexing used where many concurrent requests go to one host.

**[8.3] Small-packet behaviour**
Nagle's algorithm delays small sends in order to coalesce them, and it interacts badly with delayed acknowledgements to add tens of milliseconds to request-response exchanges. Look for latency-sensitive protocols that write a message in several small pieces, and check whether the `TCP_NODELAY` socket option is set, or better, whether each message is written in a single call.

**[8.11] TLS and handshake cost**
A full cryptographic handshake costs round trips and asymmetric cryptography. Look for session resumption being disabled, for short-lived connections that force a handshake per request, for an outdated protocol version that requires more round trips, and for encryption terminated and re-established at several internal hops without need.

**[8.12] Head-of-line blocking**
When ordered delivery forces later items to wait behind a slow or lost earlier one, a single delay stalls everything queued behind it. Look for a single connection or a single ordered queue carrying unrelated traffic, for one slow request stalling a pipelined connection, and for large low-priority transfers sharing a channel with small urgent ones.

## Payloads, serialisation, streaming, and caching performance classes
Signals: payload, json, protobuf, msgpack, cbor, serializ*, deserializ*, encode, decode, marshal, compress*, gzip, brotli, zstd, stream, backpressure, cache_control, etag, last_modified, if_none_match, vary, cdn, paginat*

**[8.4] Payload size and compression**
Bytes sent cost bandwidth, time, and serialisation work at both ends. Look for responses that include fields the client never reads, for unpaginated lists, for uncompressed text payloads of significant size, for compression applied to data that is tiny or already compressed, and for an algorithm or level ill-matched to the case (slow and dense for live traffic, or fast and loose for archival).

**[8.5] Serialisation cost**
Encoding and decoding are pure overhead and often rank near the top of a service's profile. Look for text formats on high-volume internal paths where a compact binary format would do, for the same payload parsed and re-serialised at several layers, for whole documents decoded to read one field, and for serialisation used as a means of deep-copying or comparing objects.

**[8.6] Streaming and backpressure across the wire**
A sender that outpaces its receiver must buffer, drop, or slow down. Look for producers that write to sockets or streams without honouring the signal that the peer is not keeping up (`drain`/flow-control), for unbounded outgoing message queues per connection, and for large responses delivered in one piece where streaming would lower both latency to first byte and peak memory.

**[8.10] HTTP caching and conditional requests**
The protocol's own caching machinery avoids both computation and transfer. Look for responses that could carry `Cache-Control` headers and do not, for static or slowly changing resources served without validators (`ETag`, `Last-Modified`), for clients that never issue conditional requests (`If-None-Match`, `If-Modified-Since`), and for content that could be served from an edge cache and is instead generated at the origin every time.

## Coalescing, retries, push vs poll, and tail latency performance classes
Signals: coalesce, singleflight, dedup, timeout, deadline, retry, backoff, jitter, idempotent, hedge, tail, poll, setinterval, sse, websocket, webhook, subscribe, region, latency

**[8.7] Request coalescing and deduplication**
When several callers ask for the same thing at the same moment, one request can serve them all. Look for identical concurrent calls to a backend, such as many requests loading the same record or configuration, and introduce a single-flight mechanism that shares the in-progress result. Within one request, look for the same remote data fetched more than once by different components.

**[8.8] Timeouts, retries and backoff**
Missing timeouts let slow dependencies exhaust resources, and naive retries multiply load exactly when a dependency is struggling. Look for remote calls with no deadline, for immediate or fixed-interval retries without exponential backoff and jitter, for retries at several layers that compound, for the absence of a retry budget, and for retries of operations that are not idempotent.

**[8.13] Push versus poll**
Polling for changes wastes requests when nothing has changed and adds delay when something has. Look for clients polling on a timer for status, for services polling each other for work, and for short polling intervals chosen to mask the delay. Server-sent events, WebSockets, long polling, webhooks, or queue subscriptions deliver changes as they occur.

## More performance classes

**[8.9] Hedging and tail tolerance**
Signals: hedge, fanout, fan_out, tail, p99, replica, backup_request, slow_backend
When a small fraction of requests is very slow, sending a second copy after a short delay and taking whichever answers first cuts the tail sharply for modest extra load. Look for fan-out requests whose overall latency is set by the slowest of many backends, and for read-only, idempotent calls with a long tail. Hedging must be capped so that it cannot amplify an overload.

**[8.14] Geographic placement**
Signals: region, multi_region, cross_region, edge, cdn, geo, replica, origin
The speed of light sets a floor on cross-region latency that no code change can lower. Look for services that sit far from the data stores they call most, for request paths that cross regions several times, and for users served from a single distant region. Placing computation beside its data, replicating read-mostly data towards users, and caching at the edge address this.

## Universal moves (apply across the above)

- Search for HTTP/RPC client constructors (`new Client`, `reqwest::Client::new`, `http.Client{}`, `httpx.AsyncClient`, `new Agent`) inside request handlers or loops — each one throws away connection pools and TLS session caches (`[8.2]`, `[8.11]`).
- Search every outbound call for missing timeouts (`[8.8]`), missing batching inside loops (`[8.1]`), and missing `Cache-Control` / `ETag` on read-heavy endpoints (`[8.10]`).
- Inspect internal service boundaries for repeated JSON encode/decode loops (`[8.5]`).

## Validation rules (apply before reporting ANY finding here)

1. For `[8.1]` (chatty protocols), cite the loop or call sequence and show that the remote call executes per item or sequentially without dependency.
2. For `[8.2]` (connection reuse), verify whether the runtime/library shares a global default pool (e.g., Node global `fetch` undici dispatcher, Go `http.DefaultTransport`) before claiming connections are not reused.
3. For `[8.8]` (retries), confirm idempotency before recommending retries; for missing timeouts, check whether a parent context/client default already sets a deadline.
4. For `[8.10]` (HTTP caching), never suggest public caching for user-specific or authenticated responses without verifying `Vary` / `private` / cache-isolation requirements (flag privacy/correctness risk in `risk`).
