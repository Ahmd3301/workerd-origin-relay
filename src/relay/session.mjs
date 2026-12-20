import { parseMaster, parseMedia } from '../hls/playlist.mjs';
import { renderMaster } from '../hls/window.mjs';
import { TrackPublisher } from './track.mjs';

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
      track.publisher = new TrackPublisher({ capacity, playlistKey: track.key, storage: this.storage, now: this.now });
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
    const timed = parsed.every(({ media }) =>
      media.segments.at(-1).startTime !== null && media.segments[0].startTime !== null);

    let selections;
    if (timed) {
      const commonEnd = Math.min(...parsed.map(({ media }) =>
        media.segments.at(-1).startTime + media.segments.at(-1).duration));
      const commonStart = commonEnd - capacity * refDuration;
      // A source restart moves segment times backwards; re-anchor the
      // shared timeline instead of emitting negative sequences.
      if (this.timelineOrigin !== null && commonEnd < this.timelineOrigin) {
        this.timelineOrigin = null;
        this.timelineAnchorMs = null;
      }
      // Half a segment of tolerance keeps a rendition whose segments
      // start a few tens of milliseconds after the video (the true PTS
      // skew) at the same segment count, while still excluding a
      // rendition that is a whole segment ahead.
      const tolerance = refDuration / 2;
      selections = parsed.map(({ media }) => media.segments.filter(segment =>
        segment.startTime >= commonStart - tolerance &&
        segment.startTime + segment.duration <= commonEnd + tolerance));
      if (selections.some(selected => !selected.length)) return false;
      if (this.timelineOrigin === null) {
        this.timelineOrigin = Math.min(...selections.map(selected => selected[0].startTime));
        this.timelineDuration = refDuration;
        this.timelineAnchorMs = this.now() - (commonEnd - this.timelineOrigin) * 1000;
      }
      selections = selections.map(selected => selected.map(segment => ({
        ...segment,
        sequence: Math.round((segment.startTime - this.timelineOrigin) / this.timelineDuration),
        programDateTime: segment.programDateTime ??
          new Date(this.timelineAnchorMs + (segment.startTime - this.timelineOrigin) * 1000).toISOString(),
      })));
    } else {
      // No segment timestamps anywhere: the origin media sequences are
      // the shared timeline. Preserve them instead of renumbering each
      // track from its own arrival, and cut every window to the same
      // sequence range.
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
    }

    const prepared = await Promise.all(parsed.map(({ track, media }, index) => {
      const selected = selections[index];
      const firstIndex = media.segments.findIndex(s => s.uri === selected[0].uri);
      const discontinuitySequence = media.discontinuitySequence +
        media.segments.slice(0, Math.max(0, firstIndex)).filter(s => s.discontinuity).length;
      return track.publisher.prepare(media, selected,
        { discontinuitySequence, start: media.start });
    }));
    const changed = prepared.some(item => item.changed);
    if (changed) {
      await Promise.all(prepared.map((item, index) =>
        parsed[index].track.publisher.storage.publish(parsed[index].track.key, item.body)));
      prepared.forEach((item, index) => parsed[index].track.publisher.commit(item));
      for (const { track } of parsed) track.ready = true;
    }
    for (const { track } of parsed) await track.publisher.collect();
    await this.publishMasterIfDue();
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

  async collect() {
    for (const track of this.tracks.values()) await track.publisher?.collect();
  }
}
