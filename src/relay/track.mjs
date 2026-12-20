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
    this.copied = new Map();
  }

  async copySegment(source, generation) {
    const cached = this.copied.get(source.uri);
    if (cached) return cached;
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
    const copied = { uri, map, objectKey: key };
    this.copied.set(source.uri, copied);
    return copied;
  }

  // Build the next window from an explicitly selected, already aligned
  // segment list without publishing or committing anything. The session
  // prepares every track first and only then publishes all playlists, so
  // no rendition can advance a segment ahead of the others.
  async prepare(media, selected, { discontinuitySequence = 0, start = null } = {}) {
    let generation = this.generation;
    if (this.lastSource && selected.length &&
        selected.at(-1).sequence < this.lastSource.sequence) generation++;
    const next = new SegmentWindow(this.window.capacity);
    next.discontinuitySequence = discontinuitySequence;
    next.start = start;
    for (const source of selected) {
      const copied = await this.copySegment(source, generation);
      next.append({ ...source, ...copied, sourceUri: source.uri });
    }
    const selectedKeys = new Set(next.segments.map(s => s.objectKey));
    const removed = this.window.segments.filter(s => !selectedKeys.has(s.objectKey));
    const body = renderMedia(next, { targetDuration: media.targetDuration, start });
    const changed = body !== this.lastBody;
    return { media, selected, next, removed, body, generation, changed };
  }

  commit(prepared) {
    this.window = prepared.next;
    this.generation = prepared.generation;
    this.lastSource = prepared.selected.at(-1) ?? this.lastSource;
    this.targetDuration = prepared.media.targetDuration;
    this.lastBody = prepared.body;
    const retentionMs = 1000 * (Math.max(prepared.media.targetDuration,
      ...prepared.next.segments.map(s => s.duration)) * prepared.next.capacity +
      prepared.media.targetDuration);
    for (const segment of prepared.removed) {
      if (segment.objectKey) {
        this.pendingDeletes.push({ key: segment.objectKey, after: this.now() + retentionMs });
      }
    }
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
      removed.push(...next.append({ ...source, sequence: undefined, uri, map, objectKey: key, sourceUri: source.uri,
        discontinuity: source.discontinuity || discontinuity }));
      discontinuity = false;
    }
    const body = renderMedia(next, { targetDuration: media.targetDuration, start: media.start });
    await this.storage.publish(this.playlistKey, body);
    this.lastBody = body;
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
