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

  async updateTrack(source, text) {
    const track = this.tracks.get(source);
    if (!track) throw new Error('Unknown track');
    const media = parseMedia(text, source);
    if (!track.publisher) {
      const capacity = this.capacity ?? Math.max(3, media.segments.length);
      track.publisher = new TrackPublisher({ capacity, playlistKey: track.key, storage: this.storage, now: this.now });
    }
    const changed = await track.publisher.update(media);
    await track.publisher.collect();
    if (changed) track.ready = true;
    await this.publishMasterIfDue();
    return changed;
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
