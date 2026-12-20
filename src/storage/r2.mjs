import { PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

// The caller supplies the object-store client and the source reader.
export class R2Storage {
  constructor({ client, bucket, publicBase, readSource }) {
    this.client = client;
    this.bucket = bucket;
    this.publicBase = new URL(publicBase.endsWith('/') ? publicBase : publicBase + '/');
    this.readSource = readSource;
  }

  publicUrl(key) {
    return new URL(key.split('/').map(encodeURIComponent).join('/'), this.publicBase).href;
  }

  async copy(source, key) {
    const { body, length, contentType } = await this.readSource(source);
    if (!Number.isSafeInteger(length) || length < 0) throw new Error('Source length is required');
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentLength: length,
      ContentType: contentType || 'application/octet-stream',
      CacheControl: 'public, max-age=10800',
    }));
    return this.publicUrl(key);
  }

  async publish(key, text) {
    const master = key.endsWith('/master.m3u8');
    await this.client.send(new PutObjectCommand({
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
      CacheControl: master ? 'public, max-age=10800' : 'no-store',
    }));
  }

  async remove(key) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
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
      const listed = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket, Prefix: prefix, ContinuationToken: token,
      }));
      const keys = (listed?.Contents ?? [])
        .map(object => object.Key)
        .filter(key => typeof key === 'string' && key.startsWith(prefix));
      if (keys.length) {
        const result = await this.client.send(new DeleteObjectsCommand({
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
