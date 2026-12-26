import { parseMaster, parseMedia } from '../hls/playlist.mjs';
import { renderMaster } from '../hls/window.mjs';
import { TrackPublisher, createLimiter } from './track.mjs';
import { sameAudio } from '../hls/audio-signature.mjs';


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
  // Two segments of lead instead of one. One segment left the player a
  // single segment of buffer against the origin's own jitter (measured
  // 2026-12-23: five buffer errors in 30 minutes, three of them stalls,
  // each one the player catching the live edge and starving on the next
  // publish). The latency target therefore moves from ~5s to ~8s behind
  // the source edge on purpose; that trade is the whole point of this
  // change, and the source itself starts 12s back on the same segments.
  let offset = refDuration * 2;
  if (Number.isFinite(windowDuration) && windowDuration > 0) {
    // Never point before the published window start.
    offset = Math.min(offset, Math.max(refDuration / 2, windowDuration - 0.01));
  }
  return offset;
}

// Smart publish smoothing. The origin delivers segments in batches
// (measured 2026-12-22: per-track update gaps 1.9-5.7s at 3.84s
// segments, +2/+3 jumps, published gaps to 10s before the 2s
// playlist cache). Publishing a batch whole makes players jump;
// holding every segment a fixed period would pay that latency
// forever. Instead: segments are always copied immediately, only
// the playlist release is paced, and only when a batch actually
// arrived (candidate edge more than one segment past published).
// One segment releases now; the rest release at an interval of
// 0.9 segment periods divided by the backlog, so the last held
// segment waits at most 0.9 periods (under the one-segment cap
// Ahmed settled) and a large backlog catches up gradually instead
// of in one jump. A regular single-segment advance is never held,
// and after a batch drains the pace state clears, so no permanent
// delay remains. All numbers derive from the source segment
// duration; nothing is assumed about track counts.
export function pacedRelease({ publishedEnd, candidateEnd, nowMs,
  refDuration, state }) {
  const clear = { releaseEnd: candidateEnd, heldEnd: null,
    nextReleaseAt: null, releaseInMs: null, paced: false,
    intervalMs: null };
  if (publishedEnd === null || !Number.isFinite(candidateEnd) ||
      candidateEnd <= publishedEnd ||
      !Number.isFinite(refDuration) || refDuration <= 0) return clear;
  const advance = candidateEnd - publishedEnd;
  const heldEnd = state?.heldEnd ?? null;
  const nextReleaseAt = state?.nextReleaseAt ?? null;
  // Regular advance with no held backlog: release immediately.
  if (advance === 1 && (heldEnd === null || candidateEnd > heldEnd)) {
    return clear;
  }
  // The held segment itself, before its release time: hold.
  if (nextReleaseAt !== null && nowMs < nextReleaseAt) {
    return { releaseEnd: publishedEnd, heldEnd: candidateEnd,
      nextReleaseAt, releaseInMs: nextReleaseAt - nowMs, paced: true,
      intervalMs: state?.intervalMs ?? null };
  }
  if (advance === 1) return clear; // held segment, release time reached
  const backlog = advance - 1;
  // The interval is fixed when the batch arrives and kept for the
  // whole batch: recomputing it as the backlog shrinks would stretch
  // the last segment's wait past the one-period cap (+3 would wait
  // 0.45 + 0.9 periods). A new segment arriving mid-batch extends
  // heldEnd but keeps the cadence, so catch-up stays gradual.
  const intervalMs = state?.intervalMs ?? refDuration * 900 / backlog;
  return { releaseEnd: publishedEnd + 1, heldEnd: candidateEnd,
    nextReleaseAt: nowMs + intervalMs, releaseInMs: intervalMs,
    paced: true, intervalMs };
}

function liveStartValue(refDuration, windowDuration, overrideSeconds, extraSeconds = 0) {
  let offset = Number.isFinite(overrideSeconds) && overrideSeconds > 0
    ? overrideSeconds : startOffsetSeconds(refDuration, windowDuration);
  // Jitter-adaptive buffer: when recent publishes arrived irregularly
  // (a frozen edge, then a jump), new joiners start further back so
  // the same irregularity cannot drain their buffer; when publishes
  // are regular again the extra decays to zero and the offset returns
  // to one segment + margin (~5s total latency). A fixed -4.480 was
  // fragile exactly when the origin was irregular, and a fixed
  // -8..-12 would pay that latency forever for a transient fault.
  if (offset && extraSeconds > 0 && !Number.isFinite(overrideSeconds)) {
    offset += extraSeconds;
    if (Number.isFinite(windowDuration) && windowDuration > refDuration) {
      offset = Math.min(offset, windowDuration - refDuration);
    }
  }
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
// The first published window already carries 7 measured segments, so
// correction applies from the first master a viewer can fetch. At 12
// samples the first ~46s of masters (plus the master's CDN cache
// lifetime) still carried the origin's inflated declaration, and
// every viewer who joined then kept it for the whole session because
// players fetch the master once.
export const BANDWIDTH_MIN_SAMPLES = 7;
export const BANDWIDTH_RAISE_MIN_SAMPLES = 4;
// How far above the measured peak a declaration may sit and still be
// published verbatim. VBR peaks run above nominal; a declaration that
// overshoots the measurement by more than this is not describing the
// stream it labels.
export const BANDWIDTH_DECLARED_BAND = 1.35;
// Floors are a guard against a quiet stretch understating a
// full-match peak, not a second declaration: the previous floors
// (720p 3.50M, 1080p 4.50M) sat well above measured peak + audio +
// 15% on this origin and re-inflated the published value by
// themselves. These sit just under the measured peaks of the field
// reports; the rolling p98 (240 segments) does the real work and
// raises the value within a few segments of a sustained peak.
const RESOLUTION_BANDWIDTH_FLOORS = [
  [360, 900_000], [540, 1_800_000], [720, 2_800_000],
  [1080, 4_200_000], [1440, 6_500_000], [Infinity, 9_000_000],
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
  const measuredTotal = publisher.peakBitrate + (audioPeak || 0);
  const measured = Math.ceil(measuredTotal * BANDWIDTH_HEADROOM / 10000) * 10000;
  if (publisher.sampleCount >= BANDWIDTH_MIN_SAMPLES) {
    // The origin's declaration is the rate its ladder was built for, which
    // is the number a player's ABR is meant to weigh, so it is published
    // verbatim whenever the measurement corroborates it. This code used to
    // add 15% headroom to the measurement and then a further 20% over the
    // declaration: on the 2026-12-23 origin it published 7,120,000 and
    // 5,300,000 for renditions declared at 6,096,000 and 4,596,000 (+17%
    // and +15%), which biased ABR toward lower renditions for no gain.
    // A declaration far above the measurement is the inflated kind
    // (Madrid: 7.94M declared, 3.79M measured) and is still ignored in
    // favour of the measurement, so one origin's lie cannot set the value.
    if (declared > 0 && declared <= measuredTotal * BANDWIDTH_DECLARED_BAND) {
      return declared;
    }
    return Math.max(measured, bandwidthFloor(attrs));
  }
  if (publisher.sampleCount >= BANDWIDTH_RAISE_MIN_SAMPLES && measured > declared) {
    return measured;
  }
  return declared;
}

// AVERAGE-BANDWIDTH from the same actual samples (mean segment
// bitrate + audio mean), so ABR has a measured average beside the
// measured peak instead of only the origin's declaration.
export function averageBandwidth(attrs, publisher, audioAverage) {
  if (!publisher || publisher.sampleCount < BANDWIDTH_MIN_SAMPLES ||
      !(publisher.averageBitrate > 0)) return 0;
  const measuredTotal = publisher.averageBitrate + (audioAverage || 0);
  // Same first-window quiet-stretch guard as BANDWIDTH: field report
  // average published 3.33M against a later measured 4.56M, while
  // the origin declaration (4.596M) sat between them. A declaration
  // within 1.5x of the measured average floors it at 90% of nominal.
  const declared = Number(attrs?.BANDWIDTH) || 0;
  const declaredGuard = declared > measuredTotal &&
      declared <= measuredTotal * 1.5 ? declared * 0.9 : 0;
  return Math.ceil(Math.max(measuredTotal, declaredGuard) / 10000) * 10000;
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

// Segment-name timestamps cannot be scaled by digit count alone: one
// origin's names carry 18 digits like a FILETIME, but consecutive names
// increase by 384,000,000 per 3.84s segment (10ns units), not the
// 38,400,000 a 100ns FILETIME would. Another origin (MBC ACTION,
// measured 2026-12-22) carries audio names in 48kHz clock units:
// +184,320 per 3.84s segment, so the digit-count scale read them as
// seconds and the published MEDIA-SEQUENCE jumped 48,000 per segment,
// throwing players behind the live window. A 90kHz PTS clock would
// jump 90,000 the same way. No fixed list of unit scales covers every
// origin clock, so calibrate each track against itself: the factor is
// derived from the source itself as median spacing between consecutive
// segment start times divided by median segment duration, whatever it
// is (10, 48000, 90000, 1 for a true FILETIME). The rescale applies
// only when the spacing is consistent -- every consecutive pair must
// imply nearly the same factor -- so rounded-to-seconds names or a
// genuine gap are never "corrected" into a wrong timeline. Dividing
// preserves the sub-segment audio/video phase.
function calibrateTimes(media, times, cache = null) {
  if (!times) return times;
  const ratios = [];
  for (let i = 1; i < media.segments.length; i++) {
    const a = media.segments[i - 1];
    const b = media.segments[i];
    if (times[i - 1] === null || times[i] === null) continue;
    if (b.sequence !== a.sequence + 1 || b.discontinuity) continue;
    const spacing = times[i] - times[i - 1];
    if (spacing > 0 && a.duration > 0) ratios.push(spacing / a.duration);
  }
  // A window that collapsed to one or two segments (an origin stall, or a
  // track that just came back) yields no usable pair, so the names stay in
  // their raw clock units. Mixed with a timeline built in seconds that is
  // what generated PROGRAM-DATE-TIME 1884-09-03 and jumped MEDIA-SEQUENCE by
  // 13 for 7 new segments. Reuse the factor this track already measured.
  if (ratios.length < 2) {
    const known = cache && Number.isFinite(cache.factor) && cache.factor > 0
      ? cache.factor : null;
    if (!known || Math.abs(known - 1) <= 0.02) return times;
    return times.map(time => time === null ? null : time / known);
  }
  const median = values => [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)];
  const factor = median(ratios);
  if (!Number.isFinite(factor) || factor <= 0) return times;
  if (cache) cache.factor = factor;
  // Already in seconds (true FILETIME, PDT, unix seconds): spacing
  // equals duration, nothing to rescale.
  if (Math.abs(factor - 1) <= 0.02) return times;
  // Consistency check: a real clock unit gives the same factor on
  // every pair (within name-rounding). Inconsistent ratios mean the
  // names are not a clean clock; leave them untouched.
  const consistent = ratios.every(ratio => Math.abs(ratio / factor - 1) <= 0.02);
  if (!consistent) return times;
  return times.map(time => time === null ? null : time / factor);
}


// A source PROGRAM-DATE-TIME is only trusted when it agrees with the
// wall-clock grid this session generated for the same segment. Live
// Aa test (2026-12-23): after a ~32s source stall every track jumped
// +8/+9 and published PDT became 1884-09-03 for the remaining
// ~24 minutes, while sequence identity stayed perfect. Passing that
// date through verbatim poisons players that sync renditions by PDT
// (one track later returned to 2026, leaving a 142-year PDT spread).
// A date far from the generated grid is not a wall clock, whatever
// produced it, so the generated date replaces it; a source date that
// agrees within the tolerance is preserved exactly as before.
function saneProgramDateTime(sourcePdt, generatedMs, toleranceMs) {
  if (sourcePdt) {
    const parsed = Date.parse(sourcePdt);
    if (Number.isFinite(parsed) &&
        Math.abs(parsed - generatedMs) <= toleranceMs) return sourcePdt;
  }
  return new Date(generatedMs).toISOString();
}

// Bounds on a window derived from the source (see publisherFor).
export const MIN_WINDOW_SEGMENTS = 3;
export const MAX_WINDOW_SEGMENTS = 24;

// A rendition selection names variants by the source's own identity:
// its RESOLUTION and BANDWIDTH as the probe reported them. Indexes are
// deliberately not used - the origin's variant order can change between
// the probe and the session start, and an index would then select a
// different quality than the one chosen.
// Variants and audio renditions carry the picture and the sound; every
// other kind (subtitles) is a side track for window purposes.
export function isMediaTrack(track) {
  return track.kind === 'variant' || track.kind === 'audio';
}

export function normalizeRenditions(list) {
  if (list === null || list === undefined) return null;
  if (!Array.isArray(list) || !list.length || list.length > 32) return undefined;
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') return undefined;
    const res = String(entry.res ?? entry.RESOLUTION ?? '').trim().toLowerCase();
    const bw = Math.round(Number(entry.bw ?? entry.BANDWIDTH));
    if (!/^\d{2,5}x\d{2,5}$/.test(res) || !Number.isFinite(bw) || bw <= 0) return undefined;
    out.push({ res, bw });
  }
  return out;
}

// An audio selection names renditions by the probe's own LANGUAGE and
// NAME, the two attributes a viewer sees in a player's audio menu.
export function normalizeAudios(list) {
  if (list === null || list === undefined) return null;
  if (!Array.isArray(list) || !list.length || list.length > 32) return undefined;
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') return undefined;
    const rawLang = entry.lang ?? entry.LANGUAGE;
    const rawName = entry.name ?? entry.NAME;
    const rawUri = entry.uri ?? entry.URI;
    if ((rawName !== undefined && typeof rawName !== 'string') ||
        (rawLang !== undefined && typeof rawLang !== 'string') ||
        (rawUri !== undefined && typeof rawUri !== 'string')) return undefined;
    const lang = String(rawLang ?? '').trim().toLowerCase();
    const name = String(rawName ?? '').trim();
    const uri = String(rawUri ?? '').trim();
    // A URI is the only identifier that stays unique when a source
    // labels several tracks the same, so it is kept whenever the bot
    // sends one; lang+name is the fallback for a track without one.
    if (!uri && !name && !lang) return undefined;
    out.push({ lang, name, uri });
  }
  return out;
}

// Compare a manifest URI with the URI the bot reported. The bot sees
// the rendition's URI exactly as the manifest writes it, which may be
// relative, so the comparison runs on path+query after resolution.
function sameRenditionUri(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const tail = (value) => {
    try {
      const url = new URL(value, 'https://placeholder.invalid/');
      return url.pathname + url.search;
    } catch { return value; }
  };
  const left = tail(a);
  const right = tail(b);
  if (left === right) return true;
  // The manifest's own URI is relative to the master's directory, so
  // the probe reports something like "a3.css" where the parsed master
  // holds "https://host/live/a3.css". A path suffix match on a segment
  // boundary identifies the same rendition without guessing the base.
  const shorter = left.length <= right.length ? left : right;
  const longer = shorter === left ? right : left;
  return shorter.startsWith('/') && longer.endsWith(shorter);
}

export function audioSelected(rendition, selection) {
  if (!selection) return true;
  const lang = String(rendition.attrs.LANGUAGE ?? '').trim().toLowerCase();
  const name = String(rendition.attrs.NAME ?? '').trim();
  return selection.some(entry => {
    // A URI in the selection is authoritative: it is the only field
    // that tells four tracks named "Alternate Audio" apart.
    if (entry.uri) return sameRenditionUri(entry.uri, rendition.uri);
    return (entry.lang ? entry.lang === lang : true) && (entry.name ? entry.name === name : true);
  });
}

export function variantSelected(variant, selection) {
  if (!selection) return true;
  const res = String(variant.attrs.RESOLUTION ?? '').trim().toLowerCase();
  const bw = Math.round(Number(variant.attrs.BANDWIDTH));
  return selection.some(entry => entry.res === res && Number.isFinite(bw) && entry.bw === bw);
}

// A session operates on playlist text and an injected storage adapter.
// Network transport and scheduling are deliberately supplied by its caller.
export class PlaylistSession {
  constructor({ baseKey, storage, capacity, renditions = null, audios = null, now = Date.now,
    retentionSeconds, collectIntervalMs = 30000, startOffsetSeconds = null,
    copyDeadlineMs = null, prefetchSegments = 1,
    subtitleDecisionMs = 8000, virtualLive = null, virtualStartMs = null }) {
    if (!Number.isFinite(subtitleDecisionMs) || subtitleDecisionMs < 0) {
      throw new Error('Invalid subtitle decision interval');
    }
    this.baseKey = baseKey;
    this.storage = storage;
    this.capacity = capacity;
    // Selected renditions ({res, bw} entries), or null for all of them.
    // Applied in discover(), before any track exists: a deselected
    // rendition is never polled, never copied to R2 and never declared
    // in the master, so deselecting one saves the write, not just the
    // line in the playlist.
    this.renditions = normalizeRenditions(renditions) ?? null;
    // Selected audio renditions ({lang, name} entries), or null for all.
    // Applied in discover() with the video selection: a deselected audio
    // rendition never becomes a track, so it is never copied to R2.
    this.audios = normalizeAudios(audios) ?? null;
    this.now = now;
    this.subtitleDecisionMs = subtitleDecisionMs;
    this.tracks = new Map();
    this.master = null;
    this.masterPublished = false;
    this.masterPublication = null;
    this.masterPublishedAt = null;
    this.masterDecisionStartedAt = null;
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
    // Optional EXT-X-START magnitude override (seconds behind the
    // published live edge); null derives it from the segment duration.
    this.startOffsetSeconds = startOffsetSeconds;
    // Median segment duration of the last cycle, for the poll loop's
    // boundary-aligned scheduling.
    this.refDuration = null;
    // Publish regularity / monotonicity state. publishedEndSequence
    // is the session high-water mark: no cycle may publish a window
    // ending behind it (a stale origin playlist used to drag every
    // rendition's MEDIA-SEQUENCE backwards and switch segment
    // folders). copyDeadlineMs caps how long one track's slow copy
    // may delay the others; prefetchSegments copies the next segment
    // during the current segment's period so its copy latency leaves
    // the publish critical path.
    // Null = derive from the source segment duration at publish
    // time (see effectiveCopyDeadlineMs). A fixed 700ms deadline was
    // shorter than a large segment's fetch+PUT on this origin, so
    // the slowest rendition was held almost every cycle, the others
    // published ahead, edges diverged, and the poll loop retried at
    // 500ms forever (measured ~7.5 source playlist requests/s/stream).
    this.copyDeadlineMs = copyDeadlineMs;
    this.prefetchSegments = prefetchSegments;
    // Virtual live (VOD-as-live): an ended source is played from its
    // beginning at real-time pace inside the chosen window and loops
    // at the end instead of publishing its last segments once and
    // dying. virtualLive === false is Ahmed's explicit "without
    // virtual live" choice and keeps the ended behaviour; null (an
    // older caller that never asked) still loops a long VOD, because
    // publishing the tail of a 3273-segment asset as a 7-segment
    // window that never advances is never what anyone chose.
    // virtualStartMs is the bot's vliveStart epoch: position derives
    // from it, so a relay restart resumes at the same place instead
    // of restarting the film.
    this.virtualLive = virtualLive;
    this.virtualStartMs = Number.isFinite(virtualStartMs) && virtualStartMs > 0
      ? virtualStartMs : null;
    this.vodMode = false;
    this.staticSource = false;
    this.vodCache = new Map();
    this.vodNext = new Map();
    this.publishedEndSequence = null;
    this.publishedEndTime = null;
    this.lastAdvanceAt = null;
    this.startExtraSeconds = 0;
    this.pendingRestartCycles = 0;
    this.sequenceOffset = 0;
    this.lastTrackError = null;
    this.stats = { advances: 0, regressionsHeld: 0, laggingHolds: 0,
      copyDeadlineHolds: 0, copyFailures: 0, pacedHolds: 0, pacedReleases: 0, restartsRemapped: 0,
      maxPublishGapMs: 0, partialPublishes: 0, noAdvancePublishes: 0,
      sequenceJumpsRepaired: 0 };
    // Detail of the most recent updateAll() for the poll scheduler:
    // a playlist body can change without the live edge advancing
    // (EXT-X-START jitter decay), and an advance can be partial
    // (some core renditions held by a slow copy or a stale origin
    // playlist). Scheduling a full segment period after either one
    // was the freeze amplifier measured live: segment objects land
    // in R2 within ~0.5s of each other, yet consecutive sequences
    // showed 6.5-7.0s first-object gaps and same-sequence spreads
    // up to 7.5s, because ready renditions waited a whole poll
    // period behind a partial publish. The scheduler must retry
    // quickly until every core rendition is at the candidate edge.
    this.lastPublishInfo = { changed: false, advanced: false,
      partial: false, heldCore: 0, heldSources: [], candidateEnd: null,
      publishedEnd: null };
    // First-seen time per lagging core track, for the bounded
    // publish-ahead cap below.
    this.heldSince = new Map();
    // Smart-smoothing pace state (see pacedRelease).
    this.paceState = { heldEnd: null, nextReleaseAt: null };
    this.paceInfo = null;
    this.collecting = null;
    // Audio renditions proven duplicate by content fingerprint are
    // dropped from the sole master and never fetched/copied again:
    // announcing a second language that carries the first language's
    // audio is a false manifest, and copying it wastes source
    // requests and R2 operations for the whole stream.
    this.disabledTracks = new Set();
    this.closed = false;
    this.cleaning = null;
  }

  effectiveCopyDeadlineMs(refDuration) {
    if (this.copyDeadlineMs !== null) return this.copyDeadlineMs;
    if (!Number.isFinite(refDuration) || refDuration <= 0) return 700;
    // Half a segment period: long enough for one segment fetch+PUT,
    // short enough that a hung copy still cannot freeze a whole
    // segment period. Bounded for very short/long segment sources.
    return Math.min(2000, Math.max(700, refDuration * 500));
  }

  // Fresh = its source edge is within 2.5 segment durations of the
  // freshest core edge. Measured on the new origin (70s, audio vs
  // video): edges stay within one segment, update times offset by
  // up to ~2s, per-track update gaps 1.9-5.7s, occasional +2 jumps
  // and a stale-edge regression. So a track 2+ segments behind is
  // stale (CDN edge / reused playlist), while a track within 1.5
  // segments is the origin's normal offset and must set the publish
  // edge: the old test ("offers a segment beyond the published
  // edge") excluded a behind-but-advancing track once the others
  // had published past it, and it could never catch the moving
  // published edge again (published audio 7-15s behind video while
  // the source edges were within one segment). Lag-based freshness
  // readmits it the cycle its edge returns within allowance, and
  // the common edge then realigns every rendition.
  freshEnds(entries, lagAllowance) {
    if (!entries.length) return [];
    const freshest = Math.max(...entries.map(entry => entry.end));
    return entries.filter(entry => entry.end >= freshest - lagAllowance)
      .map(entry => entry.end);
  }

  // Reduce a parsed master to the selected variants, and to the audio
  // groups those variants actually reference. No selection means the
  // master is returned untouched, so the all-selected path stays
  // exactly what it was.
  selectRenditions(master) {
    const selection = this.renditions;
    if (!selection && !this.audios) return master;
    const variants = selection
      ? master.variants.filter(variant => variantSelected(variant, selection))
      : master.variants;
    if (!variants.length) {
      const error = new Error('No variant matches the selected renditions');
      error.code = 'rendition_selection_unmatched';
      throw error;
    }
    const kept = new Set(variants);
    const keptGroups = new Set(variants.map(v => v.attrs.AUDIO).filter(Boolean));
    const droppedGroups = new Set(master.variants.filter(v => !kept.has(v))
      .map(v => v.attrs.AUDIO).filter(Boolean));
    const audioSelection = this.audios;
    const audio = master.renditions.filter(rendition => {
      if (rendition.attrs.TYPE !== 'AUDIO') return true;
      const group = rendition.attrs['GROUP-ID'];
      // Two rules, applied in this order. The group rule drops the audio
      // of a deselected variant; the selection rule then drops any
      // rendition Ahmed deselected even when its group survives. An
      // explicit deselection always wins over the group rule.
      if (!keptGroups.has(group) && droppedGroups.has(group)) return false;
      return audioSelected(rendition, audioSelection);
    });
    // A variant must never advertise an audio group that has no
    // renditions left, so a group emptied by the selection is removed
    // from the variants that pointed at it. A muxed source declares no
    // AUDIO attribute at all and is untouched by this.
    const survivingGroups = new Set(audio
      .filter(r => r.attrs.TYPE === 'AUDIO').map(r => r.attrs['GROUP-ID']));
    const pruned = variants.map(variant => {
      const group = variant.attrs.AUDIO;
      if (!group || survivingGroups.has(group)) return variant;
      const attrs = { ...variant.attrs };
      delete attrs.AUDIO;
      return { ...variant, attrs };
    });
    return { variants: pruned, renditions: audio };
  }

  discover(text, url) {
    if (this.master) throw new Error('Session already discovered');
    const selected = this.selectRenditions(parseMaster(text, url));
    // Subtitles are not published at all (Ahmed, 2026-12-26: he does
    // not want them, for any stream). Dropping the renditions here,
    // before any track exists, means no subtitle object is ever
    // copied, no subtitle playlist is published, and the master
    // declares neither the group nor a SUBTITLES attribute - rather
    // than the old behaviour of carrying a track that was only
    // withheld until it looked proven.
    this.master = {
      variants: selected.variants,
      renditions: selected.renditions.filter(rendition => rendition.attrs.TYPE !== 'SUBTITLES'),
    };
    const urls = [...new Set([
      ...this.master.variants.map(v => v.uri),
      ...this.master.renditions.map(r => r.uri).filter(Boolean),
    ])];
    const renditionByUri = new Map(this.master.renditions
      .filter(r => r.uri).map(r => [r.uri, r]));
    const variantUris = new Set(this.master.variants.map(v => v.uri));
    // Copy concurrency derived from the source: one critical copy
    // plus one prefetch per track actually present (variants +
    // renditions counted from this master), bounded only to protect
    // runner memory. A fixed 8 starved a 5-quality + 4-audio source
    // (9 tracks) and wasted a 2-track one.
    const trackCount = urls.length;
    this.copyLimiter.setLimit?.(Math.min(32, Math.max(8, trackCount * 2)));
    this.trackCount = trackCount;
    this.qualityCount = this.master.variants.length;
    this.audioCount = this.master.renditions.filter(r => r.attrs.TYPE === 'AUDIO').length;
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
      // Follow the source's own window unless the caller asked for a
      // specific one, bounded by what the runner can sustain: 3 is the
      // smallest window a player can sync to, and beyond 24 segments
      // the copy rate and stored bytes grow with no viewing benefit
      // (24 x 4s = 96s of window against a 240s retention).
      const derived = this.capacity ??
        Math.min(MAX_WINDOW_SEGMENTS, Math.max(MIN_WINDOW_SEGMENTS, media.segments.length));
      // A side track is clamped to what it actually carries, and never
      // sizes the session: this origin's subtitle playlist repeats one
      // .vtt URI fifteen times, sanitizeMedia keeps a single distinct
      // segment, and taking the minimum across every track then cut a
      // 15-segment video window down to the floor of 3 (measured
      // 2026-12-26 on ch1: per-track capacity [15,15,15,15,15,3], the
      // published window 3 segments for every rendition).
      const capacity = isMediaTrack(track)
        ? derived : Math.max(1, Math.min(derived, media.segments.length));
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
    const endBefore = this.publishedEndSequence;
    const parsed = [];
    for (const [source, text] of entries) {
      if (this.disabledTracks.has(source)) continue;
      const track = this.tracks.get(source);
      // A playlist for a track this session never created (a rendition
      // deselected in the bot, or a caller holding a stale track list)
      // is dropped here rather than aborting the cycle for every other
      // rendition. discover() only ever returns the tracks it created.
      if (!track) continue;
      const media = sanitizeMedia(parseMedia(text, source));
      if (!media.segments.length) continue;
      parsed.push({ track, media });
    }
    if (!parsed.length) return false;
    for (const { track, media } of parsed) this.publisherFor(track, media);
    // The session window comes from the tracks that carry the picture
    // and the sound. A side track (subtitles) is still published, but
    // it cannot shrink what a viewer can seek back through.
    const mediaCapacities = parsed.filter(({ track }) => isMediaTrack(track))
      .map(({ track }) => track.publisher.window.capacity);
    const capacity = mediaCapacities.length
      ? Math.min(...mediaCapacities)
      : Math.min(...parsed.map(({ track }) => track.publisher.window.capacity));
    this.applyVirtualLive(parsed, capacity);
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
    const trackTimes = parsed.map(({ track, media }) => {
      const clock = track.publisher.timeClock || (track.publisher.timeClock = { factor: null });
      if (media.segments.every(segment => segment.startTime !== null)) {
        return calibrateTimes(media, media.segments.map(segment => segment.startTime), clock);
      }
      const known = media.segments.filter(segment => segment.startTime !== null);
      if (!known.length) return null;
      const calibrated = calibrateTimes(media,
        media.segments.map(segment => segment.startTime), clock);
      media.segments.forEach((segment, i) => { segment.startTime = calibrated[i]; });
      const offsets = known.map(segment => segment.startTime - segment.sequence * refDuration)
        .sort((a, b) => a - b);
      const offset = offsets[Math.floor(offsets.length / 2)];
      return media.segments.map(segment => segment.startTime ??
        offset + segment.sequence * refDuration);
    });
    let referenceIndex = -1;
    let referenceEnd = -Infinity;
    trackTimes.forEach((times, i) => {
      if (times === null || parsed[i].track.kind === 'subtitles') return;
      const end = times.at(-1) + parsed[i].media.segments.at(-1).duration;
      if (end > referenceEnd) { referenceEnd = end; referenceIndex = i; }
    });
    if (referenceIndex === -1) {
      referenceIndex = trackTimes.findIndex(times => times !== null);
    }
    let selections;
    // A source that re-numbered its media sequences (measured live
    // 2026-12-26 21:26: +71,000 in one step, the same segment URIs
    // served again) is a restart epoch, not a gap. Detected on the raw
    // numbers, because everything downstream works on renumbered ones.
    let sourceRestarted = false;
    this.lastRawEnds ??= new Map();
    for (const { track, media } of parsed) {
      const rawEnd = media.segments.at(-1)?.sequence;
      const prev = this.lastRawEnds.get(track.source);
      if (Number.isSafeInteger(rawEnd) && Number.isSafeInteger(prev) &&
          rawEnd - prev > Math.max(1000, capacity * 100)) sourceRestarted = true;
      if (Number.isSafeInteger(rawEnd)) this.lastRawEnds.set(track.source, rawEnd);
    }
    if (sourceRestarted) {
      // The reused URIs would otherwise stay pinned to their published
      // numbers and nothing could be published until the new numbering
      // climbed past the published end (the 39-second freeze).
      for (const { track } of parsed) track.publisher.resetIdentities?.();
    }
    // Tracks whose origin window ends well behind the freshest core
    // track this cycle (stale CDN playlist, slow fetch reusing the
    // last playlist, origin-side lag). They hold their previous
    // published playlist instead of dragging every rendition back.
    let lagging = parsed.map(() => false);
    if (referenceIndex === -1) {
      // No timestamps anywhere: origin media sequences are the shared
      // timeline. Preserve them instead of renumbering each track from
      // its own arrival, and cut every window to the same range.
      const core = parsed.filter(({ track }) => track.kind !== 'subtitles');
      const coreList = core.length ? core : parsed;
      const coreEnds = coreList.map(({ media }) => media.segments.at(-1).sequence);
      // Publish edge = slowest FRESH core track (see freshEnds): a
      // consistently-behind but advancing track sets the edge so no
      // rendition publishes ahead of it; a truly stale track is
      // excluded instead of holding every rendition.
      const fresh = this.freshEnds(coreList.map(({ track, media }) =>
        ({ source: track.source, end: media.segments.at(-1).sequence })), 2.5);
      this.perRenditionWindows = true;
      const commonEnd = Math.max(...(fresh.length ? fresh : coreEnds));
      const commonStart = commonEnd - capacity + 1;
      selections = parsed.map(({ media, track }) => {
        if (track.kind === 'subtitles') {
          return media.segments.filter(segment =>
            segment.sequence >= commonStart && segment.sequence <= commonEnd);
        }
        const end = media.segments.at(-1).sequence;
        return media.segments.filter(segment =>
          segment.sequence >= end - capacity + 1 && segment.sequence <= end);
      });
      lagging = selections.map(selected => !selected.length);
      if (this.timelineOrigin === null) {
        this.timelineOrigin = commonStart;
        this.timelineDuration = refDuration;
        this.timelineAnchorMs = this.now() - capacity * refDuration * 1000;
      }
      selections = selections.map(selected => selected.map(segment => ({
        ...segment,
        sequence: segment.sequence + this.sequenceOffset,
        programDateTime: saneProgramDateTime(segment.programDateTime,
          this.timelineAnchorMs +
            (segment.sequence + this.sequenceOffset - this.timelineOrigin) *
            this.timelineDuration * 1000,
          Math.max(60000, capacity * refDuration * 1000)),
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
        // A ready track far BEHIND the reference is stale, not on an
        // offset clock: re-anchoring it would publish old segments
        // under new sequence numbers. Leave its times; the lagging
        // logic below holds its previous playlist.
        if (end < refEnd && parsed[index].track.ready) return times;
        const shift = refEnd - end;
        return times.map(time => time + shift);
      });
      // Subtitles never hold the live edge back: a subtitle track
      // running a segment behind the video used to delay every
      // rendition by that segment. It is cut to the common window
      // below and simply publishes fewer segments until it catches up.
      let timedEntries = alignedTimes
        .map((times, index) => times === null ||
            parsed[index].track.kind === 'subtitles' ? null
          : { source: parsed[index].track.source,
              end: times.at(-1) + parsed[index].media.segments.at(-1).duration })
        .filter(entry => entry !== null);
      if (!timedEntries.length) {
        timedEntries = alignedTimes
          .map((times, index) => times === null ? null
            : { source: parsed[index].track.source,
                end: times.at(-1) + parsed[index].media.segments.at(-1).duration })
          .filter(entry => entry !== null);
      }
      const timedEnds = timedEntries.map(entry => entry.end);
      // The publish edge is the slowest FRESH core track, not the
      // slowest track overall. min(all ends) was the root mechanism
      // of the field failure: one stale playlist (CDN edge a few
      // segments behind, or a slow fetch reusing the last playlist)
      // froze the edge for every rendition, then dragged
      // MEDIA-SEQUENCE backwards when it arrived older than the
      // published window, then jumped +2/+3 when it recovered.
      // The publish edge is the slowest core track that actually
      // offers a segment beyond the published edge. Origin windows
      // offset by up to one segment between renditions stay in sync
      // because the slowest advancing track sets the edge; a stale
      // track (end at/behind the published edge, allowing the
      // sub-segment audio phase) is excluded instead of holding or
      // dragging back every rendition. A fixed lag allowance failed
      // both ways: too wide let a stale normally-ahead audio track
      // hold the edge for extra cycles, too narrow excluded a
      // normally-behind video track forever once it had been the
      // freshest during the other track's stall.
      const fresh = this.freshEnds(timedEntries, refDuration * 2.5);
      const commonEnd = Math.min(...(fresh.length ? fresh : timedEnds));
      const commonStart = commonEnd - capacity * refDuration;
      // timelineOrigin is stable for the session. It used to reset
      // to null when the edge moved before it, renumbering the whole
      // stream from zero; a genuine restart is remapped explicitly
      // below instead.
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
      lagging = selections.map((selected, i) =>
        parsed[i].track.kind !== 'subtitles' &&
        (!selected.length ||
         selected.at(-1).startTime + selected.at(-1).duration <
           commonEnd - tolerance));
      // Every rendition with the reference segment duration publishes
      // the same count over the same period; trim any excess from the
      // start rather than letting one window run longer than another.
      // Subtitles never set the common count: a broken subtitle
      // track collapsed to one distinct segment must not trim every
      // video/audio window down to one segment with it.
      const counts = selections
        .filter((selected, i) => selected.length && !lagging[i] &&
          parsed[i].track.kind !== 'subtitles' &&
          Math.abs(selected[0].duration - refDuration) < refDuration / 2)
        .map(selected => selected.length);
      const commonCount = counts.length ? Math.min(...counts) : 0;
      selections = selections.map((selected, i) =>
        parsed[i].track.kind !== 'subtitles' && !lagging[i] && selected.length &&
        Math.abs(selected[0].duration - refDuration) < refDuration / 2
          ? selected.slice(-commonCount) : selected);
      // Safety net: a window cut far below capacity while the origin
      // offers at least capacity segments means the timeline math is
      // wrong for this origin; publishing it would stall players.
      // Fall back to the last segments of every rendition anchored at
      // one common live edge, preserving each track's sub-segment
      // phase relative to the reference track.
      const freshMediaLengths = parsed
        .filter(({ track }, i) => track.kind !== 'subtitles' && !lagging[i])
        .map(({ media }) => media.segments.length);
      const expected = freshMediaLengths.length
        ? Math.min(capacity, ...freshMediaLengths) : 0;
      if (commonCount > 0 && commonCount < expected) {
        const refPhase = ((alignedTimes[referenceIndex].at(-1) % refDuration) +
          refDuration) % refDuration;
        selections = parsed.map(({ media }, index) => {
          // The safety net must not resurrect a lagging track's old
          // segments anchored at the current edge.
          if (lagging[index]) return selections[index];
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
        this.timelineOrigin = Math.min(...selections
          .filter(selected => selected.length)
          .map(selected => selected[0].startTime));
        this.timelineDuration = refDuration;
        this.timelineAnchorMs = this.now() - (commonEnd - this.timelineOrigin) * 1000;
        this.timelineLastEnd = commonEnd;
      } else if (commonEnd > (this.timelineLastEnd ?? -Infinity)) {
        // The generated PROGRAM-DATE-TIME must walk with the wall
        // clock. If the origin clock jumps (or a scale error slipped
        // through), re-anchor instead of publishing PDT minutes away
        // from real time.
        const expectedAnchor = this.now() - (commonEnd - this.timelineOrigin) * 1000;
        // A re-anchor may only move the wall clock by a sane amount: if the
        // origin edge is in another clock's units (a FILETIME window mixed
        // with a seconds timeline), this expression lands centuries away.
        if (Math.abs(expectedAnchor - this.now()) < 86400e3 &&
            Math.abs(expectedAnchor - this.timelineAnchorMs) >
            Math.max(60000, capacity * refDuration * 1000)) {
          this.timelineAnchorMs = expectedAnchor;
        }
        this.timelineLastEnd = commonEnd;
      }
      selections = selections.map(selected => selected.map((segment, index) => {
        // Anchor the published clock to the live edge on every cycle
        // instead of to a session-lifetime anchor derived from the origin's
        // own segment names. With an origin whose names are an absolute
        // clock (this one: FILETIME-style, 38,400,000 per 3.84s segment)
        // the anchor can end up hours from real time and every published
        // PROGRAM-DATE-TIME inherits the offset (measured 2026-12-23:
        // 09:43:07Z published at 13:58:43Z, a constant 4h15m36s behind).
        // Distances between segments are unchanged, so cross-track sync,
        // sequence numbers and the window are untouched.
        // A segment's date must not move between refreshes: hls.js anchors
        // its media timeline to PROGRAM-DATE-TIME, so a date that slides by
        // the poll interval makes the live edge and latency jitter with it
        // (measured 2026-12-23: the same segment republished as 15:08:48.191
        // then 15:08:51.884, latency swinging 7.5s to 34s, player stalls with
        // 9.7s buffered). Both terms below are fixed for the session, so the
        // date of a segment cannot move; the anchor is wall-clock based (set
        // from now at establishment, re-anchored only on a drift beyond the
        // sanity window).
        const derived = this.timelineAnchorMs + (segment.startTime - this.timelineOrigin) * 1000;
        // saneProgramDateTime only rejects a corrupt SOURCE date; when the
        // origin carries no date at all this generated value is what gets
        // published, so it needs the same sanity check.
        const generated = Number.isFinite(derived) && Math.abs(derived - this.now()) < 86400e3
          ? derived
          : this.now() - (selected.length - index) * (segment.duration || 0) * 1000;
        return {
          ...segment,
          sequence: Math.round((segment.startTime - this.timelineOrigin) / this.timelineDuration),
          programDateTime: saneProgramDateTime(segment.programDateTime, generated,
            Math.max(60000, capacity * refDuration * 1000)),
        };
      }));
      // Proposal numbers come from the common timeline. A missing
      // source segment leaves a proposal gap and marks a
      // discontinuity; it must NOT renumber the selection
      // contiguously from its first segment. That renumbering moved
      // overlapping segments by one number between playlists and
      // produced media sequence mismatch. Identity reconciliation
      // below anchors known segments and assigns only new tail
      // segments, allowing a shorter window when a candidate segment
      // would reuse a number.
      selections = selections.map(selected => selected.map((segment, i) => ({
        ...segment,
        discontinuity: segment.discontinuity ||
          (i > 0 && segment.sequence !== selected[i - 1].sequence + 1),
      })));
    }

    this.refDuration = refDuration;

    // ---- Published-sequence jump guard ------------------------------
    // Identity reconciliation below anchors any known segment at its
    // fixed number, whatever the proposal shift (one segment or a
    // clock-unit factor). The only proposal repair needed before it
    // is a no-overlap selection jumping more than a whole window past
    // the published end: cap its advance to one window with a
    // discontinuity, the most a player can follow. Virtual-live VOD
    // identities are loop occurrences, so the same URI can receive a
    // later number at the next loop without reusing an old number.
    if (!this.vodMode && this.publishedEndSequence !== null) {
      selections = selections.map((selected, i) => {
        if (!selected.length) return selected;
        const publisher = parsed[i].track.publisher;
        const hasKnown = selected.some(segment => publisher.hasIdentity(segment));
        if (hasKnown || selected.at(-1).sequence <=
            this.publishedEndSequence + capacity) return selected;
        const shift = (this.publishedEndSequence + capacity) -
          selected.at(-1).sequence;
        this.stats.sequenceJumpsRepaired++;
        return selected.map((segment, index) => ({
          ...segment,
          sequence: segment.sequence + shift,
          discontinuity: segment.discontinuity || index === 0,
        }));
      });
    }

    // ---- Monotonic publish guard -----------------------------------
    // Nothing published may move backwards: not MEDIA-SEQUENCE (trim
    // any segment numbered before the track's published start), not
    // the window end (a track whose candidate end is behind its own
    // published end holds its previous playlist), and not the
    // session edge. A stale origin playlist therefore causes a hold,
    // never a regression -- the exact opposite of the field failure
    // (255 -> 253, 274 -> 273, 280 -> 279, each with a folder switch).
    const endSequenceOf = selected =>
      selected.length ? selected.at(-1).sequence : null;
    const coreIndices = parsed
      .map(({ track }, i) => track.kind !== 'subtitles' ? i : -1)
      .filter(i => i >= 0);
    let candidateEnd = Math.max(...coreIndices
      .map(i => endSequenceOf(selections[i]) ?? -Infinity));

    // A genuine origin restart (new content, sequence reset, no URI
    // overlap with the published windows) is remapped onto the
    // continuing published numbering with a discontinuity, instead
    // of renumbering from zero or switching folders. A near rewind
    // needs two consecutive cycles to confirm (one stale cycle must
    // not remap replayed content); a far reset cannot be a stale
    // edge and remaps immediately.
    if (this.publishedEndSequence !== null &&
        (candidateEnd < this.publishedEndSequence || sourceRestarted)) {
      const overlaps = coreIndices.some(i =>
        selections[i].some(segment =>
          parsed[i].track.publisher.hasIdentity(segment)));
      if ((!overlaps || sourceRestarted) && Number.isFinite(candidateEnd)) {
        this.pendingRestartCycles++;
        const farReset = sourceRestarted ||
          candidateEnd <= this.publishedEndSequence - capacity;
        if (farReset || this.pendingRestartCycles >= 2) {
          const candidateStart = Math.min(...coreIndices
            .map(i => selections[i][0]?.sequence ?? Infinity));
          // The whole restart window begins after the last published
          // number. Anchoring only its end there reused the previous
          // window's numbers for different segments.
          const delta = (this.publishedEndSequence + 1) - candidateStart;
          const nowMs = this.now();
          selections = selections.map(selected => {
            let cursor = nowMs;
            const shifted = selected.map(segment => ({
              ...segment, sequence: segment.sequence + delta }));
            for (let i = shifted.length - 1; i >= 0; i--) {
              cursor -= shifted[i].duration * 1000;
              shifted[i].programDateTime = new Date(cursor).toISOString();
            }
            if (shifted.length) shifted[0] = { ...shifted[0], discontinuity: true };
            return shifted;
          });
          if (referenceIndex !== -1 && this.timelineOrigin !== null) {
            this.timelineOrigin -= delta * this.timelineDuration;
            const fresh = selections[coreIndices.find(i => selections[i].length)];
            const candidateEndTime = fresh?.at(-1)?.startTime !== undefined
              ? fresh.at(-1).startTime + fresh.at(-1).duration : null;
            if (candidateEndTime !== null) {
              this.timelineAnchorMs = nowMs -
                (candidateEndTime - this.timelineOrigin) * 1000;
              this.timelineLastEnd = candidateEndTime;
            }
          } else {
            this.sequenceOffset += delta;
          }
          candidateEnd += delta;
          // Re-anchored, then drained at the guard's normal pace: the
          // first new segment lands on this cycle and the window fills
          // one segment per cycle. Publishing the whole remapped window
          // at once would hand every player a +15 MEDIA-SEQUENCE jump,
          // the seek-over-a-hole failure this engine spent the day
          // removing.
          selections = selections.map(selected =>
            selected.filter(segment =>
              segment.sequence <= this.publishedEndSequence + 1));
          this.restartDrainUntil = this.now() +
            Math.max(1, capacity) * (refDuration || 1) * 1000 + 5000;
          candidateEnd = Math.max(...coreIndices
            .map(i => endSequenceOf(selections[i]) ?? -Infinity));
          this.pendingRestartCycles = 0;
          this.stats.restartsRemapped++;
        } else {
          this.stats.regressionsHeld++;
          return false;
        }
      } else {
        this.pendingRestartCycles = 0;
      }
    } else {
      this.pendingRestartCycles = 0;
    }

    if (this.restartDrainUntil && this.now() < this.restartDrainUntil) {
      selections = selections.map(selected =>
        selected.filter(segment =>
          segment.sequence <= this.publishedEndSequence + 1));
    } else if (this.restartDrainUntil) {
      this.restartDrainUntil = null;
    }

    // Structural identity allocation, before cap/smoothing trimming:
    // known segments keep their numbers, unknown segments that would
    // reuse a number are omitted (shorter window), and held segments
    // keep their reservation for the next cycle.
    selections = selections.map((selected, i) => {
      const reconciled =
        parsed[i].track.publisher.reconcileSelection(selected);
      if (reconciled.length !== selected.length ||
          reconciled.some((segment, j) =>
            segment.sequence !== selected[j]?.sequence)) {
        this.stats.sequenceJumpsRepaired++;
      }
      return reconciled;
    });
    candidateEnd = Math.max(...coreIndices
      .map(i => endSequenceOf(selections[i]) ?? -Infinity));

    selections = selections.map((selected, i) => {
      const publishedStart = parsed[i].track.publisher.publishedStartSequence;
      return publishedStart === null ? selected
        : selected.filter(segment => segment.sequence >= publishedStart);
    });
    // Bounded publish-ahead cap: a ready core track that is lagging
    // (stale source edge, slow copy) must not be left more than one
    // segment behind the others, or an ABR switch to it jumps
    // backwards. Trim the candidate edge to held+1 for at most two
    // segment periods; after that the held track is treated as
    // genuinely stuck and the others are released, so one dead
    // rendition can never freeze the channel. Measured 2026-12-22:
    // source edge spread was >=2 segments in 23% of cycles and the
    // published spread >=1 in ~47%, with the lagging rendition
    // varying (720p most often, 360p no more than the rest).
    const nowMsCap = this.now();
    let capEnd = candidateEnd;
    parsed.forEach(({ track }, i) => {
      const publishedEnd = track.publisher.publishedEndSequence;
      const isHeld = track.kind !== 'subtitles' && track.ready &&
        publishedEnd !== null &&
        (lagging[i] || endSequenceOf(selections[i]) < candidateEnd);
      if (!isHeld) { this.heldSince.delete(track.source); return; }
      if (!this.heldSince.has(track.source))
        this.heldSince.set(track.source, nowMsCap);
      if (nowMsCap - this.heldSince.get(track.source) <=
          refDuration * 2000)
        capEnd = Math.min(capEnd, publishedEnd + 1);
    });
    if (capEnd < candidateEnd) {
      selections = selections.map(selected =>
        selected.filter(segment => segment.sequence <= capEnd));
      candidateEnd = Math.max(...coreIndices
        .map(i => endSequenceOf(selections[i]) ?? -Infinity));
    }
    // Smart smoothing: copy every candidate segment immediately,
    // but pace the playlist release when the origin delivered a
    // batch. Virtual-live VOD is already paced by its wall-clock
    // position, so it is never held here.
    this.paceInfo = null;
    // A multi-segment candidate arriving on a fast retry cycle
    // (< half a period after the last advance) is catch-up of a
    // held rendition, not a source batch: pacing it would delay
    // recovery. Batches arrive a period or more after the last
    // advance, and an already-active pace always continues.
    const paceActive = this.paceState.nextReleaseAt !== null;
    const sinceAdvanceMs = this.lastAdvanceAt === null
      ? Infinity : this.now() - this.lastAdvanceAt;
    if (!this.vodMode && !this.perRenditionWindows &&
        this.publishedEndSequence !== null &&
        candidateEnd > this.publishedEndSequence &&
        // A jump replacing the whole window (engine paused, source
        // restarted far ahead) cannot be smoothed: the old window
        // is gone and holding would only delay recovery.
        candidateEnd - this.publishedEndSequence < capacity &&
        (paceActive || sinceAdvanceMs >= refDuration * 500)) {
      const pace = pacedRelease({
        publishedEnd: this.publishedEndSequence, candidateEnd,
        nowMs: this.now(), refDuration, state: this.paceState });
      this.paceState = { heldEnd: pace.heldEnd,
        nextReleaseAt: pace.nextReleaseAt, intervalMs: pace.intervalMs };
      this.paceInfo = pace;
      if (pace.paced) {
        if (pace.releaseEnd > this.publishedEndSequence)
          this.stats.pacedReleases++;
        else this.stats.pacedHolds++;
      }
      if (pace.releaseEnd < candidateEnd) {
        parsed.forEach(({ track }, i) => {
          selections[i]
            .filter(segment => segment.sequence > pace.releaseEnd)
            .forEach(segment => track.publisher
              .copySegment(segment, { priority: 1 }).catch(() => {}));
        });
        selections = selections.map(selected =>
          selected.filter(segment => segment.sequence <= pace.releaseEnd));
        candidateEnd = pace.releaseEnd;
      }
    }
    const targetEnd = candidateEnd;
    const publishable = parsed.map(({ track }, i) => {
      const selected = selections[i];
      if (!selected.length) return false;
      const publishedEnd = track.publisher.publishedEndSequence;
      if (publishedEnd !== null && endSequenceOf(selected) < publishedEnd) {
        return false; // would regress this track: hold previous playlist
      }
      if (track.kind !== 'subtitles' && track.ready && lagging[i]) {
        return false;
      }
      return true;
    });
    const heldCore = coreIndices.filter(i => !publishable[i] && parsed[i].track.ready);
    if (heldCore.length) this.stats.laggingHolds += heldCore.length;
    if (!coreIndices.some(i => publishable[i])) {
      if (this.publishedEndSequence !== null &&
          candidateEnd < this.publishedEndSequence) {
        this.stats.regressionsHeld++;
      }
      this.lastPublishInfo = { changed: false, advanced: false,
        partial: true, heldCore: heldCore.length,
        heldSources: heldCore.map(i => parsed[i].track.source),
        candidateEnd, publishedEnd: this.publishedEndSequence,
        paced: Boolean(this.paceInfo?.paced),
        releaseInMs: this.paceInfo?.releaseInMs ?? null };
      return false;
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
    // TARGETDURATION from the segments actually published on core
    // tracks only: including every origin segment of every track
    // (subtitles, unselected tail) let one long origin segment push
    // the published target to 5 while every published segment was
    // 3.84s, making players poll a second late (field report A=5,
    // B=4 for identical segment durations).
    const publishedDurations = selections
      .filter((selected, i) => selected.length && publishable[i] &&
        parsed[i].track.kind !== 'subtitles')
      .flatMap(selected => selected.map(s => s.duration));
    const commonTarget = Math.ceil(Math.max(
      ...(publishedDurations.length ? publishedDurations : [refDuration])));
    const windowDurations = selections
      .filter((selected, i) => selected.length && publishable[i] &&
        parsed[i].track.kind !== 'subtitles')
      .map(selected => selected.reduce((sum, s) => sum + s.duration, 0));
    const windowDuration = windowDurations.length
      ? Math.min(...windowDurations) : capacity * refDuration;
    const start = parsed.some(({ media }) => media.ended)
      ? originStartValue(parsed, capacity, refDuration)
      : liveStartValue(refDuration, windowDuration, this.startOffsetSeconds,
          this.startExtraSeconds);

    // Prepare every publishable track in parallel, but a slow copy
    // may delay the others by at most copyDeadlineMs, and a failed
    // copy holds only its own track. Previously prepare() awaited
    // every copy of every track with no deadline (segment fetch
    // timeout 15s) and any non-subtitle failure threw the whole
    // cycle into exponential poll backoff: one slow or failing
    // segment froze all renditions for 7-13s, then they jumped
    // +2/+3. Held tracks keep their previous playlist (still valid,
    // segments retained) and catch up next cycle; their copies keep
    // running in the background and are reused from the copy cache.
    const settled = await Promise.all(parsed.map(async ({ track, media }, index) => {
      if (!publishable[index]) return { status: 'held', index };
      const selected = selections[index];
      const firstIndex = media.segments.findIndex(s => s.uri === selected[0].uri);
      // Normalize the origin's discontinuity counter to this
      // session: origins publish values like 881941 with no
      // discontinuity in the window, which is legal but meaningless
      // to players and differs per rendition. The first origin value
      // seen per track becomes its base; only discontinuities after
      // that (dropped before the window, or inside it) count, so the
      // published sequence starts at 0 and stays monotonic.
      if (track.dsBase === undefined) track.dsBase = media.discontinuitySequence;
      const discontinuitySequence = Math.max(0,
        media.discontinuitySequence - track.dsBase) +
        media.segments.slice(0, Math.max(0, firstIndex)).filter(s => s.discontinuity).length;
      const promise = track.publisher.prepare(media, selected,
        { discontinuitySequence, start, targetDuration: commonTarget });
      promise.catch(() => {}); // a held prepare must not reject unhandled
      const deadlineMs = this.effectiveCopyDeadlineMs(refDuration);
      if (!(deadlineMs > 0)) {
        try { return { status: 'fulfilled', index, value: await promise }; }
        catch (reason) { return { status: 'rejected', index, reason }; }
      }
      let timer;
      try {
        return await Promise.race([
          promise.then(value => ({ status: 'fulfilled', index, value }),
            reason => ({ status: 'rejected', index, reason })),
          new Promise(resolve => {
            timer = setTimeout(
              () => resolve({ status: 'timeout', index }), deadlineMs);
            timer.unref?.();
          }),
        ]);
      } finally { clearTimeout(timer); }
    }));
    const prepared = [];
    let firstCoreError = null;
    for (const result of settled) {
      const { track } = parsed[result.index];
      if (result.status === 'fulfilled') {
        prepared.push({ item: result.value, index: result.index });
        // A subtitle rendition is valid only when its published
        // window holds distinct segments. The field failure was a
        // subtitle track whose every entry pointed at one missing
        // file while the master announced it DEFAULT=YES, which
        // hls.js selected automatically and died on. Invalid or
        // unproven subtitles are withheld from the master entirely.
        if (track.kind === 'subtitles') {
          const uris = selections[result.index].map(s => s.uri);
          track.valid = uris.length >= 2 && new Set(uris).size === uris.length;
        }
      } else if (result.status === 'timeout') {
        this.stats.copyDeadlineHolds++;
        if (track.kind !== 'subtitles') this.stats.laggingHolds++;
      } else if (result.status === 'rejected') {
        if (track.kind === 'subtitles') {
          // A broken subtitle track must never block video/audio:
          // withhold it from the master and publish the rest.
          track.valid = false;
        } else {
          this.stats.copyFailures++;
          this.lastTrackError = result.reason;
          firstCoreError ??= result.reason;
        }
      }
    }
    if (!prepared.length) {
      this.lastPublishInfo = { changed: false, advanced: false,
        partial: true, heldCore: coreIndices.length,
        heldSources: coreIndices.map(i => parsed[i].track.source),
        candidateEnd: targetEnd, publishedEnd: this.publishedEndSequence };
      // Nothing could publish: surface the error so the poll loop
      // backs off (capped at one segment period) instead of retrying
      // a failing copy every few hundred milliseconds.
      if (firstCoreError) throw firstCoreError;
      return false;
    }
    const changedItems = prepared.filter(({ item }) => item.changed);
    const changed = changedItems.length > 0;
    if (changed) {
      await Promise.all(changedItems.map(({ item, index }) =>
        parsed[index].track.publisher.storage.publish(parsed[index].track.key, item.body)));
      prepared.forEach(({ item, index }) => parsed[index].track.publisher.commit(item));
      for (const { index } of prepared) parsed[index].track.ready = true;

      // Advance bookkeeping: session high-water mark, publish-gap
      // measurement, and the jitter-adaptive START extra.
      const committedCoreEnds = prepared
        .filter(({ index }) => parsed[index].track.kind !== 'subtitles')
        .map(({ item }) => item.endSequence)
        .filter(end => end !== null);
      if (committedCoreEnds.length) {
        const newEnd = Math.max(...committedCoreEnds);
        if (this.publishedEndSequence === null || newEnd > this.publishedEndSequence) {
          const nowMs = this.now();
          if (this.lastAdvanceAt !== null) {
            const gapMs = nowMs - this.lastAdvanceAt;
            this.stats.maxPublishGapMs = Math.max(this.stats.maxPublishGapMs, gapMs);
            const frozenExcess = gapMs / 1000 - refDuration;
            if (frozenExcess > refDuration / 4) {
              // Cap the joiner extra at one segment: the old two-
              // segment cap put joiners up to ~12.2s behind the edge
              // at 3.84s segments for a transient source batch, and
              // the quarter-segment decay kept them there for many
              // cycles. One segment of extra plus the base offset
              // covers the measured source update jitter (gaps to
              // 5.7s) without paying it as permanent latency.
              this.startExtraSeconds = Math.max(this.startExtraSeconds,
                Math.min(frozenExcess, refDuration));
            } else {
              this.startExtraSeconds = Math.max(0,
                this.startExtraSeconds - refDuration / 2);
            }
          }
          this.lastAdvanceAt = nowMs;
          this.publishedEndSequence = newEnd;
          const committedEndTimes = prepared
            .filter(({ index }) => parsed[index].track.kind !== 'subtitles')
            .map(({ item }) => {
              const last = item.selected.at(-1);
              return last?.startTime !== undefined && last?.startTime !== null
                ? last.startTime + last.duration : null;
            }).filter(end => end !== null);
          if (committedEndTimes.length) {
            this.publishedEndTime = Math.max(...committedEndTimes);
          }
          this.stats.advances++;
        }
      }

      // Prefetch the next segment of each published track during
      // this segment's period (low priority: critical copies jump
      // the queue). Next cycle's publish then waits only on playlist
      // fetch + playlist PUT, not on segment copy, which is what
      // makes one-segment-per-cycle publishing regular instead of
      // copy-latency-bound.
      if (this.prefetchSegments > 0 && this.vodMode) {
        // The next VOD segment is known exactly (it is the following
        // index, wrapping at the loop point); copy it during this
        // segment's period like live prefetch does.
        for (const { item, index } of changedItems) {
          const next = this.vodNext.get(parsed[index].track.source);
          if (!next || item.selected.some(s => s.uri === next.uri)) continue;
          parsed[index].track.publisher.copySegment(
            { ...next, sequence: item.endSequence + 1 },
            { priority: 0 }).catch(() => {});
        }
      }
      if (this.prefetchSegments > 0) {
        for (const { item, index } of changedItems) {
          const { track, media } = parsed[index];
          const lastUri = item.selected.at(-1)?.uri;
          const lastIndex = media.segments.findIndex(s => s.uri === lastUri);
          if (lastIndex === -1) continue;
          media.segments.slice(lastIndex + 1, lastIndex + 1 + this.prefetchSegments)
            .forEach((segment, k) => {
              if (item.selected.some(s => s.uri === segment.uri)) return;
              track.publisher.copySegment(
                { ...segment, sequence: item.endSequence + 1 + k },
                { priority: 0 }).catch(() => {});
            });
        }
      }
    }
    // Scheduler detail: advanced only if the session high-water
    // mark moved; partial if any ready core rendition is still
    // behind the candidate edge (held, lagging, copy-deadline or
    // failed) or the published edge did not reach the candidate.
    const heldReadyCore = coreIndices.filter(i =>
      parsed[i].track.ready &&
      (parsed[i].track.publisher.publishedEndSequence ?? -Infinity) < targetEnd);
    const advanced = this.publishedEndSequence !== null &&
      (endBefore === null || this.publishedEndSequence > endBefore);
    this.lastPublishInfo = {
      changed,
      advanced,
      partial: heldReadyCore.length > 0 ||
        (this.publishedEndSequence ?? -Infinity) < targetEnd,
      heldCore: heldReadyCore.length,
      heldSources: heldReadyCore.map(i => parsed[i].track.source),
      candidateEnd: targetEnd,
      publishedEnd: this.publishedEndSequence,
      paced: Boolean(this.paceInfo?.paced &&
        (this.paceInfo.heldEnd ?? -Infinity) >
          (this.publishedEndSequence ?? -Infinity)),
      releaseInMs: this.paceInfo?.releaseInMs ?? null,
    };
    if (this.lastPublishInfo.partial) this.stats.partialPublishes++;
    if (changed && !advanced) this.stats.noAdvancePublishes++;
    // Cleanup runs in the background: it does not affect the playlists
    // just published, and awaiting it added its latency to every
    // publish period. Deletion still happens every cycle (collect()
    // below chains onto the same promise, and the poll loop awaits it
    // once at shutdown). The master is written once, at the start:
    // after that successful write this is a no-op for the whole
    // session, so no periodic or structural republication can occur.
    this.collectInBackground();
    if (!this.masterPublished) await this.publishMasterOnce();
    return changed;
  }

  // Rewrite ended (VOD) playlists into a live-like sliding window:
  // position advances with the wall clock from the beginning of the
  // asset, the window holds exactly the chosen capacity (30 when the
  // bot sent Ahmed's choice), and at the end it wraps to the first
  // segment behind a discontinuity while sequence numbers and
  // PROGRAM-DATE-TIME keep increasing. Without this the engine cut
  // the last capacity segments of a 3273-segment VOD, published them
  // once, never advanced, and the bot's R2 sweep deleted the static
  // playlists ~4 minutes later, leaving a cached master pointing at
  // 404 playlists. Segment startTimes are virtual elapsed seconds,
  // identical across renditions, so the common alignment below keeps
  // audio and video in sync exactly as for live.
  applyVirtualLive(parsed, capacity) {
    const core = parsed.filter(({ track }) => track.kind !== 'subtitles');
    if (!core.length || !core.every(({ media }) => media.ended)) return;
    if (this.virtualLive === false) return;
    if (!core.some(({ media }) => media.segments.length > capacity)) return;
    this.vodMode = true;
    this.staticSource = true;
    if (this.virtualStartMs === null) this.virtualStartMs = this.now();
    const durations = core.flatMap(({ media }) =>
      media.segments.map(s => s.duration)).sort((a, b) => a - b);
    const refDuration = durations[Math.floor(durations.length / 2)] || 1;
    // Offset by a full window so the first published window is
    // complete (master BANDWIDTH is measured from it and written
    // once) and the beginning of the asset is inside the rewind
    // window instead of the window wrapping into the asset's tail.
    const elapsed = Math.max(0, (this.now() - this.virtualStartMs) / 1000) +
      (capacity - 1) * refDuration;
    for (const entry of parsed) {
      const { track, media } = entry;
      if (!media.ended || media.segments.length <= 1) continue;
      const cacheKey = `${media.segments.length}|${media.segments[0].uri}|${media.segments.at(-1).uri}`;
      let cached = this.vodCache.get(track.source);
      if (!cached || cached.key !== cacheKey) {
        const starts = new Array(media.segments.length);
        let acc = 0;
        media.segments.forEach((segment, i) => { starts[i] = acc; acc += segment.duration; });
        cached = { key: cacheKey, segments: media.segments, starts, total: acc };
        this.vodCache.set(track.source, cached);
      }
      const { segments, starts, total } = cached;
      if (!(total > 0)) continue;
      const count = segments.length;
      const loop = Math.floor(elapsed / total);
      const pos = elapsed - loop * total;
      let lo = 0, hi = count - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
      }
      const current = lo;
      const keep = Math.min(capacity, count);
      const windowSegments = new Array(keep);
      // Virtual start of the current segment, then walk backwards
      // subtracting each previous segment's own duration, wrapping
      // into the previous loop at the asset start.
      let cursor = elapsed - (pos - starts[current]);
      for (let k = keep - 1; k >= 0; k--) {
        const index = ((current - (keep - 1 - k)) % count + count) % count;
        const segment = segments[index];
        if (k < keep - 1) cursor -= segment.duration;
        const occurrenceLoop = index > current ? loop - 1 : loop;
        windowSegments[k] = {
          ...segment,
          identityKey: `vod:${occurrenceLoop}:${index}`,
          sequence: 0,
          startTime: cursor,
          programDateTime: null,
          discontinuity: Boolean(segment.discontinuity) || (index === 0 && k > 0),
        };
      }
      const wrapsInside = current < keep - 1;
      entry.media = {
        ...media,
        segments: windowSegments,
        ended: false,
        start: null,
        discontinuitySequence: Math.max(0, loop - (wrapsInside ? 1 : 0)),
      };
      const nextIndex = (current + 1) % count;
      this.vodNext.set(track.source, { ...segments[nextIndex],
        identityKey: `vod:${nextIndex === 0 ? loop + 1 : loop}:${nextIndex}`,
        discontinuity: nextIndex === 0 });
    }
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

  // The master is written exactly once, at the start of the session,
  // and never rewritten while the stream runs: no periodic heartbeat,
  // no BANDWIDTH-drift update, no structural update, and no
  // self-healing rewrite if the object is deleted externally. That is
  // safe only because the first (and sole) master is complete:
  // - every core video/audio track is ready and caught up to the
  //   session edge before it is written, so every quality and audio
  //   rendition is announced with its fixed playlist URL;
  // - BANDWIDTH/AVERAGE-BANDWIDTH and the CODECS correction are
  //   measured from the first published window (7 segments) rather
  //   than copied from the origin declaration, then frozen;
  // - subtitle renditions appear only once proven valid (distinct,
  //   copied segments) and always DEFAULT=NO, so a player never
  //   auto-selects a subtitle track whose failure could kill
  //   playback; variants lose SUBTITLES="..." when no valid
  //   rendition remains in that group. Because there is no second
  //   master to add a late-proving subtitle track, an unproven
  //   subtitle track gets a short bounded decision window (see
  //   publishMasterOnce) instead of being omitted on a transient
  //   first-cycle timeout, while a proven-broken one is omitted
  //   immediately and never blocks video/audio.
  // A track that freezes later stays announced: its playlist URL is
  // fixed and it resumes advancing in place when it recovers, but new
  // joiners may be offered that stale rendition until then. Stopping
  // deletes the whole session prefix; starting again creates a new
  // session with a new prefix and writes its own single master.
  buildMaster(perceptualDuplicates = new Set()) {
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
    // Every core rendition is announced in the sole master. There is
    // no later master to withdraw a rendition that freezes or to add
    // one back when it recovers; its fixed playlist simply resumes
    // advancing in place.
    const liveAudioGroups = new Set();
    const renditions = [];
    const liveSubtitleGroups = new Set();
    // Duplicate audio detection by content: compare each audio
    // rendition's segment fingerprints (same published sequences)
    // against the renditions already kept in its group. All common
    // segments identical over at least 4 segments = same audio under
    // another language label; drop it from the sole master and stop
    // fetching/copying it. Distinct audio (or no fingerprint, e.g.
    // CMAF) is always kept.
    const keptAudioByGroup = new Map();
    for (const rendition of this.master.renditions) {
      const attrs = { ...rendition.attrs };
      if (attrs.TYPE === 'AUDIO' && rendition.uri) {
        const publisher = trackFor(rendition.uri)?.publisher;
        const kept = keptAudioByGroup.get(attrs['GROUP-ID']) ?? [];
        const duplicate = perceptualDuplicates.has(rendition.uri) ||
          (publisher && kept.some(other => {
          const common = [...publisher.audioFingerprints.keys()]
            .filter(seq => other.audioFingerprints.has(seq));
          return common.length >= 4 && common.every(seq =>
            publisher.audioFingerprints.get(seq) ===
              other.audioFingerprints.get(seq));
        }));
        if (duplicate) {
          this.disabledTracks.add(rendition.uri);
          continue;
        }
        if (publisher) kept.push(publisher);
        keptAudioByGroup.set(attrs['GROUP-ID'], kept);
      }
      if (attrs.TYPE === 'AUDIO') liveAudioGroups.add(attrs['GROUP-ID']);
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
      if (attrs.AUDIO && !liveAudioGroups.has(attrs.AUDIO)) {
        delete attrs.AUDIO;
      }
      const publisher = trackFor(variant.uri)?.publisher;
      const audioPeak = attrs.AUDIO ? (audioPeakByGroup.get(attrs.AUDIO) ?? 0) : 0;
      const corrected = correctedBandwidth(attrs, publisher, audioPeak);
      if (corrected > 0) attrs.BANDWIDTH = String(corrected);
      const average = averageBandwidth(attrs, publisher,
        attrs.AUDIO ? (audioAverageByGroup.get(attrs.AUDIO) ?? 0) : 0);
      if (average > 0) attrs['AVERAGE-BANDWIDTH'] = String(average);
      else delete attrs['AVERAGE-BANDWIDTH'];
      // CODECS is preserved from the origin declaration. The old
      // code rewrote mp4a.40.5 (HE-AAC) to mp4a.40.2 (AAC-LC)
      // whenever measured audio exceeded 80kbps, on the theory that
      // high-bitrate audio must be LC; ffprobe of the actual
      // segments proved HE-AAC at ~140kbps, so the rewrite made the
      // manifest lie about the codec (field report). Bitrate cannot
      // identify an AAC profile; the origin declaration can.
      // FRAME-RATE measured from the copied segments when the origin
      // omits it: a 25fps rendition beside 50fps renditions (field
      // report) is then declared truthfully so players choose and
      // switch knowingly instead of discovering judder.
      if (!attrs['FRAME-RATE'] && publisher?.frameRate) {
        attrs['FRAME-RATE'] = String(Math.round(publisher.frameRate * 1000) / 1000);
      }
      return { attrs, uri: variant.uri };
    });
    return { variants, renditions };
  }

  // Measured-vs-published BANDWIDTH per variant, for live diagnosis:
  // if the published value ever again sits far above the measured
  // peak, this shows whether samples are missing (bytes not
  // reported by the storage adapter), rejected as outliers, or the
  // peak itself is genuinely that high.
  bandwidthReport() {
    if (!this.master) return [];
    const audioPeakByGroup = new Map();
    for (const rendition of this.master.renditions) {
      if (rendition.attrs.TYPE !== 'AUDIO' || !rendition.uri) continue;
      const publisher = this.tracks.get(rendition.uri)?.publisher;
      if (publisher) {
        const group = rendition.attrs['GROUP-ID'];
        audioPeakByGroup.set(group, Math.max(
          audioPeakByGroup.get(group) ?? 0, publisher.peakBitrate));
      }
    }
    return this.master.variants.map(variant => {
      const publisher = this.tracks.get(variant.uri)?.publisher;
      const audioPeak = variant.attrs.AUDIO
        ? (audioPeakByGroup.get(variant.attrs.AUDIO) ?? 0) : 0;
      return {
        resolution: variant.attrs.RESOLUTION ?? null,
        declared: Number(variant.attrs.BANDWIDTH) || 0,
        samples: publisher?.sampleCount ?? 0,
        rejectedSamples: publisher?.rejectedBitrateSamples ?? 0,
        measuredPeak: Math.round(publisher?.peakBitrate ?? 0),
        measuredAverage: Math.round(publisher?.averageBitrate ?? 0),
        audioPeak: Math.round(audioPeak),
        published: correctedBandwidth(variant.attrs, publisher, audioPeak),
      };
    });
  }

  // Re-encoded duplicate audio (same content, different AAC bytes)
  // is invisible to exact fingerprints; compare decoded envelopes
  // of common-sequence samples within each audio group. Bounded:
  // at most 2 segment pairs per rendition pair, once per session,
  // before the sole master. Any failure keeps every rendition.
  async perceptualDuplicateAudio() {
    const duplicates = new Set();
    const byGroup = new Map();
    for (const rendition of this.master.renditions) {
      if (rendition.attrs.TYPE !== 'AUDIO' || !rendition.uri) continue;
      const group = rendition.attrs['GROUP-ID'];
      if (!byGroup.has(group)) byGroup.set(group, []);
      byGroup.get(group).push(rendition);
    }
    for (const renditions of byGroup.values()) {
      const kept = [];
      for (const rendition of renditions) {
        const publisher = this.tracks.get(rendition.uri)?.publisher;
        let duplicate = false;
        if (publisher?.audioSamples?.size)
          for (const other of kept)
            if (await sameAudio(publisher.audioSamples,
                other.audioSamples).catch(() => false)) {
              duplicate = true; break;
            }
        if (duplicate) duplicates.add(rendition.uri);
        else if (publisher) kept.push(publisher);
      }
    }
    return duplicates;
  }

  async publishMasterOnce() {
    if (this.closed || this.masterPublished) return;
    if (this.masterPublication) return this.masterPublication;
    // Video/audio must be ready; subtitles are optional and must
    // never hold the master (and therefore the whole channel)
    // hostage while their playlist or segments are broken.
    if (![...this.tracks.values()]
      .filter(t => t.kind !== 'subtitles').every(t => t.ready)) return;
    // First master only once every core track has caught up to the
    // session edge (within one segment): a track that published
    // behind while lagging must not debut in the sole master a
    // segment or more behind the others.
    if (this.publishedEndSequence !== null &&
        this.stats.advances < 5 &&
        [...this.tracks.values()]
          .filter(t => t.kind !== 'subtitles')
          .some(t => (t.publisher?.publishedEndSequence ?? -Infinity) <
            this.publishedEndSequence - 1)) return;
    // Subtitle decision: a ready subtitle track has been proven
    // valid or broken, so it can be included or omitted now. A
    // not-ready one may only have hit a transient copy timeout or a
    // slow first playlist fetch; because no second master will ever
    // add it, give it a short bounded window to prove itself. The
    // bound means a missing/broken subtitle playlist delays the
    // master by at most subtitleDecisionMs, never indefinitely.
    const unprovenSubtitles = [...this.tracks.values()]
      .filter(t => t.kind === 'subtitles' && !t.ready);
    if (unprovenSubtitles.length && this.subtitleDecisionMs > 0) {
      const now = this.now();
      this.masterDecisionStartedAt ??= now;
      if (now - this.masterDecisionStartedAt < this.subtitleDecisionMs) return;
    }
    const resolve = sourceUrl => {
      const key = this.tracks.get(sourceUrl).key;
      return this.storage.playlistUrl ? this.storage.playlistUrl(key)
        : this.storage.publicUrl(key);
    };
    const perceptualDuplicates = await this.perceptualDuplicateAudio()
      .catch(() => new Set());
    const master = renderMaster(
      this.buildMaster(perceptualDuplicates), resolve, resolve);
    this.masterPublication = this.storage.publish(`${this.baseKey}/master.m3u8`, master)
      .then(() => {
        this.masterPublished = true;
        this.masterPublishedAt = this.now();
        this.masterError = null;
      })
      .catch(error => {
        this.masterError = error;
        // The sole publication must succeed before the session may
        // report ready, so its failure propagates to the poll loop,
        // which backs off and retries the first write. Once a write
        // has succeeded, masterPublished makes every later call a
        // no-op: exactly one successful master write per session.
        throw error;
      })
      .finally(() => { this.masterPublication = null; });
    await this.masterPublication;
  }

  // Backwards-compatible name for existing callers/tests.
  async publishMasterIfDue() {
    return this.publishMasterOnce();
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
  // so no later poll cycle can recreate an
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
    // Let background retention deletes and the sole master write settle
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
