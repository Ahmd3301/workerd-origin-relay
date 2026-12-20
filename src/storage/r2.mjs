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
      CacheControl: master ? 'public, max-age=10800' : 'public, max-age=0, s-maxage=3, must-revalidate',
    }));
  }

  async remove(key) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
