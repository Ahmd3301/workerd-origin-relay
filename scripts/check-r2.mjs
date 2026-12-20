import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';

const { R2_ACCOUNT_ID: account, R2_BUCKET: bucket, R2_PUBLIC_BASE: base } = process.env;
if (!account || !bucket || !base) {
  console.error('R2 account, bucket and public domain are required');
  process.exit(1);
}
const client = new S3Client({ region: 'auto', endpoint: `https://${account}.r2.cloudflarestorage.com` });
const key = `hls-test/connection-${randomUUID()}.txt`;
let uploaded = false;
try {
  await client.send(new PutObjectCommand({
    Bucket: bucket, Key: key, Body: 'R2 connection test', ContentType: 'text/plain', CacheControl: 'no-store',
  }), { abortSignal: AbortSignal.timeout(15000) });
  uploaded = true;
  console.log('R2 upload: OK');
  const url = new URL(key, base.endsWith('/') ? base : base + '/');
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const body = await response.text();
  if (!response.ok || body !== 'R2 connection test') throw new Error('Public domain did not return the test object');
  console.log('Public domain: OK');
} catch (error) {
  console.error('R2 connection test failed:', error.name);
  process.exitCode = 1;
} finally {
  if (uploaded) {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: AbortSignal.timeout(15000) });
      console.log('Test object removed');
    } catch {
      console.error('Test object cleanup failed:', key);
      process.exitCode = 1;
    }
  }
  client.destroy();
}
