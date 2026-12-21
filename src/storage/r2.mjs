import { PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { inspectSegment } from '../hls/inspect.mjs';

// The caller supplies the object-store client and the source reader.
export class R2Storage {
  constructor({ client, bucket, publicBase, readSource, usage, countAttempts = true,
    playlistStore = null, playlistBase = null, streamId = null }) {
    this.client = client;
    this.bucket = bucket;
    this.publicBase = new URL(publicBase.endsWith('/') ? publicBase : publicBase + '/');
    this.readSource = readSource;
    this.usage = usage;
    this.countAttempts = countAttempts;
    // Optional in-memory playlist serving: when a store is supplied,
    // track playlists are kept in memory (served by the relay) instead
    // of a PutObject per segment per track. Playlist Puts were ~half
    // of all Class A operations (310 of 681 in 5 minutes in the field
    // report). The production path does not use this: master, track
    // playlists and segments are all published to R2 behind the CDN
    // domain, and the tunnel is control-only.
    this.playlistStore = playlistStore;
    this.playlistBase = playlistBase ? String(playlistBase).replace(/\/+$/, '') : null;
    this.streamId = streamId;
  }

  // Thin usage hook: one logical op here; real HTTP attempts (including
  // SDK retries) are counted by middleware after the retry layer when
  // countAttempts is false. Never throws into the storage path.
  async send(command, kind = 'other') {
    try {
      this.usage?.r2Logical(this.streamId);
      if (this.countAttempts) this.usage?.r2Attempt(command?.constructor?.name?.replace(/Command$/, '') || 'Unknown', kind, this.streamId);
    } catch { /* monitoring must never break storage */ }
    const run = () => this.client.send(command);
    return this.usage?.withR2Kind ? this.usage.withR2Kind(kind, run, this.streamId) : run();
  }

  // URL a player should fetch a track playlist from: the relay's
  // in-memory endpoint when memory serving is on, else the R2 object.
  playlistUrl(key) {
    if (this.playlistStore && this.playlistBase && !key.endsWith('/master.m3u8')) {
      return `${this.playlistBase}/hls-playlist/${key.split('/').map(encodeURIComponent).join('/')}`;
    }
    return this.publicUrl(key);
  }

  publicUrl(key) {
    return new URL(key.split('/').map(encodeURIComponent).join('/'), this.publicBase).href;
  }

  async copy(source, key) {
    const { body, length, contentType } = await this.readSource(source);
    if (!Number.isSafeInteger(length) || length < 0) throw new Error('Source length is required');
    await this.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentLength: length,
      ContentType: contentType || 'application/octet-stream',
      // Segments are immutable and uniquely named, but they are
      // deleted from R2 after the retention period (~4.5 minutes of
      // life). A 3-hour edge TTL outlived the object by far and
      // masked deletions unpredictably (EXPIRED/404 in the field
      // report); 600s covers the object's whole life plus margin.
      CacheControl: 'public, max-age=600',
    }), 'segment');
    // Byte count lets the engine measure real segment bitrates and
    // correct the master's BANDWIDTH/CODECS instead of copying the
    // origin's understated declarations.
    // Media inspection for the manifest: duplicate-audio fingerprint
    // and real frame count, measured from the copied bytes. Never
    // throws into the copy path; non-TS media simply has none.
    let inspect = null;
    try { inspect = Buffer.isBuffer(body) ? inspectSegment(body) : null; } catch { inspect = null; }
    // Retain a bounded audio-only sample so the session can run the
    // perceptual duplicate check before the sole master is written.
    if (inspect?.audioFingerprint && !inspect.videoFrames &&
        Buffer.isBuffer(body) && body.length <= 512 * 1024)
      inspect.audioSample = body;
    return { uri: this.publicUrl(key), bytes: length, inspect };
  }

  async publish(key, text) {
    const master = key.endsWith('/master.m3u8');
    if (!master && this.playlistStore) {
      // Memory serving: no R2 operation at all for track playlists.
      this.playlistStore.set(key, { text, at: Date.now() });
      return;
    }
    await this.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: text,
      ContentType: 'application/vnd.apple.mpegurl',
      // Media playlists are rewritten every few seconds as the live
      // window advances. The settled domain rule caches them for
      // 2 seconds; the origin header now says the same instead of
      // no-store, which contradicted the edge behaviour (HIT/
      // EXPIRED/REVALIDATED on a no-store object, ~0.25s origin
      // round trip on every revalidation in the field report).
      // The master is written exactly once at the start of a session
      // and is immutable for the whole stream, so it carries the same
      // 3-hour TTL as the domain cache rule for master.m3u8. A restart
      // uses a new session prefix and therefore a new master URL, so
      // the long TTL can never serve a previous session's master.
      CacheControl: master ? 'public, max-age=10800' : 'public, max-age=2',
    }), master ? 'master' : 'playlist');
  }

  async remove(key) {
    await this.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), 'delete');
  }

  // Batched retention delete: one DeleteObjects request (one R2
  // Class A operation) for up to 1000 keys instead of one
  // DeleteObject per segment. Per-object errors throw so the caller
  // requeues the batch for the next collect.
  async removeMany(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      const result = await this.send(new DeleteObjectsCommand({
        Bucket: this.bucket,
        Delete: { Objects: batch.map(Key => ({ Key })), Quiet: true },
      }), 'delete');
      if (result?.Errors?.length) {
        throw new Error(`Batch delete failed for ${result.Errors.length} object(s)`);
      }
    }
  }

  // Delete every object under one prefix and return how many were
  // deleted. Used to remove a stopped HLS session completely (master,
  // track playlists, initialization maps, segments still inside their
  // retention), which per-segment retention deletes never reach.
  //
  // The prefix must name a non-root "directory": the session runtime
  // passes its unique hls-test/<uuid>/ prefix, and anything broader is
  // rejected so a caller bug cannot sweep the bucket. Listed keys are
  // re-checked against the prefix before deletion, pages are deleted as
  // they are listed (bounded memory, partial progress if a later page
  // fails), and a batch reporting per-object errors throws so the
  // caller can retry the sweep; already-deleted objects simply do not
  // list again.
  async removePrefix(prefix) {
    if (typeof prefix !== 'string' || prefix.length < 2 || !prefix.endsWith('/') ||
        prefix.startsWith('/') || prefix.includes('\\') ||
        prefix.split('/').includes('..')) {
      throw new Error('Invalid object prefix');
    }
    let deleted = 0;
    let token;
    for (let page = 0; page < 100; page++) {
      const listed = await this.send(new ListObjectsV2Command({
        Bucket: this.bucket, Prefix: prefix, ContinuationToken: token,
      }), 'list');
      const keys = (listed?.Contents ?? [])
        .map(object => object.Key)
        .filter(key => typeof key === 'string' && key.startsWith(prefix));
      if (keys.length) {
        const result = await this.send(new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true },
        }), 'delete');
        const errors = result?.Errors ?? [];
        deleted += keys.length - errors.length;
        if (errors.length) {
          throw new Error(`Prefix delete failed for ${errors.length} object(s)`);
        }
      }
      if (!listed?.IsTruncated) return deleted;
      token = listed.NextContinuationToken;
      if (!token) return deleted;
    }
    throw new Error('Prefix delete exceeded page limit');
  }
}
