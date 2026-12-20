import { SegmentWindow, renderMedia } from '../hls/window.mjs';

// Bounded-concurrency runner shared across every track of a session, so
// segment copies use the runner's full bandwidth in parallel without an
// unbounded burst of downloads/uploads (each copy may buffer in memory
// when the origin sends no content-length).
export function createLimiter(limit = 8) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < limit && queue.length) {
      active++;
      const { task, resolve, reject } = queue.shift();
      Promise.resolve().then(task).then(resolve, reject)
        .finally(() => { active--; pump(); });
    }
  };
  return task => new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); pump(); });
}

// Storage operations are supplied by the caller. A playlist is published only
// after every object it references has been copied successfully.
export class TrackPublisher {
  constructor({ capacity, playlistKey, storage, now = Date.now, limiter = createLimiter() }) {
    this.limiter = limiter;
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
    this.copying = new Map();
    this.mapCopying = new Map();
  }

  async copySegment(source, generation) {
    const cached = this.copied.get(source.uri);
    if (cached) return cached;
    if (this.copying.has(source.uri)) return this.copying.get(source.uri);
    const task = this.limiter(async () => {
      const prefix = this.playlistKey.replace(/\.m3u8$/, '');
      const extension = new URL(source.uri).pathname.match(/\.(ts|m4s|mp4|aac|mp3|webm)$/i)?.[0].toLowerCase() ?? '.bin';
      const key = `${prefix}/g${generation}/s${source.sequence}${extension}`;
      const [uri, map] = await Promise.all([
        this.storage.copy(source.uri, key),
        source.map ? this.copyMap(source.map, prefix) : null,
      ]);
      const copied = { uri, map, objectKey: key };
      this.copied.set(source.uri, copied);
      return copied;
    }).finally(() => this.copying.delete(source.uri));
    this.copying.set(source.uri, task);
    return task;
  }

  async copyMap(mapUri, prefix) {
    if (this.maps.has(mapUri)) return this.maps.get(mapUri);
    if (!this.mapCopying.has(mapUri)) {
      const index = this.maps.size + this.mapCopying.size;
      this.mapCopying.set(mapUri,
        this.storage.copy(mapUri, `${prefix}/init-${index}.mp4`)
          .then(uri => { this.maps.set(mapUri, uri); return uri; })
          .finally(() => this.mapCopying.delete(mapUri)));
    }
    return this.mapCopying.get(mapUri);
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
    const copiedAll = await Promise.all(selected.map(source => this.copySegment(source, generation)));
    selected.forEach((source, i) => next.append({ ...source, ...copiedAll[i], sourceUri: source.uri }));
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
    await Promise.all(incoming.map(source => this.copySegment(source, generation)));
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
    this.generation = generation;
    this.lastSource = incoming.at(-1);
    this.targetDuration = media.targetDuration;
    const retentionMs = 1000 * (Math.max(media.targetDuration, ...next.segments.map(s => s.duration)) * next.capacity + media.targetDuration);
    for (const segment of removed) this.pendingDeletes.push({ key: segment.objectKey, after: this.now() + retentionMs });
    return true;
  }

  async collect() {
    const due = this.pendingDeletes.filter(item => item.after <= this.now());
    this.pendingDeletes = this.pendingDeletes.filter(item => item.after > this.now());
    const results = await Promise.allSettled(due.map(item => this.storage.remove(item.key)));
    results.forEach((result, i) => { if (result.status === 'rejected') this.pendingDeletes.push(due[i]); });
  }
}
