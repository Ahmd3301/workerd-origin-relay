// Regression tests for the live publish freeze (8-12s, then +2/+3)
// that survived stream3: R2 object timestamps showed segment copies
// landing within ~0.5s across tracks, yet consecutive sequences had
// 6.5-7.0s first-object gaps and same-sequence spreads up to 7.5s.
// Cause: the poll scheduler waited a full segment period after ANY
// playlist body change, including partial advances (one rendition
// held) and body-only EXT-X-START decay with no edge advance, so
// ready renditions sat unpublished for whole poll periods.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { nextPollDelayMs, pollSession } from '../src/relay/poll.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000;
const stamp = t => String(Math.round(t * 1e7));
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MASTER = ['#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara",DEFAULT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=5750000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2",AUDIO="audio"',
  'v720.m3u8'].join('\n') + '\n';
const BASE = 'https://origin.example/live/master.m3u8';
function mediaPlaylist(seq, segments) {
  return ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
    `#EXT-X-MEDIA-SEQUENCE:${seq}`,
    ...segments.flatMap(seg => [`#EXTINF:${DUR},`, seg])].join('\n') + '\n';
}
function entries(from, { audioFrom = from } = {}) {
  return [
    ['https://origin.example/live/v720.m3u8', mediaPlaylist(from,
      range(from, 10).map(i => `https://origin.example/v720/${stamp(T0 + i * DUR)}.ts`))],
    ['https://origin.example/live/audio.m3u8', mediaPlaylist(12 + audioFrom,
      range(audioFrom, 10).map(i => `https://origin.example/audio/${stamp(T0 + i * DUR + 0.029)}.ts`))],
  ];
}
function fakeStorage() {
  const objects = new Map();
  return { objects,
    publicUrl: key => `https://cdn.example/${key}`,
    async copy(source, key) { objects.set(key, 'x');
      return { uri: this.publicUrl(key), bytes: 100000 }; },
    async publish(key, text) { objects.set(key, text); },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { keys.forEach(key => objects.delete(key)); } };
}
function makeSession(storage) {
  const session = new PlaylistSession({ baseKey: 'hls-test/x', storage, capacity: 7 });
  session.discover(MASTER, BASE);
  return session;
}
const seqOf = (storage, track) => Number(
  storage.objects.get(`hls-test/x/track-${track}.m3u8`)
    .match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)[1]);

test('scheduler: partial or no-advance change retries fast, full advance boundary-aligns', () => {
  assert.equal(nextPollDelayMs({ changed: true, segmentMs: 3840, advanced: true, partial: false }), 3490);
  assert.equal(nextPollDelayMs({ changed: true, segmentMs: 3840, advanced: true, partial: true }), 500);
  assert.equal(nextPollDelayMs({ changed: true, segmentMs: 3840, advanced: false }), 350);
  assert.equal(nextPollDelayMs({ changed: false, segmentMs: 3840, unchangedStreak: 1 }), 350);
  assert.equal(nextPollDelayMs({ changed: false, segmentMs: 3840, unchangedStreak: 9 }), 960); // quarter-period cap
});

test('session publish info: stale audio is partial, catch-up is full, START decay is no-advance', async () => {
  const storage = fakeStorage();
  const session = makeSession(storage);
  for (let from = 100; from <= 102; from++) await session.updateAll(entries(from));
  assert.equal(session.lastPublishInfo.advanced, true);
  assert.equal(session.lastPublishInfo.partial, false);
  // Video advances, audio origin window stale: partial publish.
  await session.updateAll(entries(103, { audioFrom: 100 }));
  assert.equal(session.lastPublishInfo.partial, true);
  assert.ok(session.lastPublishInfo.heldCore >= 1);
  assert.ok(session.stats.partialPublishes >= 1);
  // Audio catches up: full advance again, same window, 7 segments.
  await session.updateAll(entries(104));
  assert.equal(session.lastPublishInfo.partial, false);
  assert.equal(seqOf(storage, 0), seqOf(storage, 1));
  // Body-only change: jitter extra decays into EXT-X-START with no
  // new segment. changed=true but advanced=false, so the scheduler
  // retries in 350ms instead of waiting a segment period.
  session.startExtraSeconds = 1.92;
  const changed = await session.updateAll(entries(104));
  assert.equal(changed, true);
  assert.equal(session.lastPublishInfo.advanced, false);
  assert.ok(session.stats.noAdvancePublishes >= 1);
});

test('poll loop: partial publish retries in ~500ms, not a segment period', async () => {
  const controller = new AbortController();
  const cycleAt = [];
  let calls = 0;
  const session = {
    refDuration: DUR,
    lastPublishInfo: { changed: true, advanced: true, partial: true },
    discover: () => ['https://origin.example/live/v720.m3u8'],
    async updateAll() {
      calls++;
      if (calls === 1) {
        this.lastPublishInfo = { changed: true, advanced: true, partial: true };
      } else {
        this.lastPublishInfo = { changed: true, advanced: true, partial: false };
        controller.abort();
      }
      return true;
    },
    async collect() {},
  };
  const started = Date.now();
  await pollSession({
    session, source: BASE, signal: controller.signal,
    readPlaylist: async url => url === BASE ? MASTER : mediaPlaylist(100, []),
    onCycle: () => cycleAt.push(Date.now() - started),
  });
  assert.equal(calls, 2);
  assert.ok(cycleAt[1] < 1500,
    `partial retry took ${cycleAt[1]}ms, expected ~500ms not 3490ms`);
  await sleep(0);
});
