import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';

// Ahmed's order (2026-12-21): write the master once at the beginning,
// once for the whole stream. These tests pin the consequences:
// complete first master, frozen BANDWIDTH, bounded subtitle decision,
// retry only until the first successful write, and stop/restart.

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara",LANGUAGE="ara",DEFAULT=YES,URI="ara.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="eng",LANGUAGE="eng",DEFAULT=NO,URI="eng.m3u8"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="subs",LANGUAGE="ara",DEFAULT=YES,URI="subs.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1096000,RESOLUTION=640x360,CODECS="avc1.4d4020,mp4a.40.5",AUDIO="audio",SUBTITLES="subs"',
  'v360.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=4596000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.5",AUDIO="audio",SUBTITLES="subs"',
  'v720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=6096000,RESOLUTION=1920x1080,CODECS="avc1.64002a,mp4a.40.5",AUDIO="audio",SUBTITLES="subs"',
  'v1080.m3u8',
].join('\n') + '\n';
const BASE = 'https://origin.example/live/master.m3u8';
const TRACKS = ['ara', 'eng', 'subs', 'v360', 'v720', 'v1080'];

function media(name, first, count = 7) {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:4',
    `#EXT-X-MEDIA-SEQUENCE:${first}`];
  for (let i = first; i < first + count; i++) {
    lines.push('#EXTINF:3.84,', `https://origin.example/${name}/seg-${i}.ts`);
  }
  return lines.join('\n') + '\n';
}

function entries(first, { subtitles = true } = {}) {
  return TRACKS
    .filter(name => subtitles || name !== 'subs')
    .map(name => [`https://origin.example/live/${name}.m3u8`, media(name, first)]);
}

function fakeStorage({ failMasterTimes = 0 } = {}) {
  const objects = new Map();
  const masterPuts = new Map();
  let masterAttempts = 0;
  const bytesFor = source => source.includes('/v1080/') ? 2_940_000
    : source.includes('/v720/') ? 2_460_000
    : source.includes('/v360/') ? 540_000
    : source.includes('/ara/') || source.includes('/eng/') ? 67_000 : 200;
  return {
    objects, masterPuts,
    get masterAttempts() { return masterAttempts; },
    publicUrl: key => `https://cdn.example/${key}`,
    playlistUrl(key) { return this.publicUrl(key); },
    async copy(source, key) {
      objects.set(key, `bytes:${source}`);
      return { uri: this.publicUrl(key), bytes: bytesFor(source) };
    },
    async publish(key, body) {
      if (key.endsWith('/master.m3u8')) {
        masterAttempts++;
        if (masterAttempts <= failMasterTimes) throw new Error('master upload failed');
        masterPuts.set(key, (masterPuts.get(key) ?? 0) + 1);
      }
      objects.set(key, body);
    },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { for (const key of keys) objects.delete(key); },
  };
}

function makeSession(storage, nowRef, baseKey = 'hls-test/once') {
  const session = new PlaylistSession({
    baseKey, storage, capacity: 7, now: () => nowRef.now });
  session.discover(MASTER, BASE);
  return session;
}

test('sole master is complete at start and BANDWIDTH stays frozen for 3 hours', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await session.updateAll(entries(100));

  const key = 'hls-test/once/master.m3u8';
  const soleMaster = storage.objects.get(key);
  assert.ok(soleMaster, 'master written at the start');
  assert.equal(storage.masterPuts.get(key), 1);
  // Every quality and both audios are announced in the only master
  // there will ever be. Subtitles are not published at all, so there
  // is no sixth track and no SUBTITLES reference.
  for (const track of [0, 1, 2, 3, 4]) {
    assert.match(soleMaster, new RegExp(`track-${track}\.m3u8`), `track-${track} announced`);
  }
  assert.doesNotMatch(soleMaster, /track-5/);
  assert.doesNotMatch(soleMaster, /TYPE=SUBTITLES/);
  assert.match(soleMaster, /mp4a\.40\.5/, 'HE-AAC declaration preserved, not rewritten to AAC-LC');
  const bandwidths = [...soleMaster.matchAll(/(?:^|[:,])BANDWIDTH=(\d+)/gm)]
    .map(m => Number(m[1]));
  assert.equal(bandwidths.length, 3);
  assert.ok(bandwidths.every(bw => bw > 0));
  assert.match(soleMaster, /AVERAGE-BANDWIDTH=\d+/);

  // Later peaks, structural drift and three hours of stream time do
  // not rewrite it: BANDWIDTH remains the first-window measurement.
  for (const track of session.tracks.values()) {
    for (let i = 0; i < 50; i++) {
      track.publisher?.bitrateSamples.set(`later-${i}`, 20_000_000 + i);
    }
  }
  for (let cycle = 1; cycle <= 10; cycle++) {
    nowRef.now += 1_080_000; // 18 minutes per cycle, 3 hours total
    await session.updateAll(entries(100 + cycle));
    await session.publishMasterOnce();
  }
  assert.equal(storage.masterPuts.get(key), 1, 'exactly one master Put in 3 hours');
  assert.equal(storage.objects.get(key), soleMaster, 'master body never changes');
});

test('a source without subtitles and one with them publish the same master', async () => {
  const withSubs = fakeStorage();
  const a = makeSession(withSubs, { now: 1_000_000 });
  await a.updateAll(entries(100));
  const withoutSubs = fakeStorage();
  const b = makeSession(withoutSubs, { now: 1_000_000 });
  await b.updateAll(entries(100, { subtitles: false }));
  const masterA = withSubs.objects.get('hls-test/once/master.m3u8');
  const masterB = withoutSubs.objects.get('hls-test/once/master.m3u8');
  assert.ok(masterA && masterB, 'both publish a master on the first cycle');
  assert.equal(masterA, masterB, 'identical master with or without subtitles in the source');
  assert.doesNotMatch(masterA, /SUBTITLES/);
});

test('first master write retries until success, then never writes again', async () => {
  const storage = fakeStorage({ failMasterTimes: 1 });
  const nowRef = { now: 1_000_000 };
  const session = makeSession(storage, nowRef);
  await assert.rejects(session.updateAll(entries(100)), /master upload failed/);
  assert.equal(session.masterPublished, false);
  await session.updateAll(entries(101));
  assert.equal(session.masterPublished, true);
  assert.equal(storage.masterAttempts, 2, 'one failed attempt plus the sole success');
  assert.equal(storage.masterPuts.get('hls-test/once/master.m3u8'), 1);
  nowRef.now += 3 * 3600_000;
  await session.updateAll(entries(102));
  await session.publishMasterOnce();
  assert.equal(storage.masterAttempts, 2, 'no further attempts after success');
});

test('stop deletes the sole master; restart writes one master under a new prefix', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_000_000 };
  const first = makeSession(storage, nowRef, 'hls-test/first');
  await first.updateAll(entries(100));
  assert.equal(storage.masterPuts.get('hls-test/first/master.m3u8'), 1);
  const stopped = await first.cleanup();
  assert.equal(stopped.failed, 0);
  assert.equal(storage.objects.has('hls-test/first/master.m3u8'), false,
    'stop removes the master with the session');
  await first.publishMasterOnce();
  assert.equal(storage.masterPuts.get('hls-test/first/master.m3u8'), 1,
    'closed session cannot rewrite it');

  const second = makeSession(storage, nowRef, 'hls-test/second');
  await second.updateAll(entries(200));
  assert.ok(storage.objects.has('hls-test/second/master.m3u8'));
  assert.equal(storage.masterPuts.get('hls-test/second/master.m3u8'), 1,
    'restarted session writes its own single master');
});
