// Smart-smoothing tests: origin batches (+2/+3 after a gap, measured
// live 2026-12-22) release one segment at a time; regular advances
// are never held; held segments are copied immediately and wait at
// most 0.9 segment periods; a large backlog catches up gradually.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession, pacedRelease } from '../src/relay/session.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000;
const stamp = t => String(Math.round(t * 1e7));
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);
const BASE = 'https://origin.example/live/master.m3u8';

test('pacedRelease: regular advance never held, any segment duration', () => {
  for (const refDuration of [2, 3.84, 6, 10]) {
    const r = pacedRelease({ publishedEnd: 50, candidateEnd: 51,
      nowMs: 1000, refDuration, state: null });
    assert.equal(r.releaseEnd, 51);
    assert.equal(r.paced, false);
  }
});

test('pacedRelease: batch +3 releases 1, then every 0.45 periods, max wait 0.9', () => {
  let state = null;
  let published = 50;
  const releases = [];
  let now = 0;
  for (let i = 0; i < 3; i++) {
    const r = pacedRelease({ publishedEnd: published, candidateEnd: 53,
      nowMs: now, refDuration: DUR, state });
    releases.push([now, r.releaseEnd]);
    published = r.releaseEnd;
    state = { heldEnd: r.heldEnd, nextReleaseAt: r.nextReleaseAt, intervalMs: r.intervalMs };
    now = r.nextReleaseAt ?? now;
  }
  assert.deepEqual(releases.map(([, end]) => end), [51, 52, 53]);
  assert.ok(releases[2][0] <= DUR * 900,
    `last held segment waited ${releases[2][0]}ms <= 0.9 periods`);
  assert.equal(state.heldEnd, null, 'pace state clears after drain');
});

test('pacedRelease: held segment not released before its time', () => {
  const first = pacedRelease({ publishedEnd: 50, candidateEnd: 52,
    nowMs: 0, refDuration: DUR, state: null });
  assert.equal(first.releaseEnd, 51);
  const early = pacedRelease({ publishedEnd: 51, candidateEnd: 52,
    nowMs: first.nextReleaseAt - 1, refDuration: DUR,
    state: { heldEnd: first.heldEnd, nextReleaseAt: first.nextReleaseAt } });
  assert.equal(early.releaseEnd, 51, 'held until release time');
  assert.ok(early.releaseInMs > 0);
  const due = pacedRelease({ publishedEnd: 51, candidateEnd: 52,
    nowMs: first.nextReleaseAt, refDuration: DUR,
    state: { heldEnd: first.heldEnd, nextReleaseAt: first.nextReleaseAt } });
  assert.equal(due.releaseEnd, 52);
  assert.equal(due.paced, false);
});

function master() {
  return ['#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a0",DEFAULT=YES,URI="audio0.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,CODECS="avc1.640020,mp4a.40.2",AUDIO="audio"',
    'v0.m3u8', ''].join('\n');
}
function mediaPlaylist(seq, segments) {
  return ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
    `#EXT-X-MEDIA-SEQUENCE:${seq}`,
    ...segments.flatMap(seg => [`#EXTINF:${DUR},`, seg])].join('\n') + '\n';
}
function entries(from) {
  return [
    ['https://origin.example/live/v0.m3u8', mediaPlaylist(from,
      range(from, 15).map(i => `https://origin.example/v0/${stamp(T0 + i * DUR)}.ts`))],
    ['https://origin.example/live/audio0.m3u8', mediaPlaylist(12 + from,
      range(from, 15).map(i => `https://origin.example/audio0/${stamp(T0 + i * DUR + 0.033)}.ts`))],
  ];
}
function fakeStorage() {
  const objects = new Map();
  const copies = [];
  return { objects, copies,
    publicUrl: key => `https://cdn.example/${key}`,
    async copy(source, key) {
      copies.push(source);
      objects.set(key, 'x');
      return { uri: this.publicUrl(key), bytes: 100000 };
    },
    async publish(key, text) { objects.set(key, text); },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { keys.forEach(key => objects.delete(key)); } };
}
const endSeqOf = (storage, track) => {
  const text = storage.objects.get(`hls-test/x/track-${track}.m3u8`);
  const seq = Number(text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)[1]);
  const count = text.split('\n').filter(l => l && !l.startsWith('#')).length;
  return seq + count - 1;
};

test('session: batch +3 paced, held segments copied immediately, then regular', async () => {
  let clock = 1_000_000;
  const storage = fakeStorage();
  const session = new PlaylistSession(
    { baseKey: 'hls-test/x', storage, capacity: 7, now: () => clock });
  session.discover(master(), BASE);
  await session.updateAll(entries(100));
  clock += DUR * 1000;
  await session.updateAll(entries(101));
  const regularEnd = endSeqOf(storage, 0);
  assert.equal(session.lastPublishInfo.paced, false, 'regular +1 not paced');

  // Origin freeze, then a +3 batch.
  clock += DUR * 3000;
  const copiesBefore = storage.copies.length;
  await session.updateAll(entries(104));
  assert.equal(endSeqOf(storage, 0), regularEnd + 1,
    'batch releases one segment first');
  assert.equal(endSeqOf(storage, 1), regularEnd + 1, 'audio paced with video');
  assert.equal(session.lastPublishInfo.paced, true);
  assert.ok(session.lastPublishInfo.releaseInMs > 0);
  // Held segments were copied immediately, before their release.
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(storage.copies.length > copiesBefore + 2,
    'held segments copied at batch arrival, not at release');

  // Before release time: no further advance.
  clock += 100;
  await session.updateAll(entries(104));
  assert.equal(endSeqOf(storage, 0), regularEnd + 1, 'held before release time');

  // At each release time one more segment appears.
  clock += session.lastPublishInfo.releaseInMs;
  await session.updateAll(entries(104));
  assert.equal(endSeqOf(storage, 0), regularEnd + 2);
  clock += DUR * 1000;
  await session.updateAll(entries(104));
  assert.equal(endSeqOf(storage, 0), regularEnd + 3, 'backlog drained');

  // Regular advance after drain: immediate, no residual delay.
  clock += DUR * 1000;
  await session.updateAll(entries(105));
  assert.equal(endSeqOf(storage, 0), regularEnd + 4);
  assert.equal(session.lastPublishInfo.paced, false);
});
