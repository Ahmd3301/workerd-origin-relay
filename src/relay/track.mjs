import { SegmentWindow, renderMedia } from '../hls/window.mjs';

// Storage operations are supplied by the caller. A playlist is published only
// after every object it references has been copied successfully.
export class TrackPublisher {
  constructor({ capacity, playlistKey, storage, now = Date.now }) {
    this.window = new SegmentWindow(capacity);
    this.playlistKey = playlistKey;
    this.storage = storage;
    this.now = now;
    this.lastSource = null;
    this.generation = 0;
    this.pendingDeletes = [];
    this.targetDuration = null;
    this.maps = new Map();
  }

  async update(media) {
    if (!media.segments.length) return false;
    let incoming = media.segments;
    let generation = this.generation;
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
        generation++;
        discontinuity = true;
        incoming = incoming.slice(-1);
      }
    }
    if (!incoming.length) return false;

    const next = new SegmentWindow(this.window.capacity);
    next.segments = this.window.segments.map(s => ({ ...s }));
    next.nextSequence = this.window.nextSequence;
    next.discontinuitySequence = this.window.discontinuitySequence;
    const removed = [];
    for (const source of incoming) {
      const prefix = this.playlistKey.replace(/\.m3u8$/, '');
      const extension = new URL(source.uri).pathname.match(/\.(ts|m4s|mp4|aac|mp3|webm)$/i)?.[0].toLowerCase() ?? '.bin';
      const key = `${prefix}/g${generation}/s${source.sequence}${extension}`;
      const uri = await this.storage.copy(source.uri, key);
      let map = null;
      if (source.map) {
        if (!this.maps.has(source.map)) {
          const mapUri = await this.storage.copy(source.map, `${prefix}/init-${this.maps.size}.mp4`);
          this.maps.set(source.map, mapUri);
        }
        map = this.maps.get(source.map);
      }
      removed.push(...next.append({ ...source, uri, map, objectKey: key,
        discontinuity: source.discontinuity || discontinuity }));
      discontinuity = false;
    }
    const body = renderMedia(next, { targetDuration: media.targetDuration });
    await this.storage.publish(this.playlistKey, body);
    this.window = next;
    this.generation = generation;
    this.lastSource = incoming.at(-1);
    this.targetDuration = media.targetDuration;
    const retentionMs = 1000 * (Math.max(media.targetDuration, ...next.segments.map(s => s.duration)) * next.capacity + media.targetDuration);
    for (const segment of removed) this.pendingDeletes.push({ key: segment.objectKey, after: this.now() + retentionMs });
    return true;
  }

  async collect() {
    const remaining = [];
    for (const item of this.pendingDeletes) {
      if (item.after > this.now()) remaining.push(item);
      else {
        try { await this.storage.remove(item.key); }
        catch { remaining.push(item); }
      }
    }
    this.pendingDeletes = remaining;
  }
}
