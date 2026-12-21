import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';

// Ahmed's order (2026-12-21): the master is written once at the
// start and never rewritten during the stream. BANDWIDTH drift,
// structural changes and the passage of time must not rewrite it.
const MASTER = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,AUDIO="a"\nvideo.m3u8';

function mediaBody(name, first) {
  return ['#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${first}`,
    `#EXTINF:3.84,\n${name}-${first}.m4s`,
    `#EXTINF:3.84,\n${name}-${first + 1}.m4s`].join('\n');
}

test('master: written exactly once despite bandwidth drift over 5 minutes', async () => {
  let now = 0;
  const objects = new Map();
  let masterPuts = 0;
  const storage = {
    objects,
    publicUrl(key) { return 'https://cdn.test/' + key; },
    playlistUrl(key) { return this.publicUrl(key); },
    async copy(uri, key) { objects.set(key, uri); return { uri: this.publicUrl(key), bytes: 100000 }; },
    async publish(key, body) {
      if (key.endsWith('/master.m3u8')) masterPuts++;
      objects.set(key, body);
    },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { for (const k of keys) objects.delete(k); },
  };
  const session = new PlaylistSession({
    baseKey: 'hls-test/aaa', capacity: 2, storage, now: () => now,
  });
  const tracks = session.discover(MASTER, 'https://example.test/master.m3u8');
  for (const first of [10, 11, 12, 13, 14, 15]) {
    await session.updateTrack(tracks[0], mediaBody('video', first));
    await session.updateTrack(tracks[1], mediaBody('audio', first));
  }
  await session.publishMasterIfDue();
  assert.equal(masterPuts, 1, 'first master published once');
  assert.match(objects.get('hls-test/aaa/master.m3u8'),
    /https:\/\/cdn\.test\/hls-test\/aaa\/track-0\.m3u8/);

  // Simulate measured-bandwidth drift every 10s for 5 minutes.
  const video = [...session.tracks.values()].find(t => t.kind !== 'audio' && t.kind !== 'subtitles')
    || tracks[0];
  for (let step = 1; step <= 30; step++) {
    now = step * 10000;
    const pub = video.publisher || video;
    for (let i = 0; i < 20; i++) {
      pub.bitrateSamples.set(`drift-${step}-${i}`, 2000000 + step * 137000 + i * 1000);
    }
    await session.publishMasterIfDue();
  }
  assert.equal(masterPuts, 1, `master puts in 5min: ${masterPuts} (was 31, then ~6)`);
});
