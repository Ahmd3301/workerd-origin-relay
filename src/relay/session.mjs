import { parseMaster, parseMedia } from '../hls/playlist.mjs';
import { renderMaster } from '../hls/window.mjs';
import { TrackPublisher, createLimiter } from './track.mjs';


// EXT-X-START is copied from the origin, whose window is longer than
// the published one; an offset pointing before the published window
// start (origin -25s against a 7x3.84s window) leaves renditions that
// cannot cover the start point. Clamp it inside the published window.
function clampStart(start, capacity, refDuration) {
  if (!start) return start;
  const match = start.match(/TIME-OFFSET=(-?[0-9.]+)/);
  if (!match) return start;
  const limit = -(capacity * refDuration - refDuration);
  const offset = Number(match[1]);
  if (!Number.isFinite(offset) || offset >= limit) return start;
  return start.replace(/TIME-OFFSET=-?[0-9.]+/, `TIME-OFFSET=${limit.toFixed(3)}`);
}

// Segment-name timestamps cannot be scaled by digit count alone: this
// origin's names carry 18 digits like a FILETIME, but consecutive names
// increase by 384,000,000 per 3.84s segment (10ns units), not the
// 38,400,000 a 100ns FILETIME would. Trusting the digit-count scale
// made parsed segment spacing 10x the segment duration, so the common
// time window held a single segment, sequence numbers jumped by 10,
// and generated PROGRAM-DATE-TIME advanced 10x faster than real time.
// Calibrate each track against itself: the median spacing between
// consecutive segment start times must equal the median segment
// duration; if it is off by a power of ten, rescale the whole track
// (dividing preserves the sub-segment audio/video phase).
function calibrateTimes(media, times) {
  if (!times) return times;
  const spacings = [];
  const durations = [];
  for (let i = 1; i < media.segments.length; i++) {
    const a = media.segments[i - 1];
    const b = media.segments[i];
    if (times[i - 1] === null || times[i] === null) continue;
    if (b.sequence !== a.sequence + 1 || b.discontinuity) continue;
    const spacing = times[i] - times[i - 1];
    if (spacing > 0) { spacings.push(spacing); durations.push(a.duration); }
  }
  if (!spacings.length) return times;
  const median = values => [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)];
  const ratio = median(spacings) / median(durations);
  const exponent = Math.round(Math.log10(ratio));
  if (exponent === 0 || Math.abs(ratio / 10 ** exponent - 1) > 0.02) return times;
  const factor = 10 ** exponent;
  return times.map(time => time === null ? null : time / factor);
}

// A session operates on playlist text and an injected storage adapter.
// Network transport and scheduling are deliberately supplied by its caller.
export class PlaylistSession {
  constructor({ baseKey, storage, capacity, now = Date.now, masterRepublishMs = 60000 }) {
    if (!Number.isFinite(masterRepublishMs) || masterRepublishMs < 0) {
      throw new Error('Invalid master republish interval');
    }
    this.baseKey = baseKey;
    this.storage = storage;
    this.capacity = capacity;
    this.now = now;
    this.masterRepublishMs = masterRepublishMs;
    this.tracks = new Map();
    this.master = null;
    this.masterPublished = false;
    this.masterPublication = null;
    this.masterPublishedAt = null;
    this.masterAttemptedAt = null;
    this.masterError = null;
    this.buffered = new Map();
    this.timelineOrigin = null;
    this.timelineAnchorMs = null;
    this.timelineDuration = null;
    this.copyLimiter = createLimiter(8);
    this.collecting = null;
    this.closed = false;
    this.cleaning = null;
  }

  discover(text, url) {
    if (this.master) throw new Error('Session already discovered');
    this.master = parseMaster(text, url);
    const urls = [...new Set([
      ...this.master.variants.map(v => v.uri),
      ...this.master.renditions.map(r => r.uri).filter(Boolean),
    ])];
    urls.forEach((source, index) => {
      const key = `${this.baseKey}/track-${index}.m3u8`;
      this.tracks.set(source, { key, publisher: null, source });
    });
    return urls;
  }

  publisherFor(track, media) {
    if (!track.publisher) {
      const capacity = this.capacity ?? Math.max(3, media.segments.length);
      track.publisher = new TrackPublisher({ capacity, playlistKey: track.key, storage: this.storage, now: this.now, limiter: this.copyLimiter });
    }
    return track.publisher;
  }

  // Coordinated, atomic update of every rendition in one cycle.
  //
  // The origin synchronizes audio and video with PTS inside the segments
  // (and, on some origins, a start timestamp embedded in each segment
  // name), but its per-rendition windows are not aligned: the audio
  // window may start and end one segment later than the video window.
  // Publishing each track as soon as its own poll returned, trimmed to
  // its own last segments and renumbered from its own arrival, therefore
  // produced windows offset by up to a whole segment (3.84s), which
  // players without PROGRAM-DATE-TIME render as audible desync.
  //
  // Instead, all renditions are polled in one cycle, their windows are
  // cut to one common time interval, synchronized segments share one
  // sequence number from a common timeline, EXT-X-START and the
  // DISCONTINUITY-SEQUENCE relationship are preserved from the origin,
  // a consistent PROGRAM-DATE-TIME is generated from each segment's
  // true start time when the origin provides none, and only then are
  // all playlists published together.
  async updateAll(entries) {
    if (this.closed) return false;
    const parsed = [];
    for (const [source, text] of entries) {
      const track = this.tracks.get(source);
      if (!track) throw new Error('Unknown track');
      const media = parseMedia(text, source);
      if (!media.segments.length) continue;
      parsed.push({ track, media });
    }
    if (!parsed.length) return false;
    for (const { track, media } of parsed) this.publisherFor(track, media);
    const capacity = Math.min(...parsed.map(({ track }) => track.publisher.window.capacity));
    const durations = parsed.flatMap(({ media }) => media.segments.map(s => s.duration))
      .sort((a, b) => a - b);
    const refDuration = durations[Math.floor(durations.length / 2)] || 1;
    // Per-track segment start times. A rendition whose segment names
    // carry no timestamp (subtitles on this origin) must not drag every
    // track down to sequence-number alignment: origin media sequences
    // are offset between renditions (audio ran 12 numbers from video),
    // so cutting all windows to one sequence range left audio with
    // 1-2 segments against 7 video segments and broke sync despite a
    // shared PROGRAM-DATE-TIME grid. Timed tracks align on their true
    // start times; untimed tracks are anchored at the common live edge.
    const trackTimes = parsed.map(({ media }) => {
      if (media.segments.every(segment => segment.startTime !== null)) {
        return calibrateTimes(media, media.segments.map(segment => segment.startTime));
      }
      const known = media.segments.filter(segment => segment.startTime !== null);
      if (!known.length) return null;
      const calibrated = calibrateTimes(media,
        media.segments.map(segment => segment.startTime));
      media.segments.forEach((segment, i) => { segment.startTime = calibrated[i]; });
      const offsets = known.map(segment => segment.startTime - segment.sequence * refDuration)
        .sort((a, b) => a - b);
      const offset = offsets[Math.floor(offsets.length / 2)];
      return media.segments.map(segment => segment.startTime ??
        offset + segment.sequence * refDuration);
    });
    const referenceIndex = trackTimes.findIndex(times => times !== null);
    let selections;
    if (referenceIndex === -1) {
      // No timestamps anywhere: origin media sequences are the shared
      // timeline. Preserve them instead of renumbering each track from
      // its own arrival, and cut every window to the same range.
      const commonEnd = Math.min(...parsed.map(({ media }) => media.segments.at(-1).sequence));
      const commonStart = commonEnd - capacity + 1;
      selections = parsed.map(({ media }) => media.segments.filter(segment =>
        segment.sequence >= commonStart && segment.sequence <= commonEnd));
      if (selections.some(selected => !selected.length)) return false;
      if (this.timelineOrigin === null) {
        this.timelineOrigin = commonStart;
        this.timelineDuration = refDuration;
        this.timelineAnchorMs = this.now() - capacity * refDuration * 1000;
      }
      selections = selections.map(selected => selected.map(segment => ({
        ...segment,
        programDateTime: segment.programDateTime ??
          new Date(this.timelineAnchorMs +
            (segment.sequence - this.timelineOrigin) * this.timelineDuration * 1000).toISOString(),
      })));
    } else {
      const refTimes = trackTimes[referenceIndex];
      const refMedia = parsed[referenceIndex].media;
      const refEnd = refTimes.at(-1) + refMedia.segments.at(-1).duration;
      // A timed track whose window barely overlaps the reference window
      // is on a different timestamp base (its PTS/name clock is offset
      // from the video clock); trusting it would cut that rendition to
      // the small overlap. Re-anchor such a track at the reference live
      // edge, preserving its internal spacing and sub-segment phase.
      const alignedTimes = trackTimes.map((times, index) => {
        if (times === null || index === referenceIndex) return times;
        const media = parsed[index].media;
        const end = times.at(-1) + media.segments.at(-1).duration;
        const overlap = Math.min(end, refEnd) - Math.max(times[0], refTimes[0]);
        if (overlap >= capacity * refDuration) return times;
        const shift = refEnd - end;
        return times.map(time => time + shift);
      });
      const timedEnds = alignedTimes
        .map((times, index) => times === null ? null
          : times.at(-1) + parsed[index].media.segments.at(-1).duration)
        .filter(end => end !== null);
      const commonEnd = Math.min(...timedEnds);
      const commonStart = commonEnd - capacity * refDuration;
      if (this.timelineOrigin !== null && commonEnd < this.timelineOrigin) {
        this.timelineOrigin = null;
        this.timelineAnchorMs = null;
      }
      // Half a segment of tolerance keeps a rendition whose segments
      // start a few tens of milliseconds after the video (the true PTS
      // skew) at the same segment count, while still excluding a
      // rendition that is a whole segment ahead.
      const tolerance = refDuration / 2;
      selections = parsed.map(({ media }, index) => {
        let times = alignedTimes[index];
        if (times === null) {
          // Anchor untimed segments backwards from the common live edge
          // so this rendition publishes the same count and period.
          times = new Array(media.segments.length);
          let cursor = commonEnd;
          for (let i = media.segments.length - 1; i >= 0; i--) {
            cursor -= media.segments[i].duration;
            times[i] = cursor;
          }
        }
        return media.segments
          .map((segment, i) => ({ ...segment, startTime: times[i] }))
          .filter(segment =>
            segment.startTime >= commonStart - tolerance &&
            segment.startTime + segment.duration <= commonEnd + tolerance);
      });
      if (selections.some(selected => !selected.length)) return false;
      // Every rendition with the reference segment duration publishes
      // the same count over the same period; trim any excess from the
      // start rather than letting one window run longer than another.
      const counts = selections
        .filter(selected => Math.abs(selected[0].duration - refDuration) < refDuration / 2)
        .map(selected => selected.length);
      const commonCount = Math.min(...counts);
      selections = selections.map(selected =>
        Math.abs(selected[0].duration - refDuration) < refDuration / 2
          ? selected.slice(-commonCount) : selected);
      // Safety net: a window cut far below capacity while the origin
      // offers at least capacity segments means the timeline math is
      // wrong for this origin; publishing it would stall players.
      // Fall back to the last segments of every rendition anchored at
      // one common live edge, preserving each track's sub-segment
      // phase relative to the reference track.
      const expected = Math.min(capacity,
        ...parsed.map(({ media }) => media.segments.length));
      if (commonCount < expected) {
        const refPhase = ((alignedTimes[referenceIndex].at(-1) % refDuration) +
          refDuration) % refDuration;
        selections = parsed.map(({ media }, index) => {
          const chosen = media.segments.slice(-expected);
          const times = alignedTimes[index];
          const phase = times
            ? (((times.at(-1) % refDuration) + refDuration) % refDuration) - refPhase
            : 0;
          const wrappedPhase = phase > refDuration / 2 ? phase - refDuration
            : phase < -refDuration / 2 ? phase + refDuration : phase;
          let cursor = commonEnd + wrappedPhase;
          const starts = new Array(chosen.length);
          for (let i = chosen.length - 1; i >= 0; i--) {
            cursor -= chosen[i].duration;
            starts[i] = cursor;
          }
          return chosen.map((segment, i) => ({ ...segment, startTime: starts[i] }));
        });
      }
      if (this.timelineOrigin === null) {
        this.timelineOrigin = Math.min(...selections.map(selected => selected[0].startTime));
        this.timelineDuration = refDuration;
        this.timelineAnchorMs = this.now() - (commonEnd - this.timelineOrigin) * 1000;
        this.timelineLastEnd = commonEnd;
      } else if (commonEnd > (this.timelineLastEnd ?? -Infinity)) {
        // The generated PROGRAM-DATE-TIME must walk with the wall
        // clock. If the origin clock jumps (or a scale error slipped
        // through), re-anchor instead of publishing PDT minutes away
        // from real time.
        const expectedAnchor = this.now() - (commonEnd - this.timelineOrigin) * 1000;
        if (Math.abs(expectedAnchor - this.timelineAnchorMs) >
            Math.max(60000, capacity * refDuration * 1000)) {
          this.timelineAnchorMs = expectedAnchor;
        }
        this.timelineLastEnd = commonEnd;
      }
      selections = selections.map(selected => selected.map(segment => ({
        ...segment,
        sequence: Math.round((segment.startTime - this.timelineOrigin) / this.timelineDuration),
        programDateTime: segment.programDateTime ??
          new Date(this.timelineAnchorMs + (segment.startTime - this.timelineOrigin) * 1000).toISOString(),
      })));
      // Sequence numbers must increase by exactly one per segment and
      // agree across renditions; anything else breaks players even
      // when the segments themselves are synchronized.
      const sequenceBroken = selections.some(selected =>
        selected.some((segment, i) => i > 0 &&
          segment.sequence !== selected[i - 1].sequence + 1));
      if (sequenceBroken) {
        const base = selections[referenceIndex][0].sequence;
        selections = selections.map(selected => selected.map((segment, i) => ({
          ...segment, sequence: base + i,
        })));
      }
    }

    const prepared = await Promise.all(parsed.map(({ track, media }, index) => {
      const selected = selections[index];
      const firstIndex = media.segments.findIndex(s => s.uri === selected[0].uri);
      const discontinuitySequence = media.discontinuitySequence +
        media.segments.slice(0, Math.max(0, firstIndex)).filter(s => s.discontinuity).length;
      return track.publisher.prepare(media, selected,
        { discontinuitySequence, start: clampStart(media.start, capacity, refDuration) });
    }));
    const changed = prepared.some(item => item.changed);
    if (changed) {
      await Promise.all(prepared.map((item, index) =>
        parsed[index].track.publisher.storage.publish(parsed[index].track.key, item.body)));
      prepared.forEach((item, index) => parsed[index].track.publisher.commit(item));
      for (const { track } of parsed) track.ready = true;
    }
    // Cleanup and master republication run in the background: neither
    // affects the playlists just published, and awaiting them added
    // their latency to every publish period. Deletion still happens
    // every cycle (collect() below chains onto the same promise, and
    // the poll loop awaits it once at shutdown).
    this.collectInBackground();
    if (this.masterPublished) this.publishMasterIfDue().catch(() => {});
    else await this.publishMasterIfDue();
    return changed;
  }

  async updateTrack(source, text) {
    const track = this.tracks.get(source);
    if (!track) throw new Error('Unknown track');
    if (this.tracks.size === 1) return this.updateAll([[source, text]]);
    // Buffer until every rendition has reported, then publish one
    // aligned cycle; a single track never advances on its own.
    this.buffered.set(source, text);
    if (this.buffered.size < this.tracks.size) return false;
    const entries = [...this.buffered.entries()];
    this.buffered.clear();
    return this.updateAll(entries);
  }

  // The master content never changes during a session, but the stored
  // object can still disappear from outside the engine (for example a
  // retention cleanup sweeping the session prefix). Track playlists heal
  // themselves because they are rewritten whenever the window advances;
  // the master was written exactly once, so an external deletion left it
  // at 404 for the rest of the session while the tracks kept advancing.
  // Republishing it periodically from the poll path makes the session
  // self-healing: a deleted master reappears within one interval.
  async publishMasterIfDue() {
    if (this.closed) return;
    if (![...this.tracks.values()].every(t => t.ready)) return;
    const now = this.now();
    const lastAttempt = Math.max(this.masterPublishedAt ?? -Infinity,
      this.masterAttemptedAt ?? -Infinity);
    if (this.masterPublished && now - lastAttempt < this.masterRepublishMs) return;
    if (!this.masterPublication) {
      this.masterAttemptedAt = now;
      const resolve = sourceUrl => this.storage.publicUrl(this.tracks.get(sourceUrl).key);
      const master = renderMaster(this.master, resolve, resolve);
      this.masterPublication = this.storage.publish(`${this.baseKey}/master.m3u8`, master)
        .then(() => {
          this.masterPublished = true;
          this.masterPublishedAt = this.now();
          this.masterError = null;
        })
        .catch(error => {
          this.masterError = error;
          // The first publication must succeed before the session may
          // report ready, so its failure propagates to the poll loop,
          // which backs off and retries. A failed republication must not
          // stall track polling; it is retried after the interval.
          if (!this.masterPublished) throw error;
        })
        .finally(() => { this.masterPublication = null; });
    }
    await this.masterPublication;
  }

  collectInBackground() {
    if (!this.collecting) {
      this.collecting = Promise.all([...this.tracks.values()]
        .map(track => track.publisher?.collect()))
        .catch(() => {})
        .finally(() => { this.collecting = null; });
    }
    return this.collecting;
  }

  async collect() {
    await this.collectInBackground();
  }

  // Every object key this session knows it wrote: the master, the track
  // playlists, the segments still in each window, segments already
  // scheduled for retention deletion, and every segment copy it made.
  // Initialization-map objects are known only by public URL, and a copy
  // whose publish then failed may be unknown entirely, so this list is
  // the fallback for storage adapters without a prefix sweep; the R2
  // runtime always sweeps (see cleanup below).
  knownObjectKeys() {
    const keys = new Set([`${this.baseKey}/master.m3u8`]);
    for (const track of this.tracks.values()) {
      keys.add(track.key);
      const publisher = track.publisher;
      if (!publisher) continue;
      for (const segment of publisher.window.segments) {
        if (segment.objectKey) keys.add(segment.objectKey);
      }
      for (const pending of publisher.pendingDeletes) keys.add(pending.key);
      for (const copied of publisher.copied.values()) {
        if (copied.objectKey) keys.add(copied.objectKey);
      }
    }
    return [...keys];
  }

  // Remove everything this session published, for when the channel is
  // stopped or the process shuts down. Retention collect() only deletes
  // segments that left the window after their retention expired, so
  // without this the master, track playlists, initialization maps and
  // not-yet-expired segments stayed in R2 forever.
  //
  // With sweep:true the storage adapter lists and deletes the whole
  // `${baseKey}/` prefix, which also catches objects this session no
  // longer tracks. That is only safe because the R2 runtime gives every
  // session a unique random baseKey (hls-test/<uuid>), so the prefix is
  // owned by this session alone and no other channel shares it; callers
  // with a shared baseKey must leave sweep off and get the known-keys
  // deletion instead. Either way only this session's own objects are
  // touched.
  //
  // Cleanup never throws and never hangs its caller: deletions are
  // retried up to `attempts` times and the whole operation is bounded
  // by timeoutMs, after which it reports timedOut and any deletion
  // still in flight continues in the background. It is idempotent:
  // repeat calls return the same result. The session is closed first,
  // so no later poll cycle or master republication can recreate an
  // object after the sweep. Callers should still stop polling and let
  // the poll loop exit before calling this, so an in-flight segment
  // copy cannot land after the sweep.
  cleanup({ sweep = false, timeoutMs = 8000, attempts = 2, retryDelayMs = 250 } = {}) {
    if (!this.cleaning) {
      this.closed = true;
      const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 8000;
      const tries = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 2;
      const work = this.deletePublishedObjects({ sweep, attempts: tries, retryDelayMs });
      let timer;
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => resolve({ deleted: 0, failed: null, timedOut: true }), bound);
        timer.unref?.();
      });
      this.cleaning = Promise.race([work, deadline])
        .finally(() => clearTimeout(timer));
    }
    return this.cleaning;
  }

  async deletePublishedObjects({ sweep, attempts, retryDelayMs }) {
    // Let background retention deletes and a master republication settle
    // first, so nothing writes or deletes underneath the sweep. Their
    // failures are already handled where they started.
    await Promise.allSettled([this.collecting, this.masterPublication].filter(Boolean));
    let deleted = 0;
    let lastError = null;
    if (sweep && typeof this.storage.removePrefix === 'function') {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          deleted += await this.storage.removePrefix(`${this.baseKey}/`);
          return { deleted, failed: 0, timedOut: false };
        } catch (error) {
          lastError = error;
          if (attempt < attempts) await new Promise(r => setTimeout(r, retryDelayMs));
        }
      }
      // A failed sweep may have deleted some objects before failing;
      // how many remain is unknown without another listing.
      return { deleted, failed: null, timedOut: false, error: lastError?.message };
    }
    let remaining = this.knownObjectKeys();
    for (let attempt = 1; attempt <= attempts && remaining.length; attempt++) {
      const results = await Promise.allSettled(remaining.map(key => this.storage.remove(key)));
      const failed = [];
      results.forEach((result, i) => {
        if (result.status === 'fulfilled') deleted++;
        else { failed.push(remaining[i]); lastError = result.reason; }
      });
      remaining = failed;
      if (remaining.length && attempt < attempts) {
        await new Promise(r => setTimeout(r, retryDelayMs));
      }
    }
    return { deleted, failed: remaining.length, timedOut: false,
      ...(remaining.length ? { error: lastError?.message } : {}) };
  }
}
