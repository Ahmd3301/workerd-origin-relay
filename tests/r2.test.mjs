import test from 'node:test';
import assert from 'node:assert/strict';
import { R2Storage } from '../src/storage/r2.mjs';

test('object storage writes media and playlists with distinct cache metadata', async () => {
  const calls = [];
  const client = { async send(command) { calls.push(command); } };
  const storage = new R2Storage({
    client, bucket: 'test-bucket', publicBase: 'https://cdn.test',
    async readSource() { return { body: Buffer.from('abc'), length: 3, contentType: 'video/mp2t' }; },
  });
  assert.deepEqual(await storage.copy('https://source.test/a.ts', 'session/a.ts'),
    { uri: 'https://cdn.test/session/a.ts', bytes: 3 });
  await storage.publish('session/track.m3u8', '#EXTM3U');
  await storage.publish('session/master.m3u8', '#EXTM3U');
  await storage.remove('session/a.ts');
  assert.equal(calls[0].input.ContentLength, 3);
  assert.equal(calls[0].input.CacheControl, 'public, max-age=600');
  // A media playlist is rewritten as the live window advances; any shared
  // cache storing it freezes MEDIA-SEQUENCE for the player.
  assert.equal(calls[1].input.CacheControl, 'no-store');
  // The master is written once per session and immutable: 3h TTL.
  assert.equal(calls[2].input.CacheControl, 'public, max-age=10800');
  assert.equal(calls[3].input.Key, 'session/a.ts');
});

test('missing source length prevents an incomplete upload', async () => {
  let sent = false;
  const storage = new R2Storage({
    client: { async send() { sent = true; } }, bucket: 'test', publicBase: 'https://cdn.test',
    async readSource() { return { body: Buffer.from('abc') }; },
  });
  await assert.rejects(storage.copy('https://source.test/a', 'a'), /length/);
  assert.equal(sent, false);
});
