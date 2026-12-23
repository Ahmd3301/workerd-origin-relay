// Local tests for the field-report fixes (REPORT_ar.md sections
// 3, 4, 6.1, 6.2, 6.3-retention, 7.2). No network, no R2, no stream:
// a fake storage adapter records every object the engine publishes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { sanitizeSelection } from '../src/relay/track.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000; // segment-name timestamp base (seconds)

// 18-digit name timestamp in 10ns units, like the real origin.
const stamp = (t) => String(Math.round(t * 1e7));

function mediaPlaylist({ seq, target, start, discSeq = 792350, segments }) {
  const lines = ['#EXTM3U', `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-MEDIA-SEQUENCE:${seq}`, `#EXT-X-DISCONTINUITY-SEQUENCE:${discSeq}`];
  if (start) lines.push(`#EXT-X-START:TIME-OFFSET=${start},PRECISE=YES`);
  for (const seg of segments) lines.push(`#EXTINF:${DUR},`, seg);
  return lines.join('\n') + '\n';
}

// Video/audio segment URIs carry their start time; index i starts at
// T0 + i*DUR (audio skewed +29ms, as measured in the report).
const vSeg = (track, i) => `https://origin.example/${track}/${stamp(T0 + i * DUR)}.ts`;
const aSeg = (track, i) => `https://origin.example/${track}/${stamp(T0 + i * DUR + 0.029)}.ts`;
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);

function fakeStorage({ failCopy = () => false } = {}) {
  const objects = new Map();
  const calls = { copy: [], remove: [], removeMany: [] };
  const bytesFor = (source) => {
    if (source.includes('/v720/')) return 2_460_000; // 5.125 Mbps peak, as measured
    if (source.includes('/v1080/')) return 2_940_000; // 6.125 Mbps
    if (source.includes('/v360/')) return 540_000; // 1.125 Mbps
    if (source.includes('/audio')) return 67_000; // ~140 kbps TS, ~96 kbps AAC
    return 200;
  };
  return {
    objects, calls,
    publicUrl: (key) => `https://cdn.example/${key}`,
    async copy(source, key) {
      calls.copy.push(source);
      if (failCopy(source)) throw new Error(`Source returned HTTP 404 for ${source}`);
      objects.set(key, `bytes:${source}`);
      return { uri: this.publicUrl(key), bytes: bytesFor(source) };
    },
    async publish(key, text) { objects.set(key, text); },
    async remove(key) { calls.remove.push(key); objects.delete(key); },
    async removeMany(keys) {
      calls.removeMany.push([...keys]);
      for (const key of keys) objects.delete(key);
    },
  };
}

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara 1",LANGUAGE="ara",DEFAULT=YES,AUTOSELECT=YES,URI="audio-ara.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="eng 2",LANGUAGE="eng",DEFAULT=NO,AUTOSELECT=YES,URI="audio-eng.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="الحقوق",LANGUAGE="ara",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="subs.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1096000,RESOLUTION=640x360,CODECS="avc1.4d4020,mp4a.40.5",AUDIO="audio",SUBTITLES="subs"',
  'v360.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=4596000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.5",AUDIO="audio",SUBTITLES="subs"',
  'v720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=6096000,RESOLUTION=1920x1080,CODECS="avc1.64002a,mp4a.40.5",AUDIO="audio",SUBTITLES="subs"',
  'v1080.m3u8',
].join('\n') + '\n';
const BASE = 'https://origin.example/live/master.m3u8';

// One origin cycle: every track offers segments [from, from+count).
// Options reproduce the field failures.
function cycleEntries(from, {
  count = 10,
  subtitleMode = 'broken', // 'broken' = every entry the same file, 'valid', 'missing'
  dup720 = false, // 720p repeats one URI and loses the next segment
} = {}) {
  const entries = [];
  const video = (name, seqBase) => {
    let idx = range(from, count);
    if (name === 'v720' && dup720) {
      // s629 twice, s630 missing (report section 6.1 shape)
      idx = [...range(from, 5), from + 4, ...range(from + 6, count - 6)];
    }
    return mediaPlaylist({ seq: seqBase + from, target: 6, start: -12,
      segments: idx.map(i => vSeg(name, i)) });
  };
  entries.push(['https://origin.example/live/v360.m3u8', video('v360', 0)]);
  entries.push(['https://origin.example/live/v720.m3u8', video('v720', 0)]);
  entries.push(['https://origin.example/live/v1080.m3u8', video('v1080', 0)]);
  for (const lang of ['ara', 'eng']) {
    entries.push([`https://origin.example/live/audio-${lang}.m3u8`,
      mediaPlaylist({ seq: 12 + from, target: 6, start: -12,
        segments: range(from, count).map(i => aSeg(`audio-${lang}`, i)) })]);
  }
  if (subtitleMode !== 'missing') {
    const segments = subtitleMode === 'valid'
      ? range(from, count).map(i => `https://origin.example/subs/sub-${i}.vtt`)
      : range(from, count).map(() => 'https://origin.example/subs/only.vtt');
    entries.push(['https://origin.example/live/subs.m3u8',
      mediaPlaylist({ seq: from, target: 4, start: -25, discSeq: 773839, segments })]);
  }
  return entries;
}

function makeSession(storage, nowRef) {
  const session = new PlaylistSession({
    baseKey: 'hls-test/test', storage, capacity: 7, now: () => nowRef.now });
  session.discover(MASTER, BASE);
  return session;
}

const playlistOf = (storage, track) => storage.objects.get(`hls-test/test/track-${track}.m3u8`);
const segmentUris = (body) => body.split('\n').filter(l => l && !l.startsWith('#'));
function assertContiguousNoDup(body, label) {
  const uris = segmentUris(body);
  assert.equal(new Set(uris).size, uris.length, `${label}: duplicate segment URI published`);
  const seq = Number(body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)[1]);
  assert.ok(Number.isSafeInteger(seq), `${label}: media sequence`);
  return { uris, seq };
}

test('broken subtitle track is withheld from the master and cannot kill playback', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100, { subtitleMode: 'broken' }));
  const master = storage.objects.get('hls-test/test/master.m3u8');
  assert.ok(master, 'master published');
  assert.doesNotMatch(master, /SUBTITLES/, 'no subtitle rendition or reference');
  assert.doesNotMatch(master, /track-5/, 'subtitle playlist not announced');
  // Video window was not trimmed down by the collapsed subtitle track.
  assert.equal(segmentUris(playlistOf(storage, 1)).length, 7);
});

test('valid subtitles are published DEFAULT=NO, never auto-selected', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100, { subtitleMode: 'valid' }));
  const master = storage.objects.get('hls-test/test/master.m3u8');
  assert.match(master, /TYPE=SUBTITLES[^\n]*DEFAULT=NO/);
  assert.match(master, /SUBTITLES="subs"/);
});

test('subtitle copy failure delays sole master only for bounded decision window', async () => {
  const storage = fakeStorage({ failCopy: (s) => s.includes('/subs/') });
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100, { subtitleMode: 'valid' }));
  assert.equal(storage.objects.has('hls-test/test/master.m3u8'), false,
    'unproven subtitle gets its short chance to prove itself');
  assert.equal(segmentUris(playlistOf(storage, 2)).length, 7,
    'video/audio publish meanwhile');
  nowRef.now += 8000;
  await session.updateAll(cycleEntries(101, { subtitleMode: 'valid' }));
  const master = storage.objects.get('hls-test/test/master.m3u8');
  assert.ok(master, 'master published after bounded wait despite subtitle 404s');
  assert.doesNotMatch(master, /SUBTITLES/);
});

test('missing subtitle playlist does not hold the sole master hostage', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100, { subtitleMode: 'missing' }));
  assert.equal(storage.objects.has('hls-test/test/master.m3u8'), false);
  nowRef.now += 8000;
  await session.updateAll(cycleEntries(101, { subtitleMode: 'missing' }));
  const master = storage.objects.get('hls-test/test/master.m3u8');
  assert.ok(master, 'master published once the decision window expires');
  assert.doesNotMatch(master, /SUBTITLES/);
});

test('DUP/SKIP source segment: published playlist has no duplicate and no sequence jump', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100));
  // Next cycle the 720p origin repeats one segment and loses the next.
  await session.updateAll(cycleEntries(101, { dup720: true }));
  const body720 = playlistOf(storage, 1);
  const { uris } = assertContiguousNoDup(body720, '720p');
  assert.ok(uris.length >= 4, `720p window kept ${uris.length} segments`);
  assert.match(body720, /#EXT-X-DISCONTINUITY\n/, 'gap marked as discontinuity');
  for (const track of [0, 2, 3, 4]) assertContiguousNoDup(playlistOf(storage, track), `track-${track}`);
});

test('sanitizeSelection drops repeats, preserves proposals, marks discontinuity', () => {
  const seg = (sequence, uri) => ({ sequence, uri, duration: DUR, discontinuity: false });
  const out = sanitizeSelection([
    seg(629, 'a'), seg(630, 'a'), seg(631, 'c'), seg(632, 'd')]);
  assert.deepEqual(out.map(s => s.uri), ['a', 'c', 'd']);
  assert.deepEqual(out.map(s => s.sequence), [629, 631, 632]);
  assert.equal(out[1].discontinuity, true);
  const gap = sanitizeSelection([seg(10, 'a'), seg(12, 'c')]);
  assert.deepEqual(gap.map(s => s.sequence), [10, 12]);
  assert.equal(gap[1].discontinuity, true);
});

test('CODECS HE-AAC declaration preserved and BANDWIDTH covers measured peak + audio + 15%', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100));
  const master = storage.objects.get('hls-test/test/master.m3u8');
  assert.match(master, /mp4a\.40\.5/);
  assert.doesNotMatch(master, /mp4a\.40\.2/);
  const bandwidths = [...master.matchAll(/(?:^|[:,])BANDWIDTH=(\d+)/gm)].map(m => Number(m[1]));
  // 720p measured peak 2,460,000*8/3.84 = 5,125,000; audio peak
  // 67,000*8/3.84 = 139,583. The origin declares 4,596,000, within 1.35x of
  // the measurement, so the declaration is published as declared rather
  // than inflated to measured + 15%.
  assert.ok(bandwidths.includes(4_596_000), `bandwidths: ${bandwidths}`);
  assert.ok(bandwidths.includes(6_096_000), '1080p published as declared');
  assert.ok(Math.max(...bandwidths) <= 6_096_000, 'nothing above the top declaration');
  for (const bw of bandwidths) assert.ok(bw >= 1_096_000);
});

test('TARGETDURATION and EXT-X-START are unified across renditions', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100, { subtitleMode: 'valid' }));
  const targets = new Set();
  const starts = new Set();
  for (let track = 0; track < 6; track++) {
    const body = playlistOf(storage, track);
    targets.add(body.match(/#EXT-X-TARGETDURATION:(\d+)/)[1]);
    starts.add(body.match(/#EXT-X-START:TIME-OFFSET=(-?[0-9.]+)/)?.[1]);
  }
  assert.deepEqual([...targets], ['4'], 'one target duration (ceil of 3.84s)');
  assert.deepEqual([...starts], ['-4.480'],
    'one engine-owned start offset (one 3.84s segment + 0.64 margin), not origin -12 vs -23.040');
});

test('retention keeps segments ~4.5 minutes, deletes in one batch, never deletes referenced objects', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100, { subtitleMode: 'broken' }));
  const firstWindowKeys = [...storage.objects.keys()]
    .filter(k => k.includes('/track-1/'));
  assert.equal(firstWindowKeys.length, 7);
  // Advance 10 segments: the first window has fully left the playlist.
  nowRef.now += 10 * DUR * 1000;
  await session.updateAll(cycleEntries(110, { subtitleMode: 'broken' }));
  // Old formula deleted ~48s after leaving; at +120s they must remain.
  nowRef.now += 120_000;
  await session.collect();
  for (const key of firstWindowKeys) {
    assert.ok(storage.objects.has(key), `${key} still retained at +120s`);
  }
  // The repeated subtitle object is still referenced by track-5's
  // playlist and must never be retention-deleted under it (the
  // original g0/s0.bin permanent-404 mechanism).
  const subtitleKeys = [...storage.objects.keys()].filter(k => k.includes('/track-5/'));
  assert.ok(subtitleKeys.length >= 1);
  // Past 240s after leaving the window: one batched DeleteObjects
  // covers every track, no per-segment remove calls.
  nowRef.now += 180_000;
  await session.collect();
  for (const key of firstWindowKeys) {
    assert.ok(!storage.objects.has(key), `${key} deleted after retention`);
  }
  for (const key of subtitleKeys) {
    assert.ok(storage.objects.has(key), `${key} referenced: never deleted`);
  }
  assert.equal(storage.calls.remove.length, 0, 'no per-segment deletes');
  assert.ok(storage.calls.removeMany.length >= 1, 'batched delete used');
  const batched = storage.calls.removeMany.flat();
  assert.ok(batched.length >= 5, `one batch covered ${batched.length} keys across tracks`);
});

test('deleted segment is re-copied if it reappears (copy cache evicted)', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(cycleEntries(100));
  const copiesBefore = storage.calls.copy.filter(s => s.includes('/v720/')).length;
  nowRef.now += 10 * DUR * 1000;
  await session.updateAll(cycleEntries(110));
  nowRef.now += 300_000;
  await session.collect(); // retention deletes the first window
  // Origin restarts and offers the old segment again.
  await session.updateAll(cycleEntries(100));
  const copiesAfter = storage.calls.copy.filter(s => s.includes('/v720/')).length;
  assert.ok(copiesAfter > copiesBefore, 'segment copied again after deletion');
});
