import { SegmentWindow, renderMedia } from '../hls/window.mjs';

// Bounded-concurrency runner shared across every track of a session, so
// segment copies use the runner's full bandwidth in parallel without an
// unbounded burst of downloads/uploads (each copy may buffer in memory
// when the origin sends no content-length).
//
// Two priorities: copies on the publish critical path (priority 1) jump
// ahead of queued prefetch copies (priority 0, the next segment copied
// early during the previous segment's period). Without this, a catch-up
// cycle's critical copies queued FIFO behind prefetches and behind the
// other tracks' catch-up copies, serializing into waves that turned a
// one-segment hiccup into a multi-segment publish gap. A queued
// prefetch that becomes critical can be upgraded by key.
export function createLimiter(limit = 8) {
  let currentLimit = limit;
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < currentLimit && queue.length) {
      let index = queue.findIndex(entry => entry.priority > 0);
      if (index === -1) index = 0;
      const [entry] = queue.splice(index, 1);
      active++;
      Promise.resolve().then(entry.task).then(entry.resolve, entry.reject)
        .finally(() => { active--; pump(); });
    }
  };
  const run = (task, { priority = 0, key = null } = {}) =>
    new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject, priority, key });
      pump();
    });
  // The session sizes this from the source itself (see discover()):
  // tracks = variants + renditions actually present in the master,
  // never a number assumed in advance.
  run.setLimit = (next) => {
    if (Number.isSafeInteger(next) && next >= 1) { currentLimit = next; pump(); }
  };
  run.getLimit = () => currentLimit;
  run.upgrade = (key) => {
    const entry = queue.find(item => item.key === key);
    if (entry) entry.priority = 1;
  };
  return run;
}

// Segment object keys are stable for the whole session: one folder
// (g0) forever, named by the published (monotonic) sequence plus a
// hash of the source URI. The old scheme incremented a generation
// folder (g2 -> g3 -> g4 -> g5 in the field) every time the selected
// window end moved backwards, which is exactly when a stale origin
// playlist dragged MEDIA-SEQUENCE back with it. The hash keeps the
// collision protection the generation folder existed for -- a source
// restart that reuses a published sequence number for different
// content lands on a different object -- without any visible folder
// switch, and the same source segment always maps to the same key.
export function segmentKeyHash(uri) {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < uri.length; i++) {
    hash ^= BigInt(uri.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0').slice(0, 10);
}

// Storage operations are supplied by the caller. A playlist is published only
// after every object it references has been copied successfully.
// How long a segment object stays in storage after it leaves the
// published window. The old formula (capacity x origin targetDuration
// + targetDuration, ~48s for 7x3.84s with target 6) kept only ~15-19
// segments (~58-73s) in R2: a viewer stalled or rewound by more than
// ~35-45s asked for segments that were already deleted and got 404.
// 240s after leaving the window keeps ~69 segments (~4.5 minutes
// total) per track. The number of R2 delete operations does not grow
// with retention (still one delete per segment, just later, and the
// session batches them into one DeleteObjects call); only stored
// bytes grow, to roughly 0.4 GB per 6-track channel at the measured
// bitrates, deleted in full when the session stops.
export const DEFAULT_RETENTION_SECONDS = 240;
// Explicit floor, in segments, on top of the seconds above: a segment
// object must survive at least this many segment durations after it
// leaves the published window, whatever duration the origin uses.
// 240s alone is ~62 segments at 3.84s but only 40 at 6s; the floor
// makes the guarantee duration-independent (6s segments are kept
// 360s, 2s segments still get the full 240s = 120 segments).
export const MIN_RETENTION_SEGMENTS = 60;

export function retentionSecondsFor(duration, retentionSeconds = DEFAULT_RETENTION_SECONDS) {
  const bySegments = Number.isFinite(duration) && duration > 0
    ? MIN_RETENTION_SEGMENTS * duration : 0;
  return Math.max(retentionSeconds, bySegments);
}

// Rolling bitrate samples per track (one per distinct segment URI).
// The old estimator kept a monotonic session-lifetime maximum, so a
// single anomalous segment (a short EXTINF carrying a full segment's
// bytes, a discontinuity segment, a scene-change spike) set the
// published BANDWIDTH forever. Samples now expire after this many
// segments (~15 minutes at 3.84s) and the peak estimate is a high
// percentile, so one outlier cannot lock the value, while a
// sustained match peak still registers within a few segments.
export const BITRATE_SAMPLE_WINDOW = 240;
export const BITRATE_PEAK_PERCENTILE = 0.98;

export function peakBitrateEstimate(samples) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1,
    Math.ceil(BITRATE_PEAK_PERCENTILE * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

// storage.copy() adapters return either the public URL string or
// { uri, bytes } when they know the copied size (the R2 adapter does).
// Every caller must go through this normalizer: copyMap() once took
// the raw result as a string, so CMAF/fMP4 playlists were published
// with EXT-X-MAP:URI="[object Object]" and no player could start,
// while TS sources (no init map) worked fine.
export function copyResultUri(result) {
  const uri = typeof result === 'string' ? result : result?.uri;
  if (typeof uri !== 'string' || !uri) throw new Error('Storage copy returned no URI');
  return uri;
}

export class TrackPublisher {
  constructor({ capacity, playlistKey, storage, now = Date.now, limiter = createLimiter(),
    retentionSeconds = DEFAULT_RETENTION_SECONDS }) {
    if (!Number.isFinite(retentionSeconds) || retentionSeconds < 0) {
      throw new Error('Invalid retention');
    }
    this.retentionSeconds = retentionSeconds;
    this.limiter = limiter;
    this.window = new SegmentWindow(capacity);
    this.playlistKey = playlistKey;
    this.storage = storage;
    this.now = now;
    this.lastSource = null;
    // Fixed at 0 for the life of the session (see segmentKeyHash):
    // the folder never switches, whatever the origin does.
    this.generation = 0;
    // High-water marks of what this track has actually published.
    // The session refuses to publish a window that would move either
    // number backwards, so MEDIA-SEQUENCE is monotonic by
    // construction, not by hoping the origin never rewinds.
    this.publishedStartSequence = null;
    this.publishedEndSequence = null;
    this.publishedDiscontinuitySequence = null;
    this.rejectedBitrateSamples = 0;
    this.pendingDeletes = [];
    this.targetDuration = null;
    this.maps = new Map();
    this.copied = new Map();
    // Measured segment bitrates (bits/s) from copied byte counts, used
    // by the session to correct the master's BANDWIDTH/CODECS. One
    // sample per distinct segment URI, rolling (see above).
    this.bitrateSamples = new Map();
    // Media inspection samples (see inspect.mjs): audio fingerprint
    // per published sequence and video frame counts, used by the
    // session to drop duplicate audio renditions and declare the
    // real FRAME-RATE in the sole master.
    this.audioFingerprints = new Map();
    this.audioSamples = new Map();
    this.frameRateSamples = [];
    this.copying = new Map();
    this.mapCopying = new Map();
  }

  get sampleCount() { return this.bitrateSamples.size; }

  get peakBitrate() {
    return peakBitrateEstimate([...this.bitrateSamples.values()]);
  }

  get frameRate() {
    if (!this.frameRateSamples.length) return null;
    const sorted = [...this.frameRateSamples].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  recordInspectSamples(selected, copiedAll) {
    selected.forEach((source, i) => {
      const inspect = copiedAll[i]?.inspect;
      if (!inspect) return;
      if (inspect.audioFingerprint && Number.isSafeInteger(source.sequence)) {
        this.audioFingerprints.set(source.sequence, inspect.audioFingerprint);
        while (this.audioFingerprints.size > 64) {
          this.audioFingerprints.delete(this.audioFingerprints.keys().next().value);
        }
      }
      if (inspect.audioSample && Number.isSafeInteger(source.sequence) &&
          this.audioSamples.size < 4 && !this.audioSamples.has(source.sequence))
        this.audioSamples.set(source.sequence, inspect.audioSample);
      if (inspect.videoFrames > 0 && source.duration > 0 &&
          this.frameRateSamples.length < 64) {
        this.frameRateSamples.push(inspect.videoFrames / source.duration);
      }
    });
  }

  get averageBitrate() {
    if (!this.bitrateSamples.size) return 0;
    let total = 0;
    for (const value of this.bitrateSamples.values()) total += value;
    return total / this.bitrateSamples.size;
  }

  // Record one bitrate sample per distinct segment. Re-preparing the
  // same window every poll cycle must not recount the same segments
  // (the old code re-measured the whole window each cycle, which was
  // harmless for a maximum but would bias any percentile/average).
  recordBitrateSamples(selected, copiedAll) {
    // A sample is bytes*8/EXTINF, so a segment whose EXTINF is far
    // from the track's normal duration (a truncated or discontinuity
    // segment carrying a full segment's bytes under a short EXTINF)
    // produces a doubled/halved bitrate that is not the rendition's
    // real peak. Enough of those (>=2% of the rolling window) lift
    // the p98 estimate above anything a player will actually fetch,
    // which is one way the published BANDWIDTH stayed 1.4-2.5x the
    // measured segment bitrate after the earlier correction. Reject
    // duration outliers against the selection's own median (so a
    // genuinely short-segment origin still measures correctly) and
    // reject bitrate outliers far above the running median.
    const durations = selected.map(s => s.duration)
      .filter(d => Number.isFinite(d) && d > 0).sort((a, b) => a - b);
    const medianDuration = durations.length
      ? durations[Math.floor(durations.length / 2)] : 0;
    selected.forEach((source, i) => {
      const bytes = copiedAll[i]?.bytes;
      if (!Number.isFinite(bytes) || bytes <= 0 || !(source.duration > 0)) return;
      if (this.bitrateSamples.has(source.uri)) return;
      if (medianDuration > 0 &&
          (source.duration < medianDuration / 2 ||
           source.duration > medianDuration * 1.5)) {
        this.rejectedBitrateSamples++;
        return;
      }
      const sample = bytes * 8 / source.duration;
      if (this.bitrateSamples.size >= 12) {
        const sorted = [...this.bitrateSamples.values()].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        if (median > 0 && sample > median * 2.5) {
          this.rejectedBitrateSamples++;
          return;
        }
      }
      this.bitrateSamples.set(source.uri, sample);
      while (this.bitrateSamples.size > BITRATE_SAMPLE_WINDOW) {
        this.bitrateSamples.delete(this.bitrateSamples.keys().next().value);
      }
    });
  }

  async copySegment(source, { priority = 1 } = {}) {
    const cached = this.copied.get(source.uri);
    if (cached) return cached;
    if (this.copying.has(source.uri)) {
      // A queued prefetch of this segment becomes critical now.
      if (priority > 0) this.limiter.upgrade?.(`${this.playlistKey}|${source.uri}`);
      return this.copying.get(source.uri);
    }
    const task = this.limiter(async () => {
      const prefix = this.playlistKey.replace(/\.m3u8$/, '');
      const extension = new URL(source.uri).pathname.match(/\.[a-z0-9]{2,5}$/i)?.[0].toLowerCase() ?? '.bin';
      const key = `${prefix}/g0/s${source.sequence}-${segmentKeyHash(source.uri)}${extension}`;
      const [result, map] = await Promise.all([
        this.storage.copy(source.uri, key),
        source.map ? this.copyMap(source.map, prefix) : null,
      ]);
      const uri = copyResultUri(result);
      const bytes = typeof result === 'string' ? null : (result.bytes ?? null);
      const inspect = typeof result === 'string' ? null : (result.inspect ?? null);
      const copied = { uri, map, objectKey: key, bytes, inspect };
      this.copied.set(source.uri, copied);
      return copied;
    }, { priority, key: `${this.playlistKey}|${source.uri}` })
      .finally(() => this.copying.delete(source.uri));
    this.copying.set(source.uri, task);
    return task;
  }

  async copyMap(mapUri, prefix) {
    if (this.maps.has(mapUri)) return this.maps.get(mapUri);
    if (!this.mapCopying.has(mapUri)) {
      const index = this.maps.size + this.mapCopying.size;
      const extension = new URL(mapUri).pathname.match(/\.[a-z0-9]{2,5}$/i)?.[0].toLowerCase() ?? '.mp4';
      this.mapCopying.set(mapUri,
        this.storage.copy(mapUri, `${prefix}/init-${index}${extension}`)
          .then(result => { const uri = copyResultUri(result); this.maps.set(mapUri, uri); return uri; })
          .finally(() => this.mapCopying.delete(mapUri)));
    }
    return this.mapCopying.get(mapUri);
  }

  // Build the next window from an explicitly selected, already aligned
  // segment list without publishing or committing anything. The session
  // prepares publishable tracks in parallel under a copy deadline and
  // publishes those that are ready; a slow or failing track holds its
  // previous playlist instead of freezing every rendition.
  async prepare(media, selected, { discontinuitySequence = 0, start = null, targetDuration = null } = {}) {
    // Last line of defence for the published playlist, whatever the
    // caller selected: never publish the same segment URI twice under
    // two sequence numbers (hls.js answers with levelParsingError and
    // the viewer sees the same seconds twice), and never publish a
    // sequence jump (a missing source segment) without renumbering
    // contiguously and marking a discontinuity. PROGRAM-DATE-TIME,
    // already attached by the session, keeps cross-track sync.
    selected = sanitizeSelection(selected);
    // No generation increment on a backwards window any more: the
    // session holds such a cycle instead of publishing it, and the
    // object key's source hash (not a folder switch) prevents any
    // collision if a restart reuses a sequence number.
    const next = new SegmentWindow(this.window.capacity);
    // DISCONTINUITY-SEQUENCE must never decrease either (an origin
    // restart can reset it); hold the published high-water mark.
    next.discontinuitySequence = Math.max(discontinuitySequence,
      this.publishedDiscontinuitySequence ?? 0);
    next.start = start;
    const copiedAll = await Promise.all(selected.map(source => this.copySegment(source)));
    selected.forEach((source, i) => next.append({ ...source, ...copiedAll[i], sourceUri: source.uri }));
    const selectedKeys = new Set(next.segments.map(s => s.objectKey));
    const removed = this.window.segments.filter(s => !selectedKeys.has(s.objectKey));
    this.recordBitrateSamples(selected, copiedAll);
    this.recordInspectSamples(selected, copiedAll);
    const body = renderMedia(next, { targetDuration: targetDuration ?? media.targetDuration, start });
    const changed = body !== this.lastBody;
    return { media, selected, next, removed, body, generation: 0, changed,
      startSequence: selected[0]?.sequence ?? null,
      endSequence: selected.at(-1)?.sequence ?? null };
  }

  commit(prepared) {
    this.window = prepared.next;
    this.lastSource = prepared.selected.at(-1) ?? this.lastSource;
    this.targetDuration = prepared.media.targetDuration;
    this.lastBody = prepared.body;
    if (prepared.startSequence !== null) {
      this.publishedStartSequence = Math.max(
        this.publishedStartSequence ?? -Infinity, prepared.startSequence);
    }
    if (prepared.endSequence !== null) {
      this.publishedEndSequence = Math.max(
        this.publishedEndSequence ?? -Infinity, prepared.endSequence);
    }
    this.publishedDiscontinuitySequence = Math.max(
      this.publishedDiscontinuitySequence ?? 0,
      prepared.next.discontinuitySequence);
    this.scheduleDeletes(prepared.removed,
      new Set(prepared.next.segments.map(s => s.objectKey)));
  }

  async update(media) {
    if (!media.segments.length) return false;
    let incoming = media.segments;
    let discontinuity = false;
    if (!this.lastSource) incoming = incoming.slice(-1);
    else {
      const last = this.lastSource;
      const overlap = incoming.find(s => s.sequence === last.sequence && s.uri === last.uri);
      if (overlap) incoming = incoming.filter(s => s.sequence > last.sequence);
      else if (incoming[0].sequence === last.sequence + 1) {
        // The source window advanced without losing a segment.
      } else if (incoming[0].sequence > last.sequence + 1) {
        discontinuity = true;
      } else {
        // Source restart/rewind: published numbering continues from
        // the window's own nextSequence (never backwards) and the
        // object key hash prevents collision; no folder switch.
        discontinuity = true;
        incoming = incoming.slice(-1);
      }
    }
    // Never publish the same segment URI twice (see prepare()).
    incoming = incoming.filter((source, i, all) =>
      all.findIndex(other => other.uri === source.uri) === i &&
      this.window.segments.every(s => s.sourceUri !== source.uri));
    if (!incoming.length) return false;

    const next = new SegmentWindow(this.window.capacity);
    next.segments = this.window.segments.map(s => ({ ...s }));
    next.nextSequence = this.window.nextSequence;
    next.discontinuitySequence = this.window.discontinuitySequence;
    const removed = [];
    const copiedIncoming = await Promise.all(
      incoming.map(source => this.copySegment(source)));
    this.recordBitrateSamples(incoming, copiedIncoming);
    this.recordInspectSamples(incoming, copiedIncoming);
    for (const source of incoming) {
      const { uri, map, objectKey: key } = this.copied.get(source.uri);
      removed.push(...next.append({ ...source, sequence: undefined, uri, map, objectKey: key, sourceUri: source.uri,
        discontinuity: source.discontinuity || discontinuity }));
      discontinuity = false;
    }
    const body = renderMedia(next, { targetDuration: media.targetDuration, start: media.start });
    await this.storage.publish(this.playlistKey, body);
    this.lastBody = body;
    this.window = next;
    this.lastSource = incoming.at(-1);
    this.targetDuration = media.targetDuration;
    if (next.segments.length) {
      this.publishedStartSequence = Math.max(
        this.publishedStartSequence ?? -Infinity, next.segments[0].sequence);
      this.publishedEndSequence = Math.max(
        this.publishedEndSequence ?? -Infinity, next.segments.at(-1).sequence);
      this.publishedDiscontinuitySequence = Math.max(
        this.publishedDiscontinuitySequence ?? 0, next.discontinuitySequence);
    }
    this.scheduleDeletes(removed, new Set(next.segments.map(s => s.objectKey)));
    return true;
  }

  // Schedule evicted objects for deletion after the retention period.
  // An object still referenced by the new window must never be
  // scheduled: when a source repeats one segment URI (the subtitle
  // track that pointed every entry at g0/s0.bin), the same objectKey
  // was both "removed" and still published, retention deleted it
  // under the live playlist, and the copy cache then prevented any
  // re-copy, leaving a permanent 404 that killed hls.js.
  scheduleDeletes(removed, stillReferenced) {
    const queued = new Set(this.pendingDeletes.map(item => item.key));
    for (const segment of removed) {
      if (!segment.objectKey || stillReferenced.has(segment.objectKey) ||
          queued.has(segment.objectKey)) continue;
      queued.add(segment.objectKey);
      this.pendingDeletes.push({
        key: segment.objectKey,
        after: this.now() +
          retentionSecondsFor(segment.duration, this.retentionSeconds) * 1000 });
    }
  }

  dueDeleteKeys() {
    const due = this.pendingDeletes.filter(item => item.after <= this.now());
    this.pendingDeletes = this.pendingDeletes.filter(item => item.after > this.now());
    return due;
  }

  // Record the outcome of deleting due keys: failures are requeued for
  // the next collect, successes evict the copy cache so a segment that
  // reappears later is copied again instead of pointing at a deleted
  // object forever.
  finishDeletes(deletedKeys, failedItems) {
    const deleted = new Set(deletedKeys);
    for (const [uri, copied] of this.copied) {
      if (deleted.has(copied.objectKey)) this.copied.delete(uri);
    }
    this.pendingDeletes.push(...failedItems);
  }

  async collect() {
    const due = this.dueDeleteKeys();
    if (!due.length) return;
    const results = await Promise.allSettled(due.map(item => this.storage.remove(item.key)));
    const deleted = [];
    const failed = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') deleted.push(due[i].key);
      else failed.push(due[i]);
    });
    this.finishDeletes(deleted, failed);
  }
}

// Drop repeated source URIs and repair sequence gaps in one selected
// window. A dropped repeat or a missing segment marks the next kept
// segment as a discontinuity, and sequence numbers are renumbered to
// run contiguously from the first kept segment whenever anything was
// dropped or a jump was found.
export function sanitizeSelection(selected) {
  const seen = new Set();
  const kept = [];
  let broken = false;
  let discontinuityNext = false;
  for (const segment of selected) {
    if (seen.has(segment.uri)) { broken = true; discontinuityNext = true; continue; }
    seen.add(segment.uri);
    const previous = kept.at(-1);
    if (previous && Number.isSafeInteger(segment.sequence) &&
        Number.isSafeInteger(previous.sequence) &&
        segment.sequence !== previous.sequence + 1) {
      broken = true;
      discontinuityNext = true;
    }
    kept.push(discontinuityNext && kept.length
      ? { ...segment, discontinuity: true } : segment);
    discontinuityNext = false;
  }
  if (!broken || !kept.length) return kept;
  const base = Number.isSafeInteger(kept[0].sequence) ? kept[0].sequence : 0;
  return kept.map((segment, i) => ({ ...segment, sequence: base + i }));
}
