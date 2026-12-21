import { PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

// The caller supplies the object-store client and the source reader.
export class R2Storage {
  constructor({ client, bucket, publicBase, readSource, usage, countAttempts = true,
    playlistStore = null, playlistBase = null }) {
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
    // report); segments stay in R2 and the master is still Put every
    // republish interval as the session heartbeat/health proof.
    this.playlistStore = playlistStore;
    this.playlistBase = playlistBase ? String(playlistBase).replace(/\/+$/, '') : null;
  }

  // Thin usage hook: one logical op here; real HTTP attempts (including
  // SDK retries) are counted by middleware after the retry layer when
  // countAttempts is false. Never throws into the storage path.
  async send(command, kind = 'other') {
    try {
      this.usage?.r2Logical();
      if (this.countAttempts) this.usage?.r2Attempt(command?.constructor?.name?.replace(/Command$/, '') || 'Unknown', kind);
    } catch { /* monitoring must never break storage */ }
    const run = () => this.client.send(command);
    return this.usage?.withR2Kind ? this.usage.withR2Kind(kind, run) : run();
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
    return { uri: this.publicUrl(key), bytes: length };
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
      // Media playlists are rewritten every few seconds as the live window
      // advances, so they must never be stored by a shared cache: a cached
      // copy freezes MEDIA-SEQUENCE for the player while the segments it
      // references are deleted from storage. The master is immutable for
      // the life of a session and may be cached. Note that a CDN cache rule
      // with an edge-TTL override ignores these headers entirely; the rule
      // for the public host must bypass or respect origin for *.m3u8
      // (see docs/hls.md).
      // The master is no longer immutable: subtitle renditions are
      // added/withheld as their validity is proven and BANDWIDTH is
      // corrected from measurements, so a 3-hour TTL would keep
      // serving the first (possibly subtitle-poisoned) copy. 10s
      // still absorbs viewer-start bursts while letting a corrected
      // BANDWIDTH reach new joiners quickly.
      CacheControl: master ? 'public, max-age=10' : 'no-store',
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
