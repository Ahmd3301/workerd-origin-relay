// Simulation tests for the stream3 field failures: publish gaps
// 7-13s with +2/+3 jumps, MEDIA-SEQUENCE regressions (255->253,
// 274->273, 280->279), generation folder switches g2->g5, fragile
// EXT-X-START -7.680, and BANDWIDTH still 1.4-2.5x measured.
// No network, no R2, no stream: fake storage, fake clock where the
// mechanism is time-based, real timers only for copy/fetch latency.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { TrackPublisher } from '../src/relay/track.mjs';
import { failureBackoffMs, pollSession } from '../src/relay/poll.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000;
const stamp = t => String(Math.round(t * 1e7));
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const MASTER = ['#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara",DEFAULT=YES,URI="audio.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="subs",DEFAULT=YES,URI="subs.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=5750000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"',
  'v720.m3u8'].join('\n') + '\n';
const BASE = 'https://origin.example/live/master.m3u8';
// discover order: variants first (track-0 video), then renditions
// (track-1 audio, track-2 subtitles).

function mediaPlaylist(seq, segments) {
  return ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
    `#EXT-X-MEDIA-SEQUENCE:${seq}`, '#EXT-X-DISCONTINUITY-SEQUENCE:795222',
    ...segments.flatMap(seg => [`#EXTINF:${DUR},`, seg])].join('\n') + '\n';
}

// Video/audio offer segments [from, from+10); audio may be given a
// different (stale) origin window; subtitles are the broken
// one-file-for-every-entry shape from the field.
function entries(from, { audioFrom = from, videoFrom = from } = {}) {
  return [
    ['https://origin.example/live/v720.m3u8', mediaPlaylist(videoFrom,
      range(videoFrom, 10).map(i => `https://origin.example/v720/${stamp(T0 + i * DUR)}.ts`))],
    ['https://origin.example/live/audio.m3u8', mediaPlaylist(12 + audioFrom,
      range(audioFrom, 10).map(i => `https://origin.example/audio/${stamp(T0 + i * DUR + 0.029)}.ts`))],
    ['https://origin.example/live/subs.m3u8', mediaPlaylist(from,
      range(from, 10).map(() => 'https://origin.example/subs/only.vtt'))],
  ];
}

function fakeStorage({ copyDelayMs = () => 0, failCopy = () => false } = {}) {
  const objects = new Map();
  const copyCalls = [];
  const publishLog = [];
  return {
    objects, copyCalls, publishLog,
    publicUrl: key => `https://cdn.example/${key}`,
    async copy(source, key) {
      copyCalls.push(source);
      const delay = copyDelayMs(source);
      if (delay) await sleep(delay);
      if (failCopy(source)) throw new Error(`HTTP 404 ${source}`);
      objects.set(key, 'x');
      return { uri: this.publicUrl(key),
        bytes: source.includes('/audio/')
          ? Math.round(141_000 * DUR / 8)
          : Math.round(2_453_000 * DUR / 8) };
    },
    async publish(key, text) {
      objects.set(key, text);
      publishLog.push({ at: Date.now(), key, body: text });
    },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { keys.forEach(key => objects.delete(key)); },
  };
}

function makeSession(storage, options = {}) {
  const session = new PlaylistSession({
    baseKey: 'hls-test/x', storage, capacity: 7, ...options });
  session.discover(MASTER, BASE);
  return session;
}
const bodyOf = (storage, track) => storage.objects.get(`hls-test/x/track-${track}.m3u8`);
const seqOf = (storage, track) =>
  Number(bodyOf(storage, track).match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)[1]);
const urisOf = (storage, track) =>
  bodyOf(storage, track).split('\n').filter(l => l && !l.startsWith('#'));
const startOf = (storage, track) =>
  Number(bodyOf(storage, track).match(/#EXT-X-START:TIME-OFFSET=(-?[0-9.]+)/)[1]);
const firstPdt = (storage, track) =>
  Date.parse(bodyOf(storage, track).match(/#EXT-X-PROGRAM-DATE-TIME:(\S+)/)[1]);

function assertMonotonic(values, label) {
  for (let i = 1; i < values.length; i++) {
    assert.ok(values[i] >= values[i - 1],
      `${label} regressed: ${values.join(' -> ')}`);
  }
}

test('stale audio playlist: no seq regression, no folder switch, video advances +1/cycle, audio holds then catches up in sync', async () => {
  const storage = fakeStorage();
  const session = makeSession(storage);
  const videoSeqs = [];
  const audioSeqs = [];
  const record = () => { videoSeqs.push(seqOf(storage, 0)); audioSeqs.push(seqOf(storage, 1)); };

  for (let from = 100; from <= 104; from++) { await session.updateAll(entries(from)); record(); }
  // Audio origin window stale by 3, then 3, then fresh again: the
  // exact shape that produced 255->253 and g2->g3 in the field.
  await session.updateAll(entries(105, { audioFrom: 102 })); record();
  await session.updateAll(entries(106, { audioFrom: 103 })); record();
  await session.updateAll(entries(107)); record();
  await session.updateAll(entries(108)); record();

  assertMonotonic(videoSeqs, 'video MEDIA-SEQUENCE');
  assertMonotonic(audioSeqs, 'audio MEDIA-SEQUENCE');
  // Video advanced exactly one segment per cycle, never froze/jumped.
  assert.deepEqual(videoSeqs, range(videoSeqs[0], videoSeqs.length));
  // Audio held while stale, then caught up to the video window.
  assert.equal(audioSeqs.at(-1), videoSeqs.at(-1));
  assert.ok(session.stats.laggingHolds >= 1, 'lagging hold recorded');
  // One folder for the whole session on every track.
  for (const track of [0, 1]) {
    const folders = new Set(urisOf(storage, track).map(u => u.match(/\/(g\d+)\//)[1]));
    assert.deepEqual([...folders], ['g0'], `track-${track} folders`);
    assert.equal(urisOf(storage, track).length, 7, 'window stays 7');
  }
  // Sync after catch-up: first PDT within 50ms, same sequence.
  assert.ok(Math.abs(firstPdt(storage, 0) - firstPdt(storage, 1)) < 50,
    `PDT skew ${Math.abs(firstPdt(storage, 0) - firstPdt(storage, 1))}ms`);
  // Broken subtitle still withheld from the master.
  assert.doesNotMatch(storage.objects.get('hls-test/x/master.m3u8'), /SUBTITLES/);
});

test('all-track source rewind (overlap): held, never regresses, recovers +1', async () => {
  const storage = fakeStorage();
  const session = makeSession(storage);
  const seqs = [];
  for (let from = 100; from <= 104; from++) {
    await session.updateAll(entries(from)); seqs.push(seqOf(storage, 0));
  }
  const publishedBody = bodyOf(storage, 0);
  // Origin rewinds two segments on every track (same URIs).
  assert.equal(await session.updateAll(entries(102)), false);
  assert.equal(bodyOf(storage, 0), publishedBody, 'playlist untouched on rewind');
  seqs.push(seqOf(storage, 0));
  assert.equal(await session.updateAll(entries(103)), false);
  seqs.push(seqOf(storage, 0));
  // Origin recovers past the high-water mark: exactly +1.
  await session.updateAll(entries(105));
  seqs.push(seqOf(storage, 0));
  assertMonotonic(seqs, 'MEDIA-SEQUENCE');
  assert.equal(seqs.at(-1), seqs[4] + 1);
  assert.ok(session.stats.regressionsHeld >= 1);
});

test('origin restart (new content, seq reset): remapped onto continuing numbering with discontinuity, same folder', async () => {
  const storage = fakeStorage();
  const session = makeSession(storage);
  for (let from = 100; from <= 104; from++) await session.updateAll(entries(from));
  const before = seqOf(storage, 0);
  // Restart far behind with disjoint segment URIs/times.
  const restarted = [
    ['https://origin.example/live/v720.m3u8', mediaPlaylist(0,
      range(0, 10).map(i => `https://origin.example/v720/${stamp(T0 - 100000 + i * DUR)}.ts`))],
    ['https://origin.example/live/audio.m3u8', mediaPlaylist(0,
      range(0, 10).map(i => `https://origin.example/audio/${stamp(T0 - 100000 + i * DUR + 0.029)}.ts`))],
    ['https://origin.example/live/subs.m3u8', mediaPlaylist(0,
      range(0, 10).map(() => 'https://origin.example/subs/only.vtt'))],
  ];
  await session.updateAll(restarted);
  const after = seqOf(storage, 0);
  assert.ok(after > before, `seq continues ${before} -> ${after}, never resets`);
  assert.match(bodyOf(storage, 0), /#EXT-X-DISCONTINUITY\n/);
  const folders = new Set(urisOf(storage, 0).map(u => u.match(/\/(g\d+)\//)[1]));
  assert.deepEqual([...folders], ['g0']);
  assert.equal(session.stats.restartsRemapped, 1);
});

test('slow copy on one track: others publish within the copy deadline, slow track catches up next cycle; next segment prefetched', async () => {
  let slowAudio = false;
  const storage = fakeStorage({
    copyDelayMs: source => slowAudio && source.includes('/audio/') ? 300 : 0,
  });
  const session = makeSession(storage, { copyDeadlineMs: 80 });
  await session.updateAll(entries(100));
  await session.updateAll(entries(101));
  const videoBefore = seqOf(storage, 0);

  slowAudio = true;
  const started = Date.now();
  // Video origin window one segment ahead of the publish edge, so
  // its next segment exists to prefetch during this period.
  await session.updateAll(entries(102, { videoFrom: 103 }));
  const cycleMs = Date.now() - started;
  assert.ok(cycleMs < 200, `cycle took ${cycleMs}ms, slow audio copy is 300ms`);
  assert.equal(seqOf(storage, 0), videoBefore + 1, 'video advanced despite slow audio');
  assert.ok(session.stats.copyDeadlineHolds >= 1);
  // Prefetch: the next video segment's copy already started during
  // this segment's period, before the next cycle is even called.
  const nextVideoUri = `https://origin.example/v720/${stamp(T0 + 112 * DUR)}.ts`;
  assert.ok(storage.copyCalls.includes(nextVideoUri),
    'next segment prefetched');

  slowAudio = false;
  await sleep(350); // background audio copy lands in the cache
  await session.updateAll(entries(103));
  assert.equal(seqOf(storage, 1), seqOf(storage, 0), 'audio caught up');
  assert.ok(Math.abs(firstPdt(storage, 0) - firstPdt(storage, 1)) < 50);
});

test('copy failure on one track: others publish, no throw, track recovers; all-core failure throws for poll backoff', async () => {
  let failVideoSegment = null;
  const storage = fakeStorage({
    failCopy: source => failVideoSegment !== null && source === failVideoSegment,
  });
  const session = makeSession(storage);
  await session.updateAll(entries(100));
  await session.updateAll(entries(101));
  const audioBefore = seqOf(storage, 1);
  // The new video segment of the next cycle 404s once.
  failVideoSegment = `https://origin.example/v720/${stamp(T0 + 111 * DUR)}.ts`;
  await session.updateAll(entries(102)); // must not throw
  assert.equal(seqOf(storage, 1), audioBefore + 1, 'audio advanced');
  assert.equal(session.stats.copyFailures, 1);
  failVideoSegment = null;
  await session.updateAll(entries(103));
  assert.equal(seqOf(storage, 0), seqOf(storage, 1), 'video caught up');

  // Every core track failing surfaces an error (poll backs off,
  // capped at one segment period).
  const storage2 = fakeStorage({ failCopy: () => true });
  const session2 = makeSession(storage2);
  await assert.rejects(session2.updateAll(entries(100)), /HTTP 404/);
  assert.equal(failureBackoffMs(1, 3840), 1000);
  assert.equal(failureBackoffMs(2, 3840), 2000);
  assert.equal(failureBackoffMs(3, 3840), 3840, 'capped at one segment period');
  assert.equal(failureBackoffMs(9, 3840), 3840, 'never the 30s ladder while publishing');
  assert.equal(failureBackoffMs(9, null), 30000, 'long ladder only before first segment');
});

test('source delay then jump: START adapts back for joiners, then decays to -7.680 when regular', async () => {
  const storage = fakeStorage();
  let clock = 1_000_000;
  const session = makeSession(storage, { now: () => clock });
  const starts = [];
  const cycle = async (from, advanceMs) => {
    clock += advanceMs;
    await session.updateAll(entries(from));
    starts.push(startOf(storage, 0));
  };
  await cycle(100, 0);
  await cycle(101, 3840);
  await cycle(102, 3840);
  assert.deepEqual(starts, [-7.68, -7.68, -7.68], 'regular: ~8s latency offset');
  // Origin freezes ~2 segment periods, then jumps +3 segments.
  await cycle(105, 3840 * 3);
  await cycle(106, 3840);
  assert.ok(starts.at(-1) <= -11,
    `after irregular publish START=${starts.at(-1)} gives joiners buffer`);
  // Regular publishes decay the extra back to the low-latency offset.
  for (let from = 107; from <= 114; from++) await cycle(from, 3840);
  assert.equal(starts.at(-1), -7.68, 'decayed back to -7.680');
  assert.ok(session.stats.maxPublishGapMs >= 3840 * 3);
});

test('BANDWIDTH from actual samples at stream3 numbers, with AVERAGE-BANDWIDTH and diagnostics', async () => {
  // Declared 5.75M, measured video peak 2.453M, audio peak 0.141M:
  // published = (2.453 + 0.141) * 1.15 = 2.99M (was 5.75M, 2.3x).
  const storage = fakeStorage();
  const session = makeSession(storage);
  await session.updateAll(entries(100));
  const master = storage.objects.get('hls-test/x/master.m3u8');
  const bandwidth = Number(master.match(/(?:^|[:,])BANDWIDTH=(\d+)/m)[1]);
  assert.equal(bandwidth, 2_990_000);
  assert.ok(bandwidth / 2_453_000 < 1.25,
    `published/measured peak ${(bandwidth / 2_453_000).toFixed(2)}x (was 2.34x)`);
  assert.match(master, /AVERAGE-BANDWIDTH=\d+/);
  const [report] = session.bandwidthReport();
  assert.equal(report.declared, 5_750_000);
  assert.ok(report.samples >= 7, `samples ${report.samples}`);
  assert.equal(report.measuredPeak, 2_453_000);
  assert.equal(report.published, 2_990_000);
});

test('bitrate samples: short-EXTINF full-bytes outlier is rejected, not averaged into the peak', () => {
  const track = new TrackPublisher({
    capacity: 7, playlistKey: 't.m3u8',
    storage: { async copy() {}, async publish() {}, async remove() {} } });
  const normal = range(0, 7).map(i => ({
    uri: `https://o/v/${i}.ts`, duration: DUR }));
  const bytes = Math.round(2_453_000 * DUR / 8);
  track.recordBitrateSamples(normal, normal.map(() => ({ bytes })));
  assert.equal(track.sampleCount, 7);
  assert.ok(Math.abs(track.peakBitrate - 2_453_000) < 1000);
  // A truncated segment: half the EXTINF, full bytes -> double rate.
  const outlier = [{ uri: 'https://o/v/short.ts', duration: DUR / 4 },
    ...range(10, 6).map(i => ({ uri: `https://o/v/${i}.ts`, duration: DUR }))];
  track.recordBitrateSamples(outlier, outlier.map(() => ({ bytes })));
  assert.equal(track.rejectedBitrateSamples, 1);
  assert.ok(Math.abs(track.peakBitrate - 2_453_000) < 1000,
    `peak stays measured ${Math.round(track.peakBitrate)}`);
});

test('30 cycles with injected stale/slow/failing audio: video end advances exactly +1 every cycle, seq never regresses', async () => {
  let audioFault = null; // 'stale' handled via entries, 'slow'/'fail' here
  const storage = fakeStorage({
    copyDelayMs: source => audioFault === 'slow' && source.includes('/audio/') ? 250 : 0,
    failCopy: source => audioFault === 'fail' && source.includes('/audio/'),
  });
  const session = makeSession(storage, { copyDeadlineMs: 60 });
  const videoSeqs = [];
  const audioSeqs = [];
  for (let cycle = 0; cycle < 30; cycle++) {
    const from = 100 + cycle;
    audioFault = cycle % 7 === 3 ? 'slow' : cycle % 7 === 5 ? 'fail' : null;
    const stale = cycle % 7 === 1;
    await session.updateAll(entries(from,
      stale ? { audioFrom: from - 3 } : {}));
    videoSeqs.push(seqOf(storage, 0));
    audioSeqs.push(seqOf(storage, 1));
    if (audioFault === 'slow') await sleep(260); // let background copy land
  }
  assertMonotonic(videoSeqs, 'video');
  assertMonotonic(audioSeqs, 'audio');
  assert.deepEqual(videoSeqs, range(videoSeqs[0], 30),
    'video published one segment per cycle for 30 cycles');
  audioFault = null;
  await session.updateAll(entries(130));
  assert.equal(seqOf(storage, 1), seqOf(storage, 0), 'audio ends in sync');
  assert.ok(Math.abs(firstPdt(storage, 0) - firstPdt(storage, 1)) < 50);
});

test('frozen audio rendition stays in the sole master and recovers in place', async () => {
  const master2 = ['#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara",DEFAULT=YES,URI="ara.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="eng",DEFAULT=NO,URI="eng.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5750000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2",AUDIO="audio"',
    'v720.m3u8'].join('\n') + '\n';
  const storage = fakeStorage();
  let clock = 1_000_000;
  const session = new PlaylistSession({
    baseKey: 'hls-test/x', storage, capacity: 7, now: () => clock });
  session.discover(master2, BASE);
  const cycle = (from, engFrom = from) => [
    ['https://origin.example/live/v720.m3u8', mediaPlaylist(from,
      range(from, 10).map(i => `https://origin.example/v720/${stamp(T0 + i * DUR)}.ts`))],
    ['https://origin.example/live/ara.m3u8', mediaPlaylist(12 + from,
      range(from, 10).map(i => `https://origin.example/ara/${stamp(T0 + i * DUR + 0.029)}.ts`))],
    ['https://origin.example/live/eng.m3u8', mediaPlaylist(12 + engFrom,
      range(engFrom, 10).map(i => `https://origin.example/eng/${stamp(T0 + i * DUR + 0.029)}.ts`))],
  ];
  await session.updateAll(cycle(100));
  const soleMaster = storage.objects.get('hls-test/x/master.m3u8');
  assert.match(soleMaster, /NAME="eng"/);
  // English audio freezes; Arabic + video keep advancing.
  for (let from = 101; from <= 105; from++) {
    clock += 3840;
    await session.updateAll(cycle(from, 100));
  }
  clock += 6000;
  await session.updateAll(cycle(106, 100));
  // The master is never rewritten, so the frozen rendition stays
  // announced at its fixed URL; there is no second master to
  // withdraw it from new joiners.
  assert.equal(storage.objects.get('hls-test/x/master.m3u8'), soleMaster);
  assert.match(soleMaster, /NAME="ara"/);
  assert.match(soleMaster, /NAME="eng"/);
  // It recovers and its fixed playlist advances in place.
  clock += 6000;
  await session.updateAll(cycle(107));
  assert.equal(storage.objects.get('hls-test/x/master.m3u8'), soleMaster);
  assert.match(storage.objects.get('hls-test/x/track-2.m3u8'), /#EXT-X-MEDIA-SEQUENCE:/);
});

test('poll: hung first playlist fetch times out and retries instead of freezing the channel', async () => {
  const storage = fakeStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/x', storage, capacity: 7 });
  let videoCalls = 0;
  let cycles = 0;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 900);
  await pollSession({
    session, source: BASE, signal: controller.signal,
    periodMs: 50, playlistTimeoutMs: 50,
    onCycle: () => { cycles++; },
    async readPlaylist(url) {
      if (url.endsWith('master.m3u8')) return MASTER;
      if (url.endsWith('v720.m3u8')) {
        videoCalls++;
        if (videoCalls === 1) await sleep(600); // hung first fetch
        return mediaPlaylist(100,
          range(100, 10).map(i => `https://origin.example/v720/${stamp(T0 + i * DUR)}.ts`));
      }
      if (url.endsWith('audio.m3u8')) {
        return mediaPlaylist(112,
          range(100, 10).map(i => `https://origin.example/audio/${stamp(T0 + i * DUR + 0.029)}.ts`));
      }
      return mediaPlaylist(100, range(100, 10).map(() => 'https://origin.example/subs/only.vtt'));
    },
  });
  assert.ok(videoCalls >= 2, `video fetch retried (${videoCalls} calls)`);
  assert.ok(cycles >= 1, 'publishing cycles ran');
  assert.ok(storage.objects.has('hls-test/x/master.m3u8'), 'master published');
});
