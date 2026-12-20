# HLS development modules

The processing modules are connected to the existing GitHub Actions run
path through `scripts/relay-server.mjs`: the workflow starts that one Node
process, which serves the Flash Bot relay contract unchanged and starts an
HLS session on authenticated `POST /hls` (same key and allowlists), fetching
the source with the stream's Origin/Referer and publishing to R2. `GET /hls`
reports status and the public master URL; `DELETE /hls` stops the session.
Without R2 secrets the engine is disabled and the relay is unaffected.

## Components

- `src/hls/playlist.mjs` parses master and media playlists.
- `src/hls/window.mjs` renders playlists and maintains segment windows.
- `src/relay/track.mjs` publishes a track after its media objects are copied.
- `src/relay/session.mjs` coordinates tracks, publishes the master when all
  are ready and republishes it periodically (every 60 seconds by default)
  so an externally deleted master object self-heals within one interval
  instead of staying at 404 while the track playlists keep advancing.
- `src/relay/poll.mjs` polls tracks using a caller-supplied playlist reader.
- `src/storage/r2.mjs` implements object operations using a caller-supplied client and source reader.

## Interfaces

Construct a `PlaylistSession` with a unique `baseKey`, a storage adapter and
an optional `capacity`. Without a capacity, each track uses its initial
playlist length, with a minimum of three segments.

The storage adapter implements `publicUrl(key)`, `copy(source, key)`,
`publish(key, text)` and `remove(key)`. Copy returns the public object URL.
The R2 adapter's source reader returns a body, byte length and optional content
type. The body can be a stream supported by the supplied object-store client.

`pollSession` accepts the session, master URL, playlist reader and an abort
signal. The reader returns playlist text. Optional callbacks report cycles and
errors. The caller owns transport, lifecycle and session concurrency.

## Behavior and limits

The first update copies only the latest segment. Later updates copy newly
observed segments, grow the window and defer removal of evicted objects.
Publication failures leave the last committed window intact. Initialisation
objects are retained for the session lifetime.

This prototype supports ordinary HLS media playlists with complete segments
and optional initialization maps. Encrypted playlists, byte ranges and
low-latency parts are rejected. Source gaps are marked with discontinuities.
Cross-track timing and real-player compatibility require validation against
the actual source. The initial window length is a heuristic and can be
overridden.

R2 cache headers are requested by the adapter: segments and the session
master are cacheable, media playlists are published with
`Cache-Control: no-store` because they are rewritten every few seconds as
the live window advances. The CDN in front of the public host must honour
that. A cache rule that caches everything on the host with an edge-TTL
override (for example a rule created to cache segments) also caches the
media playlists and ignores the origin headers, which freezes
`MEDIA-SEQUENCE` at whatever copy was cached first while the engine keeps
advancing in R2; the segments referenced by the frozen playlist are then
deleted after their retention period and the player fails with an I/O
error. The public host therefore needs a rule placed before any
cache-everything segment rule that bypasses the cache (or respects the
origin TTL) for playlists, for example:

```text
(http.host eq "cdn.example.test" and ends_with(http.request.uri.path, ".m3u8"))
-> Bypass cache
```

Segments keep the long edge TTL. Live R2 publication still requires
validation against the actual source and bucket; the relay contract itself
is covered by tests.

## R2 session runner

`src/runtime/r2-session.mjs` connects the HLS session to the R2 S3-compatible
client and source reader. `scripts/run-r2.mjs` runs one bounded development
session. It defaults to seven segments and a maximum of 900 seconds.

The runner requires the non-secret settings `R2_ACCOUNT_ID`, `R2_BUCKET`
and `R2_PUBLIC_BASE`, plus an available R2 client identity in its runtime.
Run `npm run r2:run -- <playlist-url> 7 60` in a configured environment.
The master URL is printed after the tracks are published.

This standalone runner remains for bounded development sessions; the workflow
path above is the connected one. Neither provisions an R2 bucket. Objects under the unique session prefix
remain in storage after the run, so their retention must be managed separately.

## Synthetic benchmark

Run `node scripts/benchmark-hls.mjs 100` to exercise four sessions with five
tracks each. The report covers in-memory processing only. It does not establish
GitHub Runner capacity, network throughput or R2 latency.
