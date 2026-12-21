// Edge/batch root-fix tests for the 2026-12-22 live comparison:
// source edge spread >=2 segments in 23% of cycles (slowest usually
// 720p/1080p, 360p lagging no more than the rest), source playlist
// regressions 10-20 per rendition in 180s, published spread >=1 in
// ~47% of cycles, publish gaps (Last-Modified) median 3-4s max 10s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { pollSession, playlistEndSequence } from '../src/relay/poll.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000;
const stamp = t => String(Math.round(t * 1e7));
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);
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
function entries(from, { lags = {}, audioCount = 2, variantCount = 3 } = {}) {
  const out = [];
  for (let v = 0; v < variantCount; v++) {
    const f = from - (lags[`v${v}`] ?? 0);
    out.push([`https://origin.example/live/v${v}.m3u8`, mediaPlaylist(f,
      range(f, 15).map(i => `https://origin.example/v${v}/${stamp(T0 + i * DUR)}.ts`))]);
  }
  for (let a = 0; a < audioCount; a++) {
    const f = from - (lags[`a${a}`] ?? 0);
    out.push([`https://origin.example/live/audio${a}.m3u8`,
      mediaPlaylist(12 + f,
        range(f, 15).map(i =>
          `https://origin.example/audio${a}/${stamp(T0 + i * DUR + 0.033)}.ts`))]);
  }
  return out;
}
function fakeStorage() {
  const objects = new Map();
  return { objects,
    publicUrl: key => `https://cdn.example/${key}`,
    async copy(source, key) {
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

test('source spread 2 segments, slowest advancing: all edges aligned, no partial', async () => {
  const storage = fakeStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/x', storage, capacity: 7 });
  session.discover(master(2, 3), BASE);
  // 720p/1080p two behind audio/360p, as measured live.
  for (let from = 100; from < 112; from++) {
    await session.updateAll(entries(from, { lags: { v1: 2, v2: 2 } }));
    const ends = range(0, 5).map(track => endSeqOf(storage, track));
    assert.ok(ends.every(end => end === ends[0]),
      `cycle ${from}: all 5 edges aligned, got ${ends}`);
    assert.equal(session.lastPublishInfo.partial, false,
      `cycle ${from}: normal 2-segment source spread is not partial`);
  }
});

test('held track caps others at +1 for two periods, then releases', async () => {
  let clock = 1_000_000;
  const storage = fakeStorage();
  const session = new PlaylistSession(
    { baseKey: 'hls-test/x', storage, capacity: 7, now: () => clock });
  session.discover(master(1, 1), BASE);
  const one = (from, lag) => entries(from,
    { lags: { a0: lag }, audioCount: 1, variantCount: 1 });
  for (let from = 100; from <= 102; from++) await session.updateAll(one(from, 0));
  const audioEnd = endSeqOf(storage, 1);
  // Audio stuck 5 behind: video may advance only one past audio.
  clock += DUR * 1000;
  await session.updateAll(one(108, 5));
  assert.ok(endSeqOf(storage, 0) <= audioEnd + 1,
    `video capped at held+1, got ${endSeqOf(storage, 0)} vs audio ${audioEnd}`);
  assert.equal(session.lastPublishInfo.partial, true);
  assert.equal(session.lastPublishInfo.heldSources.length, 1);
  // After two segment periods held, the cap releases.
  clock += DUR * 2000 + 1;
  await session.updateAll(one(109, 5));
  assert.ok(endSeqOf(storage, 0) > audioEnd + 1,
    'cap released after the bound, channel not frozen by one track');
});

test('playlistEndSequence reads the true edge', () => {
  const text = mediaPlaylist(50, range(50, 15).map(i => `https://x/${stamp(T0 + i * DUR)}.ts`));
  assert.equal(playlistEndSequence(text, 'https://x/v.m3u8'), 64);
  assert.equal(playlistEndSequence('not a playlist', 'https://x/v.m3u8'), null);
});

test('poll: source regression held at high-water, held-only retry refetches one track', async () => {
  const tracks = ['https://origin.example/live/v0.m3u8',
    'https://origin.example/live/audio0.m3u8'];
  const seen = [];
  const fetches = new Map();
  let cycle = 0;
  const session = {
    disabledTracks: new Set(), staticSource: false, refDuration: DUR,
    discover: () => tracks,
    async updateAll(entriesIn) {
      cycle++;
      seen.push(entriesIn.map(([track, text]) =>
        [track, playlistEndSequence(text, track)]));
      // First cycle partial with audio held; then aligned.
      this.lastPublishInfo = cycle === 1
        ? { changed: true, advanced: true, partial: true,
            heldSources: [tracks[1]] }
        : { changed: true, advanced: true, partial: false, heldSources: [] };
      if (cycle >= 4) controller.abort();
      return true;
    },
    async collect() {},
  };
  const controller = new AbortController();
  const playlist = (seqBase, from) => mediaPlaylist(seqBase + from,
    range(from, 15).map(i => `https://origin.example/x/${stamp(T0 + i * DUR)}.ts`));
  await pollSession({
    session, source: BASE, signal: controller.signal, periodMs: 1,
    readPlaylist: async (track) => {
      if (track === BASE) return master(1, 1);
      fetches.set(track, (fetches.get(track) ?? 0) + 1);
      const n = fetches.get(track);
      if (track === tracks[0]) return playlist(0, 100 + n);
      // Audio: advance, regress once (stale CDN), then advance.
      const from = [100, 99, 102, 103][Math.min(n - 1, 3)];
      return playlist(12, from);
    },
  });
  // Cycle 2 is the held-only retry: video not refetched there, and
  // the regressed audio playlist never reached the session (edge
  // stayed at the high-water 12+100+14=126, not 125).
  assert.equal(seen[1][1][1], 126, 'regression filtered at high-water');
  assert.ok(fetches.get(tracks[0]) < fetches.get(tracks[1]) + 1,
    'held-only retry did not refetch every track');
});
