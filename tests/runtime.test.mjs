import test from 'node:test';
import assert from 'node:assert/strict';
import { createR2Session } from '../src/runtime/r2-session.mjs';

test('R2 runtime requires storage settings', () => {
  assert.throws(() => createR2Session({}), /required/);
});

test('R2 runtime creates a unique public session URL', () => {
  const options = { accountId: 'example', bucket: 'test', publicBase: 'https://cdn.example.test',
    client: { async send() {} } };
  const a = createR2Session(options);
  const b = createR2Session(options);
  assert.match(a.masterUrl, /^https:\/\/cdn\.example\.test\/hls-test\//);
  assert.notEqual(a.masterUrl, b.masterUrl);
  a.close();
  b.close();
});

test('R2 runtime forwards caller headers to playlists and segments', async () => {
  const seen = [];
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow.m3u8\n';
  const media = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:4,\nseg1.ts\n';
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), origin: init.headers?.get?.('origin') ?? init.headers?.origin });
    if (String(url).endsWith('master.m3u8')) return new Response(master);
    if (String(url).endsWith('low.m3u8')) return new Response(media);
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-length': '3' } });
  };
  const controller = new AbortController();
  const runtime = createR2Session({
    accountId: 'example', bucket: 'test', publicBase: 'https://cdn.example.test',
    client: { async send() {} }, signal: controller.signal, fetchImpl,
    headers: new Headers({ origin: 'https://player.example.test', referer: 'https://player.example.test/' }),
  });
  await runtime.run('https://cdn.example.test/master.m3u8', {
    onCycle() { if (runtime.session.masterPublished) controller.abort(); },
  });
  assert.equal(runtime.session.masterPublished, true);
  assert.ok(seen.length >= 3);
  assert.ok(seen.every((entry) => entry.origin === 'https://player.example.test'));
  runtime.close();
});
