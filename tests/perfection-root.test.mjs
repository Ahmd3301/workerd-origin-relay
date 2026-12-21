// Root-fix tests for the 2026-12-21 beIN 1/2 field measurement:
// batch publishing with 8-12s gaps and +2/+3 jumps, published audio
// edge 7-15s behind video while source edges were within one
// segment, joiner delay 4.5-9.4s, and ~7.5 source playlist
// requests/s/stream. Source evidence (70s cadence probe): per-track
// update gaps 1.9-5.7s at 3.84s segments, audio/video edges within
// one segment, update-time offset up to ~2s, playlist fetch
// 0.34-0.92s, occasional +2 and one stale-edge regression.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { nextPollDelayMs } from '../src/relay/poll.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000;
const stamp = t => String(Math.round(t * 1e7));
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const BASE = 'https://origin.example/live/master.m3u8';

function master(audioCount, variantCount) {
  const lines = ['#EXTM3U'];
  for (let i = 0; i < audioCount; i++) {
    lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="a${i}",DEFAULT=${i === 0 ? 'YES' : 'NO'},URI="audio${i}.m3u8"`);
  }
  for (let i = 0; i < variantCount; i++) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${1000000 + i},RESOLUTION=640x${360 + i * 360},CODECS="avc1.640020,mp4a.40.2"${audioCount ? ',AUDIO="audio"' : ''}`,
      `v${i}.m3u8`);
  }
  return lines.join('\n') + '\n';
}
function mediaPlaylist(seq, segments) {
  return ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
    `#EXT-X-MEDIA-SEQUENCE:${seq}`,
    ...segments.flatMap(seg => [`#EXTINF:${DUR},`, seg])].join('\n') + '\n';
}
// Entries for a source whose audio edge sits `audioLag` segments
// behind video but advances every cycle, as the measured origin's
// normal offset does.
function entries(from, { audioLag = 0, audioCount = 1, variantCount = 1 } = {}) {
  const out = [];
  for (let v = 0; v < variantCount; v++) {
    out.push([`https://origin.example/live/v${v}.m3u8`, mediaPlaylist(from,
      range(from, 15).map(i => `https://origin.example/v${v}/${stamp(T0 + i * DUR)}.ts`))]);
  }
  for (let a = 0; a < audioCount; a++) {
    const audioFrom = from - audioLag;
    out.push([`https://origin.example/live/audio${a}.m3u8`,
      mediaPlaylist(12 + audioFrom,
        range(audioFrom, 15).map(i =>
          `https://origin.example/audio${a}/${stamp(T0 + i * DUR + 0.033)}.ts`))]);
  }
  return out;
}
function fakeStorage({ copyDelayMs = 0 } = {}) {
  const objects = new Map();
  return { objects,
    publicUrl: key => `https://cdn.example/${key}`,
    async copy(source, key) {
      if (copyDelayMs) await sleep(copyDelayMs);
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

test('audio one segment behind but advancing: edges stay aligned, no partial, every cycle', async () => {
  const storage = fakeStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/x', storage, capacity: 7 });
  session.discover(master(1, 1), BASE);
  for (let from = 100; from < 115; from++) {
    await session.updateAll(entries(from, { audioLag: 1 }));
    assert.equal(endSeqOf(storage, 0), endSeqOf(storage, 1),
      `cycle ${from}: video/audio published edges aligned`);
    assert.equal(session.lastPublishInfo.partial, false,
      `cycle ${from}: normal source offset is not a partial publish`);
  }
});

test('counts derived from source: 3 qualities + 2 audio, audio lag 1, all aligned', async () => {
  const storage = fakeStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/x', storage, capacity: 7 });
  session.discover(master(2, 3), BASE);
  assert.equal(session.qualityCount, 3);
  assert.equal(session.audioCount, 2);
  for (let from = 100; from < 110; from++) {
    await session.updateAll(entries(from,
      { audioLag: 1, audioCount: 2, variantCount: 3 }));
    const ends = range(0, 5).map(track => endSeqOf(storage, track));
    assert.ok(ends.every(end => end === ends[0]),
      `cycle ${from}: all 5 edges aligned, got ${ends}`);
    assert.equal(session.lastPublishInfo.partial, false);
  }
});

test('stale audio 3 segments behind is excluded, then readmitted and realigned on return', async () => {
  const storage = fakeStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/x', storage, capacity: 7 });
  session.discover(master(1, 1), BASE);
  for (let from = 100; from <= 102; from++) await session.updateAll(entries(from));
  await session.updateAll(entries(103, { audioLag: 3 }));
  assert.equal(session.lastPublishInfo.partial, true, 'stale audio held');
  const videoEnd = endSeqOf(storage, 0);
  await session.updateAll(entries(104));
  assert.equal(endSeqOf(storage, 0), endSeqOf(storage, 1),
    'audio readmitted and realigned the cycle its edge returns');
  assert.ok(endSeqOf(storage, 0) >= videoEnd, 'video never regresses');
});

test('scheduler: persistent partial backs off to boundary, request rate bounded', () => {
  const delays = range(1, 6).map(partialStreak => nextPollDelayMs(
    { changed: true, segmentMs: 3840, advanced: true, partial: true, partialStreak }));
  assert.deepEqual(delays, [500, 500, 1000, 2000, 3490, 3490]);
  // Worst-case sustained partial: one 5-track cycle per boundary
  // period = 5/3.49 = 1.43 source playlist requests/s, not ~7.5.
  assert.ok(5 / (delays.at(-1) / 1000) < 1.5);
  // Unchanged waiting caps at a quarter period.
  assert.equal(nextPollDelayMs(
    { changed: false, segmentMs: 3840, unchangedStreak: 9 }), 960);
});

test('copy deadline derived from segment duration: 900ms copy publishes same cycle', async () => {
  const storage = fakeStorage({ copyDelayMs: 900 });
  const session = new PlaylistSession({ baseKey: 'hls-test/x', storage, capacity: 7 });
  session.discover(master(1, 1), BASE);
  assert.equal(session.effectiveCopyDeadlineMs(DUR), 1920);
  await session.updateAll(entries(100));
  assert.equal(session.stats.copyDeadlineHolds, 0,
    'a copy slower than the old fixed 700ms no longer holds its track');
  assert.equal(endSeqOf(storage, 0), endSeqOf(storage, 1));
});

test('joiner START extra capped at one segment and decays in two regular cycles', async () => {
  let clock = 1_000_000;
  const storage = fakeStorage();
  const session = new PlaylistSession(
    { baseKey: 'hls-test/x', storage, capacity: 7, now: () => clock });
  session.discover(master(1, 1), BASE);
  await session.updateAll(entries(100));
  clock += 12000; // 12s publish gap, as measured in the field
  await session.updateAll(entries(103));
  assert.ok(session.startExtraSeconds <= DUR,
    `extra ${session.startExtraSeconds} capped at one segment`);
  clock += DUR * 1000;
  await session.updateAll(entries(104));
  clock += DUR * 1000;
  await session.updateAll(entries(105));
  assert.equal(session.startExtraSeconds, 0,
    'extra fully decayed after two regular advances');
});
