import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { parseMedia } from '../src/hls/playlist.mjs';

// Live Aa test, 2026-12-23: sequence identity stayed perfect for
// 30 minutes, but after a ~32s stall and a +8/+9 catch-up jump the
// published PROGRAM-DATE-TIME became 1884-09-03 on every track and
// stayed there ~24 minutes; one track later returned to 2026,
// leaving a 142-year PDT spread between renditions. A source date
// that far from the wall clock must never be published verbatim:
// the session's generated wall-clock grid replaces it. A source
// date that agrees with the grid is preserved exactly.

function fakeStorage() {
  const objects = new Map();
  return {
    objects,
    publicUrl: key => `https://cdn.example/${key}`,
    async copy(source) { return { uri: source, bytes: 1000 }; },
    async publish(key, body) { objects.set(key, body); },
    async remove(key) { objects.delete(key); },
  };
}

async function run(pdtForIndex) {
  const storage = fakeStorage();
  const nowMs = Date.parse('2026-12-23T03:47:30.000Z');
  const session = new PlaylistSession({
    baseKey: 'pdt', capacity: 7, storage, now: () => nowMs,
  });
  const tracks = session.discover(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const base = 133000000000000000n;
  const playlist = firstIndex => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4',
    `#EXT-X-MEDIA-SEQUENCE:${500 + firstIndex}`,
    ...Array.from({ length: 8 }, (_, i) => {
      const index = firstIndex + i;
      const name = `${base + BigInt(index) * 38400000n}.ts`;
      return `#EXT-X-PROGRAM-DATE-TIME:${pdtForIndex(index)}\n#EXTINF:3.84,\n${name}`;
    }),
  ].join('\n');
  const byName = Object.fromEntries(tracks.map(t => [t.split('/').at(-1), t]));
  for (let cycle = 0; cycle < 3; cycle++) {
    await session.updateAll([
      [byName['video.m3u8'], playlist(cycle)],
      [byName['audio.m3u8'], playlist(cycle)],
    ]);
  }
  const bodies = [...storage.objects.entries()]
    .filter(([key]) => key.includes('/track-'))
    .map(([, body]) => body);
  assert.equal(bodies.length, 2);
  return { bodies, nowMs };
}

test('insane source PDT (1884) is replaced by the wall-clock grid', async () => {
  const start = Date.parse('1884-09-03T20:38:11.252Z');
  const { bodies, nowMs } = await run(
    index => new Date(start + index * 3840).toISOString());
  for (const body of bodies) {
    assert.ok(!body.includes('1884'), '1884 PDT must not be published');
    for (const segment of parseMedia(body, 'https://cdn.example/').segments) {
      const pdt = Date.parse(segment.programDateTime);
      assert.ok(Math.abs(pdt - nowMs) < 120000,
        `published PDT ${segment.programDateTime} must stay near wall clock`);
    }
  }
  // Renditions agree with each other, not 142 years apart.
  const firsts = bodies.map(body =>
    Date.parse(parseMedia(body, 'https://cdn.example/').segments[0].programDateTime));
  assert.ok(Math.abs(firsts[0] - firsts[1]) < 5000);
});

test('sane source PDT that agrees with the grid is preserved', async () => {
  const start = Date.parse('2026-12-23T03:47:00.000Z');
  const { bodies } = await run(
    index => new Date(start + index * 3840).toISOString());
  for (const body of bodies) {
    const segments = parseMedia(body, 'https://cdn.example/').segments;
    assert.ok(segments.every(segment =>
      segment.programDateTime.startsWith('2026-12-23T03:47:')));
  }
});
