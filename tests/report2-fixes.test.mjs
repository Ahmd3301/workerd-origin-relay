// Field report 2026-12-21 (binlab HLS, streams A/B): duplicate
// ara/eng audio, BANDWIDTH understated from a quiet first window,
// CODECS HE-AAC rewritten to AAC-LC, 360p 25fps beside 50fps,
// discontinuity counter 881941, TARGETDURATION 5 vs 4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession, correctedBandwidth, averageBandwidth }
  from '../src/relay/session.mjs';
import { inspectSegment, audioFingerprint, countVideoFrames }
  from '../src/hls/inspect.mjs';

const DUR = 3.84;
const T0 = 1_700_000_000;
const stamp = (t) => String(Math.round(t * 1e7));
const range = (from, count) => Array.from({ length: count }, (_, k) => from + k);

function tsPacket(pid, payload, pusi = false) {
  const packet = Buffer.alloc(188, 0xff);
  packet[0] = 0x47;
  packet[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  packet[2] = pid & 0xff;
  packet[3] = 0x10;
  payload.copy(packet, 4);
  return packet;
}

function syntheticTs({ audioFrames, videoFrames }) {
  const pat = Buffer.from([0, 0, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0x00,
    0, 0, 0, 0]);
  const pmt = Buffer.from([0, 2, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0x01,
    0xf0, 0, 0x1b, 0xe1, 0x01, 0xf0, 0, 0x0f, 0xe1, 0x02, 0xf0, 0,
    0, 0, 0, 0]);
  const pes = (streamId, data) => Buffer.concat([
    Buffer.from([0, 0, 1, streamId, 0, 0, 0x80, 0x80, 5, 0, 0, 0, 0, 0]),
    data]);
  const adts = (seed) => {
    const frame = Buffer.alloc(20, seed);
    frame[0] = 0xff; frame[1] = 0xf1; frame[2] = 0x4c;
    frame[3] = 0x80 | ((20 >> 11) & 3);
    frame[4] = (20 >> 3) & 0xff;
    frame[5] = ((20 & 7) << 5) | 0x1f;
    return frame;
  };
  const audio = Buffer.concat(range(0, audioFrames).map(i => adts(i + 1)));
  const video = Buffer.concat(range(0, videoFrames).map(() =>
    Buffer.from([0, 0, 0, 1, 0x65, 0x80, 0x84, 0x00])));
  const split = (pid, data) => {
    const packets = [];
    for (let i = 0; i < data.length; i += 184) {
      packets.push(tsPacket(pid, data.subarray(i, i + 184), i === 0));
    }
    return packets;
  };
  return Buffer.concat([
    tsPacket(0, pat, true), tsPacket(0x100, pmt, true),
    ...split(0x102, pes(0xc0, audio)),
    ...split(0x101, pes(0xe0, video)),
  ]);
}

test('inspect: same AAC frames fingerprint identically, different audio does not', () => {
  const a = inspectSegment(syntheticTs({ audioFrames: 4, videoFrames: 96 }));
  const b = inspectSegment(syntheticTs({ audioFrames: 4, videoFrames: 192 }));
  assert.equal(a.audioFingerprint, b.audioFingerprint);
  assert.equal(a.videoFrames, 96);
  assert.equal(b.videoFrames, 192);
  assert.notEqual(audioFingerprint(Buffer.from([1, 2, 3])),
    audioFingerprint(Buffer.from([4, 5, 6])));
  assert.equal(countVideoFrames(Buffer.from([0, 0, 1, 0x09, 0xf0,
    0, 0, 1, 0x09, 0xf0])), 2);
  assert.equal(inspectSegment(Buffer.from('not ts')), null);
});

test('BANDWIDTH/AVERAGE: quiet first window cannot understate (stream B numbers)', () => {
  // B 720p: declared 4.596M, first-window measured total peak
  // 4.43M/1.15 = 3.852M, later segment 5.18M video alone.
  const publisher = { peakBitrate: 3_712_000, averageBitrate: 3_190_000,
    sampleCount: 7 };
  // The declaration (4.596M) is within 1.35x of the quiet first window, so it
  // is published verbatim: the quiet stretch can no longer understate the
  // value, and nothing is inflated above what the origin declares.
  const published = correctedBandwidth(
    { RESOLUTION: '1280x720', BANDWIDTH: '4596000' }, publisher, 140_000);
  assert.equal(published, 4_596_000);
  const average = averageBandwidth({ BANDWIDTH: '4596000' }, publisher, 140_000);
  assert.equal(average, 4_140_000); // declared * 0.9, was 3.33M
  // Inflated declaration (Madrid) still ignored.
  assert.equal(correctedBandwidth(
    { RESOLUTION: '1920x1080', BANDWIDTH: '7940000' },
    { peakBitrate: 3_650_000, sampleCount: 7 }, 140_000), 4_360_000);
});

function fakeStorage(inspectFor) {
  const objects = new Map();
  return {
    objects,
    publicUrl: (key) => `https://cdn.example/${key}`,
    async copy(source, key) {
      objects.set(key, `bytes:${source}`);
      return { uri: this.publicUrl(key), bytes: 67_000,
        inspect: inspectFor(source) };
    },
    async publish(key, text) { objects.set(key, text); },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { for (const key of keys) objects.delete(key); },
  };
}

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara 1",LANGUAGE="ara",DEFAULT=YES,AUTOSELECT=YES,URI="ara.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="eng 2",LANGUAGE="eng",DEFAULT=NO,AUTOSELECT=YES,URI="eng.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1096000,RESOLUTION=640x360,CODECS="avc1.4d4020,mp4a.40.5",AUDIO="audio"',
  'v360.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=6096000,RESOLUTION=1920x1080,CODECS="avc1.64002a,mp4a.40.5",AUDIO="audio"',
  'v1080.m3u8',
].join('\n') + '\n';
const BASE = 'https://origin.example/live/master.m3u8';

function media(segments, { ds = 881941, target = 6 } = {}) {
  return ['#EXTM3U', `#EXT-X-TARGETDURATION:${target}`,
    '#EXT-X-MEDIA-SEQUENCE:100', `#EXT-X-DISCONTINUITY-SEQUENCE:${ds}`,
    ...segments.flatMap(uri => [`#EXTINF:${DUR},`, uri])].join('\n') + '\n';
}

function entries(from) {
  const seg = (dir, offset = 0) => range(from, 10)
    .map(i => `https://origin.example/${dir}/${stamp(T0 + i * DUR + offset)}.ts`);
  return [
    ['https://origin.example/live/v360.m3u8', media(seg('v360'))],
    ['https://origin.example/live/v1080.m3u8', media(seg('v1080'))],
    ['https://origin.example/live/ara.m3u8', media(seg('ara', 0.029))],
    ['https://origin.example/live/eng.m3u8', media(seg('eng', 0.029))],
  ];
}

test('duplicate eng audio dropped from sole master and disabled; FRAME-RATE declared; DS normalized; TARGETDURATION 4', async () => {
  const storage = fakeStorage((source) => {
    if (source.includes('/ara/') || source.includes('/eng/')) {
      const seq = source.match(/(\d{17})/)[1];
      return { audioFingerprint: `fp-${seq}` };
    }
    if (source.includes('/v360/')) return { videoFrames: 96 };
    if (source.includes('/v1080/')) return { videoFrames: 192 };
    return null;
  });
  const session = new PlaylistSession({
    baseKey: 'hls-test/report2', storage, capacity: 7, now: () => 1_000_000 });
  session.discover(MASTER, BASE);
  await session.updateAll(entries(100));
  const master = storage.objects.get('hls-test/report2/master.m3u8');
  assert.match(master, /NAME="ara 1"/);
  assert.doesNotMatch(master, /eng 2/, 'duplicate language rendition dropped');
  assert.ok(session.disabledTracks.has('https://origin.example/live/eng.m3u8'));
  assert.match(master, /FRAME-RATE=25(,|\n)/);
  assert.match(master, /FRAME-RATE=50(,|\n)/);
  assert.match(master, /mp4a\.40\.5/);
  for (let track = 0; track < 4; track++) {
    const body = storage.objects.get(`hls-test/report2/track-${track}.m3u8`);
    if (!body) continue;
    assert.match(body, /#EXT-X-TARGETDURATION:4\n/);
    assert.match(body, /#EXT-X-DISCONTINUITY-SEQUENCE:0\n/);
  }
});

test('distinct eng audio is kept', async () => {
  const storage = fakeStorage((source) => {
    const seq = source.match(/(\d{17})/)?.[1] ?? 'x';
    if (source.includes('/ara/')) return { audioFingerprint: `ara-${seq}` };
    if (source.includes('/eng/')) return { audioFingerprint: `eng-${seq}` };
    return null;
  });
  const session = new PlaylistSession({
    baseKey: 'hls-test/report2b', storage, capacity: 7, now: () => 1_000_000 });
  session.discover(MASTER, BASE);
  await session.updateAll(entries(100));
  const master = storage.objects.get('hls-test/report2b/master.m3u8');
  assert.match(master, /NAME="ara 1"/);
  assert.match(master, /NAME="eng 2"/);
  assert.equal(session.disabledTracks.size, 0);
});
