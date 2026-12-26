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
// (g0) forever, named only by a hash of the source URI. The published
// sequence is deliberately NOT part of the object name: prefetch and
// smoothing copy segments before their final playlist position is
// known, and freezing a guessed sequence into the object name made
// the same number appear with different hashes in overlapping
// playlists (media sequence mismatch). Identity/sequence allocation
// below is the only authority for numbers; object storage is not.
export function segmentKeyHash(uri) {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < uri.length; i++) {
    hash ^= BigInt(uri.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

export function segmentIdentityKey(segment) {
  return segment?.identityKey ?? segment?.sourceUri ?? segment?.uri;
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

// A segment may carry less media than its EXTINF declares. Below this the
// difference is a rounding artifact at the segment tail; above it, the
// playlist would promise time the media does not contain.
export const SHORTFALL_TOLERANCE_SECONDS = 0.25;

// Standard broadcast frame rates, slowest first. Used only to read a
// single segment's frame count as a duration before the track has a
// measured rate of its own.
export const STANDARD_FRAME_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60];

export function standardFrameRate(implied) {
  if (!(implied > 0)) return null;
  for (let i = STANDARD_FRAME_RATES.length - 1; i >= 0; i--) {
    if (STANDARD_FRAME_RATES[i] <= implied * 1.02) return STANDARD_FRAME_RATES[i];
  }
  return STANDARD_FRAME_RATES[0];
}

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
    // Published-sequence identity registry for this track. A segment
    // identity (source URI for live; loop+index occurrence for VOD)
    // keeps one sequence for the whole session, and a sequence is
    // never reassigned to a different identity. Reservations are made
    // when a candidate is reconciled, before smoothing/cap trimming,
    // so a held segment cannot lose its number to another segment.
    this.sequenceByIdentity = new Map();
    this.identityBySequence = new Map();
    this.publishedIdentities = new Set();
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

  // A segment whose media is materially shorter than its declared EXTINF
  // leaves a hole in the published timeline: the playlist promises time the
  // media does not contain, and a player that reaches the edge of it stops
  // there and cannot cross (measured 2026-12-23: a 360p segment carrying 60
  // frames - 2.40s - under a 3.840s EXTINF; the player sat at 199.71s with
  // 9.7s buffered for 25 seconds, then seeked 17s forward). The engine
  // already measures the real frame count of every copied segment, so the
  // disagreement is resolved here: publish the true duration. A shortfall
  // that small is a duration error, not a discontinuity - the media still
  // runs continuously from the previous segment, so telling the truth about
  // its length keeps the timeline monotonic and gives a player nothing to
  // stall on, where a discontinuity would force it to flush and re-buffer.
  mediaDurationOf(source, inspect) {
    if (!inspect || !(inspect.videoFrames > 0) || !(source.duration > 0)) return null;
    if (!this.frameRateSamples.length) {
      // No history yet: the first segment of a session used to be
      // published unchecked, so a short first segment promised time
      // the media did not contain until a second segment supplied a
      // rate. Derive the rate from this segment's own frames instead
      // of waiting, so the check never delays the first publish.
      // frames/duration on its own is circular (it reproduces the
      // declared duration exactly), so the implied rate is snapped to
      // the nearest standard broadcast rate at or below it. A
      // truncated segment implies a rate below every standard rate and
      // takes the slowest one, the most generous reading of its
      // frames, which is still shorter than its EXTINF.
      const rate = standardFrameRate(inspect.videoFrames / source.duration);
      if (!(rate > 0)) return null;
      return inspect.videoFrames / rate;
    }
    const sorted = this.frameRateSamples.slice().sort((a, b) => a - b);
    const fps = sorted[Math.floor(sorted.length / 2)];
    if (!(fps > 0)) return null;
    return inspect.videoFrames / fps;
  }

  // Rewrite the declared duration of any segment whose media is materially
  // shorter, before the window is built from these segments, so the
  // published playlist can only ever describe time the media contains.
  applyShortfallDurations(selected, copiedAll) {
    selected.forEach((source, i) => {
      const inspect = copiedAll[i]?.inspect;
      const media = this.mediaDurationOf(source, inspect);
      if (media === null) return;
      if (source.duration - media > SHORTFALL_TOLERANCE_SECONDS) {
        source.declaredDuration = source.duration;
        source.duration = Math.round(media * 1000) / 1000;
        source.shortfallAdjusted = true;
      }
    });
  }

  recordInspectSamples(selected, copiedAll) {
    selected.forEach((source, i) => {
      const inspect = copiedAll[i]?.inspect;
      if (!inspect) return;
      if (source.shortfallAdjusted) return;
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


  hasIdentity(segment) {
    return this.sequenceByIdentity.has(segmentIdentityKey(segment));
  }

  // A source that re-numbered (restart epoch) serves the same URIs under
  // new numbers. Dropping the identity maps is what lets the window be
  // re-anchored and republished instead of held until the new numbering
  // climbs past the published end (live 2026-12-26 21:26, +71,000 in one
  // step, 39-second freeze). Genuine intra-epoch repeats are unaffected:
  // they are detected on the same epoch's numbering, not across epochs.
  resetIdentities() {
    this.publishedIdentities.clear();
    this.sequenceByIdentity.clear();
  }

  reserveIdentity(segment, sequence) {
    const identity = segmentIdentityKey(segment);
    const existing = this.sequenceByIdentity.get(identity);
    if (existing !== undefined) return existing;
    const owner = this.identityBySequence.get(sequence);
    if (owner !== undefined && owner !== identity) return null;
    this.sequenceByIdentity.set(identity, sequence);
    this.identityBySequence.set(sequence, identity);
    return sequence;
  }

  markPublished(selected) {
    for (const segment of selected) {
      if (!Number.isSafeInteger(segment.sequence)) continue;
      const reserved = this.reserveIdentity(segment, segment.sequence);
      if (reserved === segment.sequence) {
        this.publishedIdentities.add(segmentIdentityKey(segment));
      }
    }
  }

  // Reconcile candidate proposal numbers with identities already
  // reserved/published on this track. Proposals come from the common
  // timeline and preserve cross-track sync for new segments, but they
  // are never allowed to move a known segment or reuse its number:
  // - known identities anchor the window at their fixed numbers, even
  //   when the whole candidate shifted by one segment;
  // - unknown segments before/between anchors are kept only when they
  //   fit exactly into a free number, otherwise the window is shorter
  //   temporarily instead of refilling it under a reused number;
  // - unknown tail segments continue consecutively after the last
  //   anchor (a source gap becomes a discontinuity, not a renumber
  //   of already published segments);
  // - with no anchor, a candidate overlapping published numbers is a
  //   restart/new content and starts after the published end.
  reconcileSelection(selected, { keepNumbers = false } = {}) {
    selected = sanitizeSelection(selected);
    if (!selected.length) return selected;
    const known = selected.map(segment =>
      this.sequenceByIdentity.get(segmentIdentityKey(segment)) ?? null);
    const output = [];
    const append = (segment, sequence) => {
      const reserved = this.reserveIdentity(segment, sequence);
      if (reserved === null) return false;
      output.push({ ...segment, sequence: reserved });
      return true;
    };

    if (!known.some(sequence => sequence !== null)) {
      let start = Number.isSafeInteger(selected[0].sequence)
        ? selected[0].sequence : 0;
      let discontinuityFirst = false;
      if (this.publishedEndSequence !== null &&
          start <= this.publishedEndSequence) {
        // A source that re-numbered keeps the same content under new
        // numbers, and the session has already re-anchored the window so
        // its edge is exactly one past the published end. Renumbering it
        // forward here would publish a whole window ahead at once (a
        // +capacity MEDIA-SEQUENCE jump); keep the anchored numbers.
        if (!keepNumbers) {
          start = this.publishedEndSequence + 1;
          discontinuityFirst = true;
        }
      }
      selected.forEach((segment, i) => {
        append(discontinuityFirst && i === 0
          ? { ...segment, discontinuity: true } : segment, start + i);
      });
      return output;
    }

    for (let i = 0; i < selected.length; i++) {
      const segment = selected[i];
      const fixed = known[i];
      if (fixed !== null) {
        if (output.length && fixed !== output.at(-1).sequence + 1) {
          // A numeric gap (or overlap) before a fixed segment cannot
          // be represented in a playlist: positions are implicit and
          // consecutive. Drop the preceding candidate prefix rather
          // than implicitly renumbering the fixed segment.
          output.length = 0;
        }
        append(segment, fixed);
        continue;
      }
      const nextKnownIndex = known.findIndex((sequence, j) =>
        j > i && sequence !== null);
      if (nextKnownIndex !== -1) {
        const desired = known[nextKnownIndex] - (nextKnownIndex - i);
        const fits = output.length
          ? desired === output.at(-1).sequence + 1
          : this.publishedStartSequence === null ||
            desired >= this.publishedStartSequence;
        if (fits) append(segment, desired);
        // Otherwise omit it: a shorter window is safe, reusing the
        // number or shifting the anchor is the mismatch mechanism.
        continue;
      }
      if (!output.length) continue;
      const desired = output.at(-1).sequence + 1;
      const owner = this.identityBySequence.get(desired);
      if (owner !== undefined &&
          owner !== segmentIdentityKey(segment)) {
        if (Number.isSafeInteger(segment.sequence) &&
            this.publishedEndSequence !== null &&
            segment.sequence > this.publishedEndSequence) {
          // A published segment is missing from this candidate, so
          // the post-gap segment cannot take the next playlist
          // position without stealing that segment's number. Start
          // a shorter window at the post-gap segment instead.
          output.length = 0;
          let sequence = Math.max(segment.sequence,
            this.publishedEndSequence + 1);
          while (this.identityBySequence.has(sequence)) sequence++;
          append({ ...segment, discontinuity: true }, sequence);
          continue;
        }
        // The candidate regressed into already-numbered territory.
        // Omit this and later unknown tail segments; the session
        // holds the previous playlist instead of publishing old
        // content under a number owned by another segment.
        break;
      }
      append(segment, desired);
    }
    return output;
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
      const key = `${prefix}/g0/${segmentKeyHash(source.uri)}${extension}`;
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
    // caller selected: identity reconciliation fixes every known
    // segment at its reserved/published number, drops candidate
    // segments that would reuse a number, and allows a shorter
    // window after a gap. It never renumbers a published segment to
    // make the window look full.
    selected = this.reconcileSelection(selected);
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
    this.applyShortfallDurations(selected, copiedAll);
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
    this.markPublished(prepared.selected);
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
      all.findIndex(other => segmentIdentityKey(other) ===
        segmentIdentityKey(source)) === i &&
      !this.publishedIdentities.has(segmentIdentityKey(source)) &&
      this.window.segments.every(s =>
        segmentIdentityKey(s) !== segmentIdentityKey(source)));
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
      const before = next.segments.length;
      removed.push(...next.append({ ...source, sequence: undefined, uri, map, objectKey: key, sourceUri: source.uri,
        discontinuity: source.discontinuity || discontinuity }));
      const appended = next.segments[before] ?? next.segments.at(-1);
      if (appended) this.reserveIdentity(source, appended.sequence);
      discontinuity = false;
    }
    const body = renderMedia(next, { targetDuration: media.targetDuration, start: media.start });
    await this.storage.publish(this.playlistKey, body);
    this.markPublished(next.segments);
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

// Drop repeated segment identities and mark source gaps in one
// selected window. Proposal sequence numbers are preserved here:
// renumbering a gapped selection contiguously from its first segment
// was the media-sequence-mismatch mechanism, because overlapping
// segments changed numbers between playlists. TrackPublisher's
// identity reconciliation assigns final numbers without moving any
// segment that was already reserved or published.
export function sanitizeSelection(selected) {
  const seen = new Set();
  const kept = [];
  let discontinuityNext = false;
  for (const segment of selected) {
    const identity = segmentIdentityKey(segment);
    if (seen.has(identity)) { discontinuityNext = true; continue; }
    seen.add(identity);
    const previous = kept.at(-1);
    if (previous && Number.isSafeInteger(segment.sequence) &&
        Number.isSafeInteger(previous.sequence) &&
        segment.sequence !== previous.sequence + 1) {
      discontinuityNext = true;
    }
    kept.push(discontinuityNext && kept.length
      ? { ...segment, discontinuity: true } : segment);
    discontinuityNext = false;
  }
  return kept;
}
