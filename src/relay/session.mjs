import { parseMaster, parseMedia } from '../hls/playlist.mjs';
import { renderMaster } from '../hls/window.mjs';
import { TrackPublisher } from './track.mjs';

// A session operates on playlist text and an injected storage adapter.
// Network transport and scheduling are deliberately supplied by its caller.
export class PlaylistSession {
  constructor({ baseKey, storage, capacity, now = Date.now }) {
    this.baseKey = baseKey;
    this.storage = storage;
    this.capacity = capacity;
    this.now = now;
    this.tracks = new Map();
    this.master = null;
    this.masterPublished = false;
    this.masterPublication = null;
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
    if (!this.masterPublished && [...this.tracks.values()].every(t => t.ready)) {
      if (!this.masterPublication) {
        const resolve = sourceUrl => this.storage.publicUrl(this.tracks.get(sourceUrl).key);
        const master = renderMaster(this.master, resolve, resolve);
        this.masterPublication = this.storage.publish(`${this.baseKey}/master.m3u8`, master)
          .then(() => { this.masterPublished = true; })
          .finally(() => { this.masterPublication = null; });
      }
      await this.masterPublication;
    }
    return changed;
  }

  async collect() {
    for (const track of this.tracks.values()) await track.publisher?.collect();
  }
}
