import { PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';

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
}
