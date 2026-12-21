import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';

// Bbz (2026-12-21): CMAF VOD, qualities and audio counted from the
// source master itself. Playlists published EXT-X-MAP:URI="[object
// Object]" because copyMap() took storage.copy()'s {uri,bytes}
// result as a string, so no player could fetch the init segment.
const QUALITIES = [[640,360],[854,480],[960,540],[1280,720],[1920,1080]];
const AUDIOS = ['ara','und1','und2','und3'];
const WINDOW = 30, DUR = 2, COUNT = 3273;

const master = ['#EXTM3U',
  ...AUDIOS.map((a,i) => `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${a}",LANGUAGE="${i?'und':'ara'}",DEFAULT=${i?'NO':'YES'},URI="${a}.m3u8"`),
  ...QUALITIES.flatMap(([w,h],i) => [
    `#EXT-X-STREAM-INF:BANDWIDTH=${(i+2)*1000000},RESOLUTION=${w}x${h},CODECS="avc1.640028,mp4a.40.2",AUDIO="audio"`,
    `v${h}.m3u8`]),
].join('\n') + '\n';

function media(name, ext) {
  const lines = ['#EXTM3U','#EXT-X-TARGETDURATION:2','#EXT-X-MEDIA-SEQUENCE:0',
    `#EXT-X-MAP:URI="${name}/init.mp4"`];
  for (let i=0;i<COUNT;i++) lines.push(`#EXTINF:${DUR},`,`https://origin.example/vod/${name}/seg-${i}.${ext}`);
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n')+'\n';
}

test('CMAF map URI is a real string; counts derived from source', async () => {
  const objects = new Map();
  const storage = {
    objects,
    publicUrl: k => `https://cdn.example/${k}`,
    playlistUrl(k) { return this.publicUrl(k); },
    async copy(source, key) { objects.set(key, source); return { uri: this.publicUrl(key), bytes: 100000 }; },
    async publish(key, body) { objects.set(key, body); },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { for (const k of keys) objects.delete(k); },
  };
  const nowRef = { now: 1_700_000_000_000 };
  const session = new PlaylistSession({ baseKey:'hls-test/bbz', storage,
    capacity: WINDOW, now: () => nowRef.now, virtualLive: true, virtualStartMs: nowRef.now });
  const urls = session.discover(master, 'https://origin.example/vod/master.m3u8');
  const trackCount = QUALITIES.length + AUDIOS.length;
  assert.equal(urls.length, trackCount);
  assert.equal(session.qualityCount, QUALITIES.length);
  assert.equal(session.audioCount, AUDIOS.length);
  assert.equal(session.copyLimiter.getLimit(), Math.min(32, Math.max(8, trackCount*2)));

  const entries = [
    ...QUALITIES.map(([,h]) => [`https://origin.example/vod/v${h}.m3u8`, media(`v${h}`,'cmfv')]),
    ...AUDIOS.map(a => [`https://origin.example/vod/${a}.m3u8`, media(a,'cmfa')]),
  ];
  assert.equal(await session.updateAll(entries), true);

  const publishedMaster = objects.get('hls-test/bbz/master.m3u8');
  assert.equal([...publishedMaster.matchAll(/EXT-X-STREAM-INF/g)].length, QUALITIES.length);
  assert.equal([...publishedMaster.matchAll(/TYPE=AUDIO/g)].length, AUDIOS.length);

  for (let t=0;t<trackCount;t++) {
    const body = objects.get(`hls-test/bbz/track-${t}.m3u8`);
    assert.ok(body, `track-${t} published`);
    assert.doesNotMatch(body, /\[object Object\]/);
    assert.match(body, new RegExp(`#EXT-X-MAP:URI="https://cdn\\.example/hls-test/bbz/track-${t}/init-0\\.mp4"`));
    assert.equal(body.split('\n').filter(l=>l.startsWith('https://')).length, WINDOW);
    assert.match(body, /MEDIA-SEQUENCE:0/);
  }
  // Source segment extension preserved, not forced to .bin
  assert.match(objects.get('hls-test/bbz/track-0.m3u8'), /\.cmfv/);
});
