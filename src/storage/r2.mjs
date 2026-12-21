import { PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

// The caller supplies the object-store client and the source reader.
export class R2Storage {
  constructor({ client, bucket, publicBase, readSource, usage, countAttempts = true }) {
    this.client = client;
    this.bucket = bucket;
    this.publicBase = new URL(publicBase.endsWith('/') ? publicBase : publicBase + '/');
    this.readSource = readSource;
    this.usage = usage;
    this.countAttempts = countAttempts;
  }

  // Thin usage hook: one logical op here; real HTTP attempts (including
  // SDK retries) are counted by middleware after the retry layer when
  // countAttempts is false. Never throws into the storage path.
  async send(command) {
    try {
      this.usage?.r2Logical();
      if (this.countAttempts) this.usage?.r2Attempt(command?.constructor?.name?.replace(/Command$/, '') || 'Unknown');
    } catch { /* monitoring must never break storage */ }
    return this.client.send(command);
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
    }));
    // Byte count lets the engine measure real segment bitrates and
    // correct the master's BANDWIDTH/CODECS instead of copying the
    // origin's understated declarations.
    return { uri: this.publicUrl(key), bytes: length };
  }

  async publish(key, text) {
    const master = key.endsWith('/master.m3u8');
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
    }));
  }

  async remove(key) {
    await this.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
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
      }));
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
      }));
      const keys = (listed?.Contents ?? [])
        .map(object => object.Key)
        .filter(key => typeof key === 'string' && key.startsWith(prefix));
      if (keys.length) {
        const result = await this.send(new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true },
        }));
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
