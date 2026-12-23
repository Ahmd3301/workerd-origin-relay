import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { pollSession } from '../src/relay/poll.mjs';

// Ahmed's order (2026-12-21): a long VOD (3273 segments, window 30
// chosen in the bot) must play from its beginning like a live
// channel inside the chosen window and loop at the end, instead of
// publishing its last 7 segments once and dying when the bot's R2
// sweep deleted the static playlists ~4 minutes later.

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara",LANGUAGE="ara",DEFAULT=YES,URI="ara.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="und",LANGUAGE="und",DEFAULT=NO,URI="und.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2439000,RESOLUTION=640x360,CODECS="avc1.64001f,mp4a.40.2",AUDIO="audio"',
  'v360.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=5299000,RESOLUTION=1280x720,CODECS="avc1.640028,mp4a.40.2",AUDIO="audio"',
  'v720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=10831000,RESOLUTION=1920x1080,CODECS="avc1.640032,mp4a.40.2",AUDIO="audio"',
  'v1080.m3u8',
].join('\n') + '\n';
const BASE = 'https://origin.example/vod/master.m3u8';
const TRACKS = ['ara', 'und', 'v360', 'v720', 'v1080'];
const COUNT = 3273;
const DUR = 2;

function vodMedia(name, count = COUNT) {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2',
    '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MEDIA-SEQUENCE:0'];
  for (let i = 0; i < count; i++) {
    lines.push(`#EXTINF:${DUR.toFixed(6)},`,
      `https://origin.example/vod/${name}/seg-${i}.m4s`);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

function entries(count = COUNT) {
  return TRACKS.map(name =>
    [`https://origin.example/vod/${name}.m3u8`, vodMedia(name, count)]);
}

function fakeStorage() {
  const objects = new Map();
  const bytesFor = source => source.includes('/v1080/') ? 526_000
    : source.includes('/v720/') ? 298_000
    : source.includes('/v360/') ? 98_000 : 22_400;
  return {
    objects,
    publicUrl: key => `https://cdn.example/${key}`,
    playlistUrl(key) { return this.publicUrl(key); },
    async copy(source, key) {
      objects.set(key, `bytes:${source}`);
      return { uri: this.publicUrl(key), bytes: bytesFor(source) };
    },
    async publish(key, body) { objects.set(key, body); },
    async remove(key) { objects.delete(key); },
    async removeMany(keys) { for (const key of keys) objects.delete(key); },
  };
}

function playlistInfo(body) {
  const lines = body.split('\n');
  return {
    sequence: Number(lines.find(l => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'))
      .split(':')[1]),
    discontinuitySequence: Number(lines
      .find(l => l.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')).split(':')[1]),
    segments: lines.filter(l => l.startsWith('https://')),
    pdts: lines.filter(l => l.startsWith('#EXT-X-PROGRAM-DATE-TIME:'))
      .map(l => Date.parse(l.slice(25))),
    discontinuities: lines.filter(l => l === '#EXT-X-DISCONTINUITY').length,
    ended: body.includes('#EXT-X-ENDLIST'),
    start: lines.find(l => l.startsWith('#EXT-X-START:')) ?? null,
  };
}

function makeSession(storage, nowRef, opts = {}) {
  const session = new PlaylistSession({
    baseKey: 'hls-test/vod', storage, capacity: 30,
    now: () => nowRef.now, virtualLive: true,
    virtualStartMs: nowRef.now, ...opts });
  session.discover(MASTER, BASE);
  return session;
}

test('long VOD starts at the beginning inside the chosen 30 window', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_700_000_000_000 };
  const session = makeSession(storage, nowRef);
  const all = entries();
  assert.equal(await session.updateAll(all), true);
  assert.equal(session.vodMode, true);
  assert.equal(session.staticSource, true);

  for (let track = 0; track < TRACKS.length; track++) {
    const body = storage.objects.get(`hls-test/vod/track-${track}.m3u8`);
    assert.ok(body, `track-${track} playlist published`);
    const info = playlistInfo(body);
    assert.equal(info.segments.length, 30, `track-${track} window is 30`);
    assert.equal(info.sequence, 0);
    assert.equal(info.ended, false, 'no ENDLIST: it behaves live');
    // Two segments of lead now, as on the live path (2 x 2.0s segments).
    assert.match(info.start, /TIME-OFFSET=-4\.000/);
  }
  // First window is the asset beginning, not its tail.
  const video = storage.objects.get('hls-test/vod/track-4.m3u8');
  assert.equal((video.match(/g0\/[0-9a-f]{16}\.m4s/g) ?? []).length, 30);
  assert.doesNotMatch(video, /g0\/s\d+-/);
  // Master written once, all renditions announced.
  const master = storage.objects.get('hls-test/vod/master.m3u8');
  assert.ok(master);
  for (let track = 0; track < TRACKS.length; track++) {
    assert.match(master, new RegExp(`track-${track}\\.m3u8`));
  }

  // Real-time pace: one segment per segment duration, audio/video
  // on the same sequence with identical PDT (sync).
  nowRef.now += DUR * 1000;
  assert.equal(await session.updateAll(all), true);
  const audio = playlistInfo(storage.objects.get('hls-test/vod/track-0.m3u8'));
  const video2 = playlistInfo(storage.objects.get('hls-test/vod/track-4.m3u8'));
  assert.equal(audio.sequence, 1);
  assert.equal(video2.sequence, 1);
  assert.equal(audio.segments.length, 30);
  assert.equal(video2.segments.length, 30);
  assert.equal(audio.pdts[0], video2.pdts[0]);
  assert.equal(audio.pdts.at(-1), video2.pdts.at(-1));

  // Same instant again: no advance, no republication churn.
  assert.equal(await session.updateAll(all), false);
});

test('VOD loops at the end: discontinuity, monotonic sequence, playlists stay alive', async () => {
  const storage = fakeStorage();
  const start = 1_700_000_000_000;
  const nowRef = { now: start };
  const session = makeSession(storage, nowRef);
  const all = entries();
  await session.updateAll(all);
  const firstSequence = playlistInfo(
    storage.objects.get('hls-test/vod/track-4.m3u8')).sequence;

  // Jump to just before the asset end (total 6546s; the window
  // offset adds 58s of elapsed), then cross the loop point.
  nowRef.now = start + (COUNT * DUR - 58 - 4) * 1000;
  assert.equal(await session.updateAll(all), true);
  let info = playlistInfo(storage.objects.get('hls-test/vod/track-4.m3u8'));
  assert.equal(info.segments.length, 30);
  assert.ok(info.sequence > firstSequence);

  nowRef.now += 6 * 1000; // crosses the end into the next loop
  assert.equal(await session.updateAll(all), true);
  info = playlistInfo(storage.objects.get('hls-test/vod/track-4.m3u8'));
  assert.equal(info.segments.length, 30, 'window stays full across the loop');
  assert.equal(info.discontinuities, 1, 'one discontinuity at the wrap');
  assert.equal(info.ended, false);
  // Wrapped segments are the asset beginning again.
  const body = storage.objects.get('hls-test/vod/track-4.m3u8');
  assert.match(body, /g0\/[0-9a-f]{16}\.m4s/);
  const seqAtWrap = info.sequence;

  // Keeps advancing after the loop, sequence never goes backwards,
  // and every track playlist object still exists (never dies).
  for (let i = 0; i < 5; i++) {
    nowRef.now += DUR * 1000;
    assert.equal(await session.updateAll(all), true);
    info = playlistInfo(storage.objects.get('hls-test/vod/track-4.m3u8'));
    assert.equal(info.sequence, seqAtWrap + i + 1);
    assert.equal(info.segments.length, 30);
    for (let track = 0; track < TRACKS.length; track++) {
      assert.ok(storage.objects.has(`hls-test/vod/track-${track}.m3u8`),
        `track-${track} playlist alive after loop`);
    }
  }
  // Audio stayed in sync across the wrap.
  const audio = playlistInfo(storage.objects.get('hls-test/vod/track-0.m3u8'));
  assert.equal(audio.sequence, info.sequence);
  assert.equal(audio.pdts[0], info.pdts[0]);
});

test('position resumes from vliveStart after a restart', async () => {
  const storage = fakeStorage();
  const start = 1_700_000_000_000;
  // Restart 1000s into the asset: first window is around segment
  // 500, not back at the beginning and not at the tail.
  const nowRef = { now: start + 1000 * 1000 };
  const session = makeSession(storage, nowRef, { virtualStartMs: start });
  await session.updateAll(entries());
  const info = playlistInfo(storage.objects.get('hls-test/vod/track-4.m3u8'));
  assert.equal(info.segments.length, 30);
  const track = [...session.tracks.values()]
    .find(t => t.source.endsWith('/v1080.m3u8'));
  assert.match(track.publisher.window.segments[0].sourceUri, /seg-500\.m4s$/);
  assert.match(track.publisher.window.segments.at(-1).sourceUri, /seg-529\.m4s$/);
});

test('explicit virtualLive=false keeps ended behaviour', async () => {
  const storage = fakeStorage();
  const nowRef = { now: 1_700_000_000_000 };
  const session = makeSession(storage, nowRef, { virtualLive: false });
  await session.updateAll(entries());
  assert.equal(session.vodMode, false);
});

test('poll loop does not refetch static VOD playlists every cycle', async () => {
  const storage = fakeStorage();
  const nowRef = { now: Date.now() };
  const session = new PlaylistSession({
    baseKey: 'hls-test/vodpoll', storage, capacity: 30,
    virtualLive: true, virtualStartMs: nowRef.now });
  const texts = new Map(entries(400));
  texts.set(BASE, MASTER);
  let fetches = 0;
  const controller = new AbortController();
  const done = pollSession({
    session, source: BASE, signal: controller.signal, periodMs: 10,
    readPlaylist: async url => { fetches++; return texts.get(url); },
  });
  await new Promise(resolve => setTimeout(resolve, 150));
  controller.abort();
  await done;
  // Master + one fetch per track, then reuse: not one per cycle.
  assert.equal(fetches, 1 + TRACKS.length);
  assert.ok(storage.objects.has('hls-test/vodpoll/master.m3u8'));
  const info = playlistInfo(storage.objects.get('hls-test/vodpoll/track-4.m3u8'));
  assert.equal(info.segments.length, 30);
});

test('relay passes bot window/virtual-live and replaces session on window change', async () => {
  const { createRelayServer } = await import('../scripts/relay-server.mjs');
  const starts = [];
  const startHls = async (opts) => {
    const session = {
      masterUrl: `https://cdn.example/hls/${starts.length}/master.m3u8`,
      ready: true, done: new Promise(() => {}), stopped: false,
      stop() { this.stopped = true; },
    };
    starts.push({ ...opts, session });
    return session;
  };
  const server = createRelayServer({
    relayKey: 'k'.repeat(40), hlsConfigured: true, startHls });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'x-relay-key': 'k'.repeat(40),
    'content-type': 'application/json' };
  const post = body => fetch(`${base}/hls`,
    { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const vod = { id: 'vb', u: 'https://origin.example/vod/master.m3u8',
      o: '', capacity: 30, virtualLive: true, vliveStart: 1700000000000 };
    assert.equal((await post(vod)).status, 202);
    assert.equal(starts[0].capacity, 30);
    assert.equal(starts[0].virtualLive, true);
    assert.equal(starts[0].virtualStartMs, 1700000000000);
    // Same choice again: no restart.
    assert.equal((await post(vod)).status, 200);
    assert.equal(starts.length, 1);
    // Ahmed edits the window in the bot: session is replaced.
    assert.equal((await post({ ...vod, capacity: 15 })).status, 202);
    assert.equal(starts.length, 2);
    assert.equal(starts[0].session.stopped, true);
    assert.equal(starts[1].capacity, 15);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
