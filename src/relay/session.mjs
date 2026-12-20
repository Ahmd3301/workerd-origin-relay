import { parseMaster, parseMedia } from '../hls/playlist.mjs';
import { renderMaster } from '../hls/window.mjs';
import { TrackPublisher, createLimiter } from './track.mjs';


// EXT-X-START is NOT copied from the origin any more. The origin's
// offset describes its own long window (video -12s, subtitles -25s on
// one origin; every rendition <= -23.04s on the Madrid origin, which
// the old clamp turned into -23.040 = six whole segments behind the
// published live edge). Inheriting it made the viewer start that far
// behind, on top of the publish lag.
//
// The published offset is the engine's own, identical on every
// rendition: one segment duration plus a small margin. The segment
// duration is a hard floor for stable playback, not a preference:
// segments arrive whole, one every refDuration, so a viewer closer
// than one segment to the live edge reaches the edge before the next
// segment can exist and stalls once per segment. The margin covers
// the player's playlist reload + segment fetch after the next
// segment is published. At 3.84s segments the offset is
// -(3.84 + 0.64) = -4.480s; total latency behind the source live
// edge is that plus the publish lag (detection + copy + publish),
// which the poll loop now budgets at well under a second.
export function startOffsetSeconds(refDuration, windowDuration) {
  if (!Number.isFinite(refDuration) || refDuration <= 0) return null;
  const margin = Math.max(0.5, refDuration / 6);
  let offset = refDuration + margin;
  if (Number.isFinite(windowDuration) && windowDuration > 0) {
    // Never point before the published window start.
    offset = Math.min(offset, Math.max(refDuration / 2, windowDuration - 0.01));
  }
  return offset;
}

function liveStartValue(refDuration, windowDuration, overrideSeconds) {
  const offset = Number.isFinite(overrideSeconds) && overrideSeconds > 0
    ? overrideSeconds : startOffsetSeconds(refDuration, windowDuration);
  if (!offset) return null;
  return `TIME-OFFSET=${(-offset).toFixed(3)},PRECISE=YES`;
}

// Ended (VOD) playlists keep the origin's start, clamped inside the
// published window: a live-edge offset would skip most of the asset.
function clampStart(start, capacity, refDuration) {
  if (!start) return start;
  const match = start.match(/TIME-OFFSET=(-?[0-9.]+)/);
  if (!match) return start;
  const limit = -(capacity * refDuration - refDuration);
  const offset = Number(match[1]);
  if (!Number.isFinite(offset) || offset >= limit) return start;
  return start.replace(/TIME-OFFSET=-?[0-9.]+/, `TIME-OFFSET=${limit.toFixed(3)}`);
}

function originStartValue(parsed, capacity, refDuration) {
  let best = null;
  for (const { media } of parsed) {
    const clamped = clampStart(media.start, capacity, refDuration);
    if (!clamped) continue;
    const match = clamped.match(/TIME-OFFSET=(-?[0-9.]+)/);
    if (!match) continue;
    const offset = Number(match[1]);
    if (Number.isFinite(offset) && (!best || offset > best.offset)) {
      best = { offset, value: clamped };
    }
  }
  return best?.value ?? null;
}

// BANDWIDTH correction. Root cause of the Madrid overstatement
// (announced 1.69/5.97/7.94 Mbps against measured peak samples of
// 0.779/2.832/3.650 Mbps): the old code only ever raised BANDWIDTH
// above the origin's declaration (`if (measured > declared)`) and
// never lowered it, so an origin that declares its encoder maximum
// rather than its real peak kept that inflated value forever. A
// monotonic session-lifetime peak (see track.mjs) and adding a
// separately-monotonic audio peak made the measured side sticky-high
// as well.
//
// Now, once enough distinct segments have been measured, the
// published value is the measured peak (video + its audio group)
// plus headroom, whether that is above or below the declaration,
// with a per-resolution floor so a quiet stretch of play cannot
// publish a value a full-match peak would break. The floor never
// exceeds the origin's own declaration when one exists: an origin
// declaring less than the floor is a genuinely lower-bitrate ladder,
// not a quiet match. Before enough samples exist the declaration is
// kept, except that a clearly higher measurement still raises it
// (the previous origin declared 4.596 Mbps for a 720p rendition
// measured peaking at 5.125 Mbps before audio).
export const BANDWIDTH_HEADROOM = 1.15;
export const BANDWIDTH_MIN_SAMPLES = 12;
export const BANDWIDTH_RAISE_MIN_SAMPLES = 4;
const RESOLUTION_BANDWIDTH_FLOORS = [
  [360, 1_100_000], [540, 2_200_000], [720, 3_500_000],
  [1080, 4_500_000], [1440, 7_000_000], [Infinity, 10_000_000],
];

export function bandwidthFloor(attrs) {
  const match = /^\d+x(\d+)$/.exec(attrs.RESOLUTION ?? '');
  if (!match) return 0;
  const height = Number(match[1]);
  const floor = RESOLUTION_BANDWIDTH_FLOORS.find(([max]) => height <= max)[1];
  const declared = Number(attrs.BANDWIDTH) || 0;
  return declared > 0 ? Math.min(floor, declared) : floor;
}

export function correctedBandwidth(attrs, publisher, audioPeak) {
  const declared = Number(attrs.BANDWIDTH) || 0;
  if (!publisher || !(publisher.peakBitrate > 0)) return declared;
  const measured = Math.ceil(
    (publisher.peakBitrate + (audioPeak || 0)) * BANDWIDTH_HEADROOM / 10000) * 10000;
  if (publisher.sampleCount >= BANDWIDTH_MIN_SAMPLES) {
    return Math.max(measured, bandwidthFloor(attrs));
  }
  if (publisher.sampleCount >= BANDWIDTH_RAISE_MIN_SAMPLES && measured > declared) {
    return measured;
  }
  return declared;
}

// Drop repeated segment URIs from one origin playlist before any
// alignment math. This origin occasionally repeats the previous
// segment URI under the next sequence number when a segment is
// missing (720p/1080p DUP+SKIP in the field report); publishing that
// repeat made hls.js raise levelParsingError and replayed the same
// seconds. The segment after a repeat or a sequence/time gap is
// marked as a discontinuity so players resync instead of glitching.
function sanitizeMedia(media) {
  const seen = new Set();
  const segments = [];
  let discontinuityNext = false;
  for (const segment of media.segments) {
    if (seen.has(segment.uri)) { discontinuityNext = true; continue; }
    seen.add(segment.uri);
    const previous = segments.at(-1);
    // Sequence gaps only: segment-name timestamps are not yet
    // calibrated here (this origin's are 10x off by digit count), so
    // a raw time-gap test would mark every segment a discontinuity
    // and calibrateTimes would then skip every pair. Time gaps are
    // caught later, after calibration, by the sequence-jump repair.
    if (previous && segment.sequence !== previous.sequence + 1) {
      discontinuityNext = true;
    }
    segments.push(discontinuityNext && segments.length
      ? { ...segment, discontinuity: true } : segment);
    discontinuityNext = false;
  }
  return { ...media, segments };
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
  constructor({ baseKey, storage, capacity, now = Date.now, masterRepublishMs = 60000,
    retentionSeconds, collectIntervalMs = 30000, startOffsetSeconds = null }) {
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
    this.retentionSeconds = retentionSeconds;
    // Retention deletes are batched and throttled: with a 240s
    // retention, checking every poll cycle (~2s) only multiplies R2
    // Class A operations. One batched DeleteObjects per interval
    // covers every track; collect() forces a flush at shutdown.
    this.collectIntervalMs = collectIntervalMs;
    this.lastCollectAt = null;
    this.masterSignature = null;
    // Optional EXT-X-START magnitude override (seconds behind the
    // published live edge); null derives it from the segment duration.
    this.startOffsetSeconds = startOffsetSeconds;
    // Median segment duration of the last cycle, for the poll loop's
    // boundary-aligned scheduling.
    this.refDuration = null;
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
    const renditionByUri = new Map(this.master.renditions
      .filter(r => r.uri).map(r => [r.uri, r]));
    const variantUris = new Set(this.master.variants.map(v => v.uri));
    urls.forEach((source, index) => {
      const key = `${this.baseKey}/track-${index}.m3u8`;
      const rendition = renditionByUri.get(source);
      // A URI that is also a variant is a muxed rendition, not a
      // droppable side track. Subtitle renditions are the only ones
      // that may be withheld from the master (see buildMaster).
      const kind = variantUris.has(source) ? 'variant'
        : (rendition?.attrs.TYPE ?? 'variant').toLowerCase();
      this.tracks.set(source, { key, publisher: null, source, kind,
        groupId: rendition?.attrs['GROUP-ID'] ?? null,
        // Subtitles start unproven: they enter the master only after
        // a cycle publishes a window of distinct, copied segments.
        valid: kind !== 'subtitles', ready: false });
    });
    return urls;
  }

  publisherFor(track, media) {
    if (!track.publisher) {
      const capacity = this.capacity ?? Math.max(3, media.segments.length);
      track.publisher = new TrackPublisher({ capacity, playlistKey: track.key, storage: this.storage, now: this.now, limiter: this.copyLimiter, retentionSeconds: this.retentionSeconds });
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
      const media = sanitizeMedia(parseMedia(text, source));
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
    let referenceIndex = trackTimes.findIndex((times, i) =>
      times !== null && parsed[i].track.kind !== 'subtitles');
    if (referenceIndex === -1) {
      referenceIndex = trackTimes.findIndex(times => times !== null);
    }
    let selections;
    if (referenceIndex === -1) {
      // No timestamps anywhere: origin media sequences are the shared
      // timeline. Preserve them instead of renumbering each track from
      // its own arrival, and cut every window to the same range.
      const core = parsed.filter(({ track }) => track.kind !== 'subtitles');
      const commonEnd = Math.min(...(core.length ? core : parsed)
        .map(({ media }) => media.segments.at(-1).sequence));
      const commonStart = commonEnd - capacity + 1;
      selections = parsed.map(({ media }) => media.segments.filter(segment =>
        segment.sequence >= commonStart && segment.sequence <= commonEnd));
      if (selections.some((selected, i) =>
        !selected.length && parsed[i].track.kind !== 'subtitles')) return false;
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
      // Subtitles never hold the live edge back: a subtitle track
      // running a segment behind the video used to delay every
      // rendition by that segment. It is cut to the common window
      // below and simply publishes fewer segments until it catches up.
      const timedEnds = alignedTimes
        .map((times, index) => times === null ||
            parsed[index].track.kind === 'subtitles' ? null
          : times.at(-1) + parsed[index].media.segments.at(-1).duration)
        .filter(end => end !== null);
      if (!timedEnds.length) {
        timedEnds.push(...alignedTimes
          .map((times, index) => times === null ? null
            : times.at(-1) + parsed[index].media.segments.at(-1).duration)
          .filter(end => end !== null));
      }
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
      if (selections.some((selected, i) =>
        !selected.length && parsed[i].track.kind !== 'subtitles')) return false;
      // Every rendition with the reference segment duration publishes
      // the same count over the same period; trim any excess from the
      // start rather than letting one window run longer than another.
      // Subtitles never set the common count: a broken subtitle
      // track collapsed to one distinct segment must not trim every
      // video/audio window down to one segment with it.
      const counts = selections
        .filter((selected, i) => selected.length &&
          parsed[i].track.kind !== 'subtitles' &&
          Math.abs(selected[0].duration - refDuration) < refDuration / 2)
        .map(selected => selected.length);
      const commonCount = Math.min(...counts);
      selections = selections.map((selected, i) =>
        parsed[i].track.kind !== 'subtitles' && selected.length &&
        Math.abs(selected[0].duration - refDuration) < refDuration / 2
          ? selected.slice(-commonCount) : selected);
      // Safety net: a window cut far below capacity while the origin
      // offers at least capacity segments means the timeline math is
      // wrong for this origin; publishing it would stall players.
      // Fall back to the last segments of every rendition anchored at
      // one common live edge, preserving each track's sub-segment
      // phase relative to the reference track.
      const expected = Math.min(capacity,
        ...parsed.filter(({ track }) => track.kind !== 'subtitles')
          .map(({ media }) => media.segments.length));
      if (commonCount < expected) {
        const refPhase = ((alignedTimes[referenceIndex].at(-1) % refDuration) +
          refDuration) % refDuration;
        selections = parsed.map(({ media }, index) => {
          const chosen = media.segments.slice(-expected);
          if (!chosen.length) return chosen;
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
      // Sequence numbers must increase by exactly one per segment;
      // anything else breaks players even when the segments
      // themselves are synchronized. A track with a missing source
      // segment is renumbered contiguously from its own first
      // sequence and the segment after the gap becomes a
      // discontinuity; healthy tracks keep their shared numbers and
      // PROGRAM-DATE-TIME keeps the repaired track in sync. (The old
      // code renumbered every track from one base, which preserved
      // the duplicate URI that caused the jump.)
      selections = selections.map(selected => {
        const brokenAt = selected.findIndex((segment, i) => i > 0 &&
          segment.sequence !== selected[i - 1].sequence + 1);
        if (brokenAt === -1) return selected;
        const base = selected[0].sequence;
        return selected.map((segment, i) => ({
          ...segment,
          sequence: base + i,
          discontinuity: segment.discontinuity ||
            (i > 0 && segment.sequence !== selected[i - 1].sequence + 1),
        }));
      });
    }

    // One TARGETDURATION and one EXT-X-START for every rendition:
    // the origin declared target 6 on video/audio and 4 on subtitles
    // (segments are 3.84s), and START -12s vs -25s. The published
    // target is the ceiling of the longest segment anywhere, which
    // satisfies the HLS rule for every track at once. The window
    // stays at capacity (7) segments: with EXT-X-START near the live
    // edge the window length is rewind/stall-recovery buffer, not
    // latency, and shrinking it would only hurt ABR switches and
    // players that ignore EXT-X-START.
    const commonTarget = Math.ceil(Math.max(refDuration,
      ...parsed.flatMap(({ media }) => media.segments.map(s => s.duration))));
    this.refDuration = refDuration;
    const windowDuration = Math.min(...selections
      .filter((selected, i) => selected.length &&
        parsed[i].track.kind !== 'subtitles')
      .map(selected => selected.reduce((sum, s) => sum + s.duration, 0)));
    const start = parsed.some(({ media }) => media.ended)
      ? originStartValue(parsed, capacity, refDuration)
      : liveStartValue(refDuration, windowDuration, this.startOffsetSeconds);
    const settled = await Promise.allSettled(parsed.map(({ track, media }, index) => {
      const selected = selections[index];
      if (!selected.length) throw new Error('Empty rendition window');
      const firstIndex = media.segments.findIndex(s => s.uri === selected[0].uri);
      const discontinuitySequence = media.discontinuitySequence +
        media.segments.slice(0, Math.max(0, firstIndex)).filter(s => s.discontinuity).length;
      return track.publisher.prepare(media, selected,
        { discontinuitySequence, start, targetDuration: commonTarget });
    }));
    const prepared = [];
    settled.forEach((result, index) => {
      const { track } = parsed[index];
      if (result.status === 'fulfilled') {
        prepared.push({ item: result.value, index });
        // A subtitle rendition is valid only when its published
        // window holds distinct segments. The field failure was a
        // subtitle track whose every entry pointed at one missing
        // file while the master announced it DEFAULT=YES, which
        // hls.js selected automatically and died on. Invalid or
        // unproven subtitles are withheld from the master entirely.
        if (track.kind === 'subtitles') {
          const uris = selections[index].map(s => s.uri);
          track.valid = uris.length >= 2 && new Set(uris).size === uris.length;
        }
      } else if (track.kind === 'subtitles') {
        // A broken subtitle track must never block video/audio:
        // withhold it from the master and publish the rest.
        track.valid = false;
      } else {
        throw result.reason;
      }
    });
    if (!prepared.length) return false;
    const changed = prepared.some(({ item }) => item.changed);
    if (changed) {
      await Promise.all(prepared.map(({ item, index }) =>
        parsed[index].track.publisher.storage.publish(parsed[index].track.key, item.body)));
      prepared.forEach(({ item, index }) => parsed[index].track.publisher.commit(item));
      for (const { index } of prepared) parsed[index].track.ready = true;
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
  // The published master is derived, not copied verbatim:
  // - subtitle renditions appear only once proven valid (distinct,
  //   copied segments) and always DEFAULT=NO, so a player never
  //   auto-selects a subtitle track whose failure could kill
  //   playback; variants lose SUBTITLES="..." when no valid
  //   rendition remains in that group;
  // - BANDWIDTH is the measured peak segment bitrate of the variant
  //   plus its audio group, plus 15% headroom, rounded up, with a
  //   per-resolution floor; it replaces the origin declaration in
  //   both directions once enough segments are measured (see
  //   correctedBandwidth above for the Madrid root cause);
  // - CODECS mp4a.40.5 (HE-AAC) is corrected to mp4a.40.2 (AAC-LC)
  //   when the measured audio bitrate is far above HE-AAC territory
  //   (>80 kbps average; this origin's audio measures ~96 kbps AAC
  //   in ~140 kbps of TS). Without measurements the origin values
  //   are kept. EXT-X-MEDIA has no BANDWIDTH attribute in HLS, so
  //   none is invented for audio renditions.
  buildMaster() {
    const trackFor = uri => this.tracks.get(uri);
    const audioPeakByGroup = new Map();
    const audioAverageByGroup = new Map();
    for (const rendition of this.master.renditions) {
      if (rendition.attrs.TYPE !== 'AUDIO' || !rendition.uri) continue;
      const publisher = trackFor(rendition.uri)?.publisher;
      if (!publisher) continue;
      const group = rendition.attrs['GROUP-ID'];
      audioPeakByGroup.set(group, Math.max(audioPeakByGroup.get(group) ?? 0,
        publisher.peakBitrate));
      audioAverageByGroup.set(group, Math.max(audioAverageByGroup.get(group) ?? 0,
        publisher.averageBitrate));
    }
    const renditions = [];
    const liveSubtitleGroups = new Set();
    for (const rendition of this.master.renditions) {
      const attrs = { ...rendition.attrs };
      if (attrs.TYPE === 'SUBTITLES') {
        const track = rendition.uri ? trackFor(rendition.uri) : null;
        if (!track?.ready || !track.valid) continue;
        attrs.DEFAULT = 'NO';
        attrs.AUTOSELECT = attrs.AUTOSELECT ?? 'YES';
        liveSubtitleGroups.add(attrs['GROUP-ID']);
      }
      renditions.push({ attrs, uri: rendition.uri });
    }
    const variants = this.master.variants.map(variant => {
      const attrs = { ...variant.attrs };
      if (attrs.SUBTITLES && !liveSubtitleGroups.has(attrs.SUBTITLES)) {
        delete attrs.SUBTITLES;
      }
      const publisher = trackFor(variant.uri)?.publisher;
      const audioPeak = attrs.AUDIO ? (audioPeakByGroup.get(attrs.AUDIO) ?? 0) : 0;
      const corrected = correctedBandwidth(attrs, publisher, audioPeak);
      if (corrected > 0) attrs.BANDWIDTH = String(corrected);
      const audioAverage = attrs.AUDIO ? (audioAverageByGroup.get(attrs.AUDIO) ?? 0) : 0;
      if (attrs.CODECS && audioAverage > 80000) {
        attrs.CODECS = attrs.CODECS.replace(/mp4a\.40\.5(?![0-9])/g, 'mp4a.40.2');
      }
      return { attrs, uri: variant.uri };
    });
    return { variants, renditions };
  }

  async publishMasterIfDue() {
    if (this.closed) return;
    // Video/audio must be ready; subtitles are optional and must
    // never hold the master (and therefore the whole channel)
    // hostage while their playlist or segments are broken.
    if (![...this.tracks.values()]
      .filter(t => t.kind !== 'subtitles').every(t => t.ready)) return;
    const now = this.now();
    const resolve = sourceUrl => this.storage.publicUrl(this.tracks.get(sourceUrl).key);
    const master = renderMaster(this.buildMaster(), resolve, resolve);
    const changed = master !== this.masterSignature;
    const lastAttempt = Math.max(this.masterPublishedAt ?? -Infinity,
      this.masterAttemptedAt ?? -Infinity);
    if (this.masterPublished && now - lastAttempt < 5000) return;
    if (this.masterPublished && !changed &&
        now - lastAttempt < this.masterRepublishMs) return;
    if (!this.masterPublication) {
      this.masterAttemptedAt = now;
      this.masterPublication = this.storage.publish(`${this.baseKey}/master.m3u8`, master)
        .then(() => {
          this.masterPublished = true;
          this.masterPublishedAt = this.now();
          this.masterSignature = master;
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

  collectInBackground(force = false) {
    if (!this.collecting) {
      const now = this.now();
      if (!force && this.lastCollectAt !== null &&
          now - this.lastCollectAt < this.collectIntervalMs) {
        return Promise.resolve();
      }
      this.lastCollectAt = now;
      this.collecting = this.collectDue()
        .catch(() => {})
        .finally(() => { this.collecting = null; });
    }
    return this.collecting;
  }

  // One batched delete for every track's due segments when the
  // storage adapter supports it (R2 DeleteObjects: one Class A
  // operation for up to 1000 keys, instead of one per segment),
  // falling back to per-key deletes for other adapters.
  async collectDue() {
    const batches = [...this.tracks.values()]
      .map(track => track.publisher)
      .filter(Boolean)
      .map(publisher => ({ publisher, due: publisher.dueDeleteKeys() }))
      .filter(batch => batch.due.length);
    if (!batches.length) return;
    const keys = batches.flatMap(batch => batch.due.map(item => item.key));
    let deleted;
    let failedKeys;
    if (typeof this.storage.removeMany === 'function') {
      try {
        await this.storage.removeMany(keys);
        deleted = keys;
        failedKeys = new Set();
      } catch {
        deleted = [];
        failedKeys = new Set(keys);
      }
    } else {
      const results = await Promise.allSettled(keys.map(key => this.storage.remove(key)));
      deleted = keys.filter((_, i) => results[i].status === 'fulfilled');
      failedKeys = new Set(keys.filter((_, i) => results[i].status === 'rejected'));
    }
    const deletedSet = new Set(deleted);
    for (const { publisher, due } of batches) {
      publisher.finishDeletes(
        due.filter(item => deletedSet.has(item.key)).map(item => item.key),
        due.filter(item => failedKeys.has(item.key)));
    }
  }

  async collect() {
    await this.collectInBackground(true);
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
