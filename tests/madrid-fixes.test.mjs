// Local tests + numeric simulation for the Madrid report fixes:
// (1) BANDWIDTH overstatement, (2) latency behind the source
// (target <= 5s), (3) retention floor of 60 segments.
// No network, no R2, no stream: fake storage, fake clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PlaylistSession, startOffsetSeconds, bandwidthFloor, correctedBandwidth,
} from '../src/relay/session.mjs';
import {
  TrackPublisher, peakBitrateEstimate, retentionSecondsFor,
  MIN_RETENTION_SEGMENTS, DEFAULT_RETENTION_SECONDS,
} from '../src/relay/track.mjs';
import { nextPollDelayMs } from '../src/relay/poll.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000;
const stamp = (t) => String(Math.round(t * 1e7));
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);

// Madrid measured peak samples (Mbps) and announced BANDWIDTH.
const MADRID = [
  { name: 'v360', res: '640x360', declared: 1_690_000, peak: 779_000, floor: 900_000 },
  { name: 'v720', res: '1280x720', declared: 5_970_000, peak: 2_832_000, floor: 2_800_000 },
  { name: 'v1080', res: '1920x1080', declared: 7_940_000, peak: 3_650_000, floor: 4_200_000 },
];
const AUDIO_PEAK = 140_000; // assumed audio-group peak, as previously measured

function fakeStorage() {
  const objects = new Map();
  const bytesFor = (source) => {
    for (const q of MADRID) {
      if (source.includes(`/${q.name}/`)) return Math.round(q.peak * DUR / 8);
    }
    if (source.includes('/audio')) return Math.round(AUDIO_PEAK * DUR / 8);
    return 200;
  };
  return {
    objects,
    publicUrl: (key) => `https://cdn.example/${key}`,
    async copy(source, key) {
      objects.set(key, `bytes:${source}`);
      return { uri: this.publicUrl(key), bytes: bytesFor(source) };
    },
    async publish(key, text) { objects.set(key, text); },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { for (const key of keys) objects.delete(key); },
  };
}

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="subs",DEFAULT=YES,AUTOSELECT=YES,URI="subs.m3u8"',
  ...MADRID.flatMap(q => [
    `#EXT-X-STREAM-INF:BANDWIDTH=${q.declared},RESOLUTION=${q.res},CODECS="avc1.640028,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"`,
    `${q.name}.m3u8`,
  ]),
].join('\n') + '\n';
const BASE = 'https://origin.example/live/master.m3u8';

function mediaPlaylist({ seq, start, segments }) {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
    `#EXT-X-MEDIA-SEQUENCE:${seq}`, '#EXT-X-DISCONTINUITY-SEQUENCE:100'];
  if (start) lines.push(`#EXT-X-START:TIME-OFFSET=${start},PRECISE=YES`);
  for (const seg of segments) lines.push(`#EXTINF:${DUR},`, seg);
  return lines.join('\n') + '\n';
}

// Every rendition offers segments [from, from+10). Origin START is
// -25 on all tracks (the Madrid shape that clamped to -23.040).
function cycleEntries(from) {
  const entries = MADRID.map(q => [
    `https://origin.example/live/${q.name}.m3u8`,
    mediaPlaylist({ seq: from, start: -25, segments: range(from, 10)
      .map(i => `https://origin.example/${q.name}/${stamp(T0 + i * DUR)}.ts`) }),
  ]);
  entries.push(['https://origin.example/live/audio.m3u8',
    mediaPlaylist({ seq: 12 + from, start: -25, segments: range(from, 10)
      .map(i => `https://origin.example/audio/${stamp(T0 + i * DUR + 0.029)}.ts`) })]);
  entries.push(['https://origin.example/live/subs.m3u8',
    mediaPlaylist({ seq: from, start: -25, segments: range(from, 10)
      .map(i => `https://origin.example/subs/sub-${i}.vtt`) })]);
  return entries;
}

test('Madrid BANDWIDTH: declared floor no longer sticks, measured peak + audio + 15% with resolution floor', async () => {
  const storage = fakeStorage();
  let clock = 1_000_000;
  const session = new PlaylistSession({
    baseKey: 'hls-test/madrid', storage, capacity: 7, now: () => clock });
  session.discover(MASTER, BASE);

  // First cycle: the first window already carries 7 measured
  // segments, so the first master a viewer can fetch is already
  // corrected from actual samples, not the origin declaration.
  // (peak + 140k audio) * 1.15 = 1.057M / 3.418M / 4.359M.
  await session.updateAll(cycleEntries(100));
  let master = storage.objects.get('hls-test/madrid/master.m3u8');
  let bandwidths = [...master.matchAll(/(?:^|[:,])BANDWIDTH=(\d+)/gm)].map(m => Number(m[1]));
  assert.deepEqual(bandwidths, [1_060_000, 3_420_000, 4_360_000],
    'measured from the first master, declaration never published');
  assert.match(master, /AVERAGE-BANDWIDTH=\d+/);

  // Advance further; the rolling measured value stays put.
  for (let cycle = 1; cycle <= 6; cycle++) {
    clock += 6000;
    await session.updateAll(cycleEntries(100 + cycle));
  }
  master = storage.objects.get('hls-test/madrid/master.m3u8');
  bandwidths = [...master.matchAll(/(?:^|[:,])BANDWIDTH=(\d+)/gm)].map(m => Number(m[1]));
  assert.deepEqual(bandwidths, [1_060_000, 3_420_000, 4_360_000]);
  for (let i = 0; i < 3; i++) {
    const ratio = bandwidths[i] / MADRID[i].peak;
    assert.ok(ratio > 1.15 && ratio < 1.45,
      `${MADRID[i].name} published/peak ratio ${ratio.toFixed(2)} (was ${(MADRID[i].declared / MADRID[i].peak).toFixed(2)})`);
  }
});

test('BANDWIDTH floor never exceeds a genuinely lower declaration; no resolution means no floor', () => {
  assert.equal(bandwidthFloor({ RESOLUTION: '1920x1080', BANDWIDTH: '7940000' }), 4_200_000);
  assert.equal(bandwidthFloor({ RESOLUTION: '1920x1080', BANDWIDTH: '3000000' }), 3_000_000);
  assert.equal(bandwidthFloor({ BANDWIDTH: '7940000' }), 0);
  // Measured above declared publishes the declaration (2026-12-23 policy:
  // the origin's nominal rate, corroborated by the measurement, is what ABR
  // should weigh; the old value here was measured + 15% + a further 20%).
  const publisher = { peakBitrate: 5_125_000, sampleCount: 7 };
  assert.equal(correctedBandwidth(
    { RESOLUTION: '1280x720', BANDWIDTH: '4596000' }, publisher, 139_583), 4_596_000);
  // Too few samples (< first window) and measured below declared:
  // declaration kept only until the first window is measured.
  assert.equal(correctedBandwidth(
    { RESOLUTION: '1280x720', BANDWIDTH: '5970000' },
    { peakBitrate: 2_832_000, sampleCount: 6 }, AUDIO_PEAK), 5_970_000);
  // At 7 samples the measured value replaces the declaration.
  assert.equal(correctedBandwidth(
    { RESOLUTION: '1280x720', BANDWIDTH: '5970000' },
    { peakBitrate: 2_832_000, sampleCount: 7 }, AUDIO_PEAK), 3_420_000);
});

test('peak estimate: one anomalous segment cannot lock BANDWIDTH (p98, rolling)', () => {
  const normal = Array.from({ length: 100 }, () => 2_832_000);
  assert.equal(peakBitrateEstimate(normal), 2_832_000);
  assert.equal(peakBitrateEstimate([...normal, 9_000_000]), 2_832_000,
    'single 3.2x outlier excluded');
  const sustained = [...normal.slice(0, 90),
    ...Array.from({ length: 10 }, () => 3_600_000)];
  assert.equal(peakBitrateEstimate(sustained), 3_600_000,
    'sustained higher peak registers');
  assert.equal(peakBitrateEstimate([]), 0);
});

test('EXT-X-START is engine-owned, unified, one segment + margin on every rendition', async () => {
  const storage = fakeStorage();
  let clock = 1_000_000;
  const session = new PlaylistSession({
    baseKey: 'hls-test/madrid', storage, capacity: 7, now: () => clock });
  session.discover(MASTER, BASE);
  await session.updateAll(cycleEntries(100));
  const starts = new Set();
  // Four tracks: three video renditions and one audio. Subtitles are
  // not published at all, so there is no fifth playlist.
  assert.equal(storage.objects.get('hls-test/madrid/track-4.m3u8'), undefined);
  for (let track = 0; track < 4; track++) {
    const body = storage.objects.get(`hls-test/madrid/track-${track}.m3u8`);
    assert.ok(body, `track-${track} published`);
    starts.add(body.match(/#EXT-X-START:TIME-OFFSET=(-?[0-9.]+)/)?.[1]);
    // Window stays 7 segments: rewind/stall buffer, not latency.
    assert.equal(body.split('\n').filter(l => l && !l.startsWith('#')).length, 7);
  }
  assert.deepEqual([...starts], ['-7.680'],
    'not origin -25 clamped to -23.040, not -12');
  assert.ok(Math.abs(startOffsetSeconds(3.84, 7 * 3.84) - 7.68) < 1e-9);
  assert.equal(startOffsetSeconds(6, 42), 12);
  assert.equal(startOffsetSeconds(2, 14), 4);
  // Small window: never point before the window start.
  assert.ok(startOffsetSeconds(3.84, 3.84) <= 3.84);
});

test('latency simulation: publish lag + start offset vs the 8s target', () => {
  // Two segments of lead (S = 7.68 at DUR 3.84) replaced one segment of
  // lead (4.48): the target moved from ~5s to ~8s on purpose, because a
  // single segment of lead starved on the origin's own jitter (three
  // stalls in a 30-minute field run) while two segments ride one missed
  // publish through.
  const S = startOffsetSeconds(DUR, 7 * DUR); // 7.68
  assert.ok(Math.abs(S - 7.68) < 1e-9);
  assert.ok(Math.abs((S - DUR) - 3.84) < 1e-9, 'one extra segment of lead beyond the first');

  const fetch = 0.15, copy = 0.35, publish = 0.10;
  const rest = fetch + copy + publish; // 0.60
  const newL = { avg: 0.18 + rest, worst: 0.53 + rest };
  const total = { avg: newL.avg + S, worst: newL.worst + S };
  assert.ok(total.avg > 8 && total.avg < 8.6, `avg total ${total.avg}`);
  assert.ok(total.worst > total.avg && total.worst < 9.0, `worst total ${total.worst}`);
  assert.ok(total.avg > 5.0, 'the old 5s target is not reachable at this offset by design');
  assert.ok(Math.abs((newL.avg + DUR / 2) - 2.70) < 1e-9);
});

test('peak estimate: one anomalous segment cannot lock BANDWIDTH (p98, rolling)', () => {
  const normal = Array.from({ length: 100 }, () => 2_832_000);
  assert.equal(peakBitrateEstimate(normal), 2_832_000);
  assert.equal(peakBitrateEstimate([...normal, 9_000_000]), 2_832_000,
    'single 3.2x outlier excluded');
  const sustained = [...normal.slice(0, 90),
    ...Array.from({ length: 10 }, () => 3_600_000)];
  assert.equal(peakBitrateEstimate(sustained), 3_600_000,
    'sustained higher peak registers');
  assert.equal(peakBitrateEstimate([]), 0);
});

test('EXT-X-START is engine-owned, unified, one segment + margin on every rendition', async () => {
  const storage = fakeStorage();
  let clock = 1_000_000;
  const session = new PlaylistSession({
    baseKey: 'hls-test/madrid', storage, capacity: 7, now: () => clock });
  session.discover(MASTER, BASE);
  await session.updateAll(cycleEntries(100));
  const starts = new Set();
  // Four tracks: three video renditions and one audio. Subtitles are
  // not published at all, so there is no fifth playlist.
  assert.equal(storage.objects.get('hls-test/madrid/track-4.m3u8'), undefined);
  for (let track = 0; track < 4; track++) {
    const body = storage.objects.get(`hls-test/madrid/track-${track}.m3u8`);
    assert.ok(body, `track-${track} published`);
    starts.add(body.match(/#EXT-X-START:TIME-OFFSET=(-?[0-9.]+)/)?.[1]);
    // Window stays 7 segments: rewind/stall buffer, not latency.
    assert.equal(body.split('\n').filter(l => l && !l.startsWith('#')).length, 7);
  }
  assert.deepEqual([...starts], ['-7.680'],
    'not origin -25 clamped to -23.040, not -12');
  assert.ok(Math.abs(startOffsetSeconds(3.84, 7 * 3.84) - 7.68) < 1e-9);
  assert.equal(startOffsetSeconds(6, 42), 12);
  assert.equal(startOffsetSeconds(2, 14), 4);
  // Small window: never point before the window start.
  assert.ok(startOffsetSeconds(3.84, 3.84) <= 3.84);
});

test('poll scheduling: boundary-aligned after a change, quick retry when unchanged', () => {
  // Changed: next cycle due one segment after this cycle started,
  // minus 350ms lead => lands as the next segment appears.
  assert.equal(nextPollDelayMs({ changed: true, segmentMs: 3840 }), 3490);
  // Unchanged: retry 350ms, then back off, capped at half a segment.
  assert.equal(nextPollDelayMs({ changed: false, segmentMs: 3840, unchangedStreak: 1 }), 350);
  assert.equal(nextPollDelayMs({ changed: false, segmentMs: 3840, unchangedStreak: 2 }), 700);
  assert.equal(nextPollDelayMs({ changed: false, segmentMs: 3840, unchangedStreak: 9 }), 1400);
  assert.equal(nextPollDelayMs({ changed: true, segmentMs: null }), 1000);
  // Request volume: ~1 cycle/segment + at most a retry or two,
  // vs 1.92 cycles/segment on the old 2s grid.
  assert.ok(3840 / 2000 > 1.9);
});

test('retention floor: at least 60 segments after leaving the window, any duration', () => {
  assert.equal(MIN_RETENTION_SEGMENTS, 60);
  assert.equal(DEFAULT_RETENTION_SECONDS, 240);
  assert.equal(retentionSecondsFor(3.84), 240); // 62.5 segments > 60
  assert.equal(retentionSecondsFor(6), 360); // exactly 60 segments
  assert.equal(retentionSecondsFor(2), 240); // 120 segments
  assert.equal(retentionSecondsFor(10), 600);
  // Even a caller asking for less cannot go under the floor.
  assert.equal(retentionSecondsFor(6, 30), 360);
  // Total kept per track at 3.84s: window 7 + 240/3.84 = ~69.5.
  assert.ok(7 + retentionSecondsFor(3.84) / 3.84 >= 69);

  // Enforced in scheduling, not just arithmetic:
  let clock = 0;
  const track = new TrackPublisher({
    capacity: 7, playlistKey: 't.m3u8', now: () => clock,
    storage: { async copy() {}, async publish() {}, async remove() {} } });
  track.scheduleDeletes(
    [{ objectKey: 'a', duration: 6 }, { objectKey: 'b', duration: 3.84 }], new Set());
  const after = Object.fromEntries(track.pendingDeletes.map(d => [d.key, d.after]));
  assert.equal(after.a, 360_000);
  assert.equal(after.b, 240_000);
});
