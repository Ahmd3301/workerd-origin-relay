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
- `src/relay/session.mjs` coordinates tracks and publishes the master
  exactly once, at the start of the session, when every core track is
  ready and caught up. It is never rewritten while the stream runs:
  BANDWIDTH/CODECS are measured from the first window and frozen, a
  proven-valid subtitle rendition is included `DEFAULT=NO` (an unproven
  one gets a short bounded decision window, a proven-broken one is
  omitted), and an externally deleted master is not self-healed.
  Stopping deletes the session prefix; restarting creates a new prefix
  and writes that session's single master.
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

All renditions are polled in one coordinated cycle, their windows are cut
to one common time interval, and the playlists are published together, so
no rendition advances a segment ahead of the others. Segment start times
come from EXT-X-PROGRAM-DATE-TIME when present, or from a start timestamp
embedded in the segment name (some origins carry no PDT and synchronize
purely by PTS inside the segments, with the name timestamp mirroring it);
without either, origin media sequences are preserved as the shared
timeline instead of renumbering each track from its own arrival.
Synchronized segments share one sequence number, EXT-X-START and the
DISCONTINUITY-SEQUENCE relationship are preserved from the origin, and a
consistent PROGRAM-DATE-TIME is generated from each segment's true start
time when the origin provides none. Publication failures leave the last
committed window intact. Initialisation objects are retained for the
session lifetime.

This prototype supports ordinary HLS media playlists with complete segments
and optional initialization maps. Encrypted playlists, byte ranges and
low-latency parts are rejected. Source gaps are marked with discontinuities.
Real-player compatibility still requires validation against the actual
source after a restart. The window length can be overridden.

R2 cache headers are requested by the adapter: the once-written session
master carries `public, max-age=10800` (3 hours, matching the domain
cache rule for `master.m3u8`), segments carry 600 seconds, and media
playlists are published with `Cache-Control: no-store` because they are
rewritten every few seconds as the live window advances; the domain
cache rule gives those playlists a 2-second edge TTL and segments
600 seconds. Live R2 publication still requires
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
