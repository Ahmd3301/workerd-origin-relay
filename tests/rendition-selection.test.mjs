import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayServer } from '../scripts/relay-server.mjs';
import { PlaylistSession, normalizeRenditions, variantSelected } from '../src/relay/session.mjs';

const KEY = 'k'.repeat(40);

async function withServer(options, run) {
  const server = createRelayServer({ relayKey: KEY, upstreamHosts: 'cdn.example.test',
    originHosts: 'player.example.test', ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base); } finally { await new Promise(resolve => server.close(resolve)); }
}

function fakeStart() {
  const starts = [];
  const startHls = async args => {
    starts.push(args);
    return { masterUrl: 'https://cdn.example.test/hls/x/master.m3u8', ready: true,
      done: new Promise(() => {}), stop() {} };
  };
  return { starts, startHls };
}

const body = (extra = {}) => JSON.stringify({
  u: 'https://cdn.example.test/live/master.m3u8',
  o: 'https://player.example.test', ...extra });

test('renditions: absent field keeps the request exactly as before', async () => {
  const { starts, startHls } = fakeStart();
  await withServer({ hlsConfigured: true, startHls }, async base => {
    const res = await fetch(`${base}/hls`, { method: 'POST', headers: { 'x-relay-key': KEY }, body: body() });
    assert.ok(res.status === 200 || res.status === 202, `start accepted (${res.status})`);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].renditions, null);
  });
});

test('renditions: empty or malformed list is refused before a session starts', async () => {
  const { starts, startHls } = fakeStart();
  await withServer({ hlsConfigured: true, startHls }, async base => {
    for (const bad of [[], [{ res: 'big', bw: 1 }], [{ res: '1920x1080', bw: 0 }], 'nope']) {
      const res = await fetch(`${base}/hls`, { method: 'POST', headers: { 'x-relay-key': KEY },
        body: body({ renditions: bad }) });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'invalid_renditions');
    }
    assert.equal(starts.length, 0);
  });
});

test('renditions: changing the set restarts the session, the same set does not', async () => {
  const { starts, startHls } = fakeStart();
  await withServer({ hlsConfigured: true, startHls }, async base => {
    const send = extra => fetch(`${base}/hls`, { method: 'POST', headers: { 'x-relay-key': KEY }, body: body(extra) });
    await send({ renditions: [{ res: '1920x1080', bw: 6096000 }] });
    await send({ renditions: [{ res: '1920x1080', bw: 6096000 }] });
    assert.equal(starts.length, 1, 'same selection keeps the running session');
    await send({ renditions: [{ res: '1280x720', bw: 4596000 }] });
    assert.equal(starts.length, 2, 'a new selection starts a new session');
    await send({});
    assert.equal(starts.length, 3, 'dropping the field (all selected) is also a change');
  });
});

test('renditions: normalize reads the source identity, never an index', () => {
  assert.equal(normalizeRenditions(undefined), null);
  assert.deepEqual(normalizeRenditions([{ res: '1920x1080', bw: '6096000' }]), [{ res: '1920x1080', bw: 6096000 }]);
  assert.deepEqual(normalizeRenditions([{ RESOLUTION: '640x360', BANDWIDTH: 1096000 }]), [{ res: '640x360', bw: 1096000 }]);
  assert.equal(normalizeRenditions([]), undefined);
  assert.equal(normalizeRenditions([{ res: '1920x1080' }]), undefined);
});

function memoryStorage() {
  const files = new Map(); const copies = new Map();
  return { files, copies,
    async copy(srcUri, key) { copies.set(key, (copies.get(key) || 0) + 1); files.set(key, { bytes: 1 }); return `https://cdn.test/${key}`; },
    async publish(key, text) { files.set(key, { text }); return `https://cdn.test/${key}`; },
    playlistUrl(key) { return `https://cdn.test/${key}`; },
    publicUrl(key) { return `https://cdn.test/${key}`; },
    async removeMany(keys) { keys.forEach(k => files.delete(k)); return { deleted: keys.length }; },
    async readSource() { return { body: Buffer.alloc(1), length: 1, contentType: 'video/mp2t' }; } };
}

const MASTER = ['#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="ara",DEFAULT=YES,URI="a1.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",NAME="eng",DEFAULT=NO,URI="a2.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,AUDIO="a"', 'v1.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="b"', 'v2.m3u8'].join('\n');

const media = (n, dur) => ['#EXTM3U', `#EXT-X-TARGETDURATION:${dur}`, '#EXT-X-MEDIA-SEQUENCE:0',
  ...Array.from({ length: n }, (_, i) => `#EXTINF:${dur},\nseg${i}.ts`)].join('\n');

test('renditions: a deselected rendition is never created, copied or declared', async () => {
  const storage = memoryStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/rep', storage, capacity: 4,
    renditions: [{ res: '1920x1080', bw: 6000000 }] });
  const base = 'https://src.test/live/';
  session.discover(MASTER, base + 'master.m3u8');
  assert.deepEqual([...session.tracks.keys()].sort(), ['https://src.test/live/a2.m3u8', 'https://src.test/live/v2.m3u8'],
    'only the kept variant and the audio group it references become tracks');
  await session.updateAll([
    [base + 'v1.m3u8', media(4, 4)], [base + 'v2.m3u8', media(4, 4)],
    [base + 'a1.m3u8', media(4, 4)], [base + 'a2.m3u8', media(4, 4)]]);
  const master = storage.files.get('hls-test/rep/master.m3u8').text;
  assert.match(master, /RESOLUTION=1920x1080/);
  assert.doesNotMatch(master, /RESOLUTION=640x360/, 'deselected variant is not declared');
  assert.doesNotMatch(master, /GROUP-ID="a"/, 'audio group of a deselected variant is dropped');
  assert.match(master, /GROUP-ID="b"/);
  const copied = [...storage.copies.keys()];
  assert.ok(!copied.some(k => k.includes('track-2')), 'no object is written for the deselected rendition');
});

test('renditions: a selection matching no variant is refused, not silently widened', () => {
  const session = new PlaylistSession({ baseKey: 'hls-test/rep', storage: memoryStorage(),
    renditions: [{ res: '3840x2160', bw: 99999999 }] });
  assert.throws(() => session.discover(MASTER, 'https://src.test/live/master.m3u8'),
    /No variant matches/);
});

test('renditions: all selected is untouched by the feature', () => {
  const session = new PlaylistSession({ baseKey: 'hls-test/rep', storage: memoryStorage() });
  const urls = session.discover(MASTER, 'https://src.test/live/master.m3u8');
  assert.equal(urls.length, 4);
  assert.equal(session.master.variants.length, 2);
  assert.equal(session.master.renditions.length, 2);
});

const MASTER_AUDIO = ['#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara 1",LANGUAGE="ara",DEFAULT=YES,URI="a1.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="eng 2",LANGUAGE="eng",DEFAULT=NO,URI="a2.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="audio"', 'v2.m3u8'].join('\n');

test('audios: a deselected audio rendition is never created, copied or declared', async () => {
  const storage = memoryStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/rep', storage, capacity: 4,
    audios: [{ lang: 'ara', name: 'ara 1' }] });
  const base = 'https://src.test/live/';
  session.discover(MASTER_AUDIO, base + 'master.m3u8');
  assert.deepEqual([...session.tracks.keys()].sort(), ['https://src.test/live/a1.m3u8', 'https://src.test/live/v2.m3u8']);
  await session.updateAll([[base + 'v2.m3u8', media(4, 4)], [base + 'a1.m3u8', media(4, 4)], [base + 'a2.m3u8', media(4, 4)]]);
  const master = storage.files.get('hls-test/rep/master.m3u8').text;
  assert.match(master, /NAME="ara 1"/);
  assert.doesNotMatch(master, /NAME="eng 2"/, 'deselected audio is not declared');
  assert.match(master, /AUDIO="audio"/, 'the group still has a rendition, so variants keep pointing at it');
  assert.ok(![...storage.copies.keys()].some(k => k.includes('track-2')), 'nothing is copied for the deselected audio');
});

test('audios: a group emptied by the selection is not advertised at all', async () => {
  const storage = memoryStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/rep', storage, capacity: 4,
    audios: [{ lang: 'ara', name: 'ara 1' }] });
  const onlyOne = ['#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="ara 1",LANGUAGE="ara",DEFAULT=YES,URI="a1.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="audio"', 'v2.m3u8'].join('\n');
  session.discover(onlyOne, 'https://src.test/live/master.m3u8');
  // Deselect the only rendition of the group: the variant must stop
  // advertising an audio group that no longer exists.
  const pruned = new PlaylistSession({ baseKey: 'hls-test/rep2', storage, capacity: 4,
    audios: [{ lang: 'eng', name: 'eng 2' }] });
  pruned.discover(onlyOne, 'https://src.test/live/master.m3u8');
  assert.equal(pruned.master.renditions.length, 0);
  assert.equal(pruned.master.variants[0].attrs.AUDIO, undefined);
  assert.equal(pruned.tracks.size, 1, 'only the video track remains');
});

test('audios: absent field and a source without separate audio are untouched', () => {
  const plain = new PlaylistSession({ baseKey: 'hls-test/rep', storage: memoryStorage() });
  plain.discover(MASTER_AUDIO, 'https://src.test/live/master.m3u8');
  assert.equal(plain.master.renditions.length, 2);
  assert.equal(plain.tracks.size, 3);
  const muxed = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=12128000,RESOLUTION=1920x1080', 'v.css'].join('\n');
  const session = new PlaylistSession({ baseKey: 'hls-test/rep3', storage: memoryStorage(),
    renditions: [{ res: '1920x1080', bw: 12128000 }], audios: [{ lang: 'ara', name: 'ara 1' }] });
  session.discover(muxed, 'https://src.test/live/master.css');
  assert.equal(session.master.renditions.length, 0);
  assert.equal(session.tracks.size, 1);
});

test('audios: invalid list is refused before a session starts', async () => {
  const { starts, startHls } = fakeStart();
  await withServer({ hlsConfigured: true, startHls }, async base => {
    for (const bad of [[], [{}], [{ name: 123 }], 'nope']) {
      const res = await fetch(`${base}/hls`, { method: 'POST', headers: { 'x-relay-key': KEY },
        body: body({ audios: bad }) });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'invalid_audios');
    }
    assert.equal(starts.length, 0);
  });
});

const FOUR_SAME_NAME = ['#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="alt",NAME="Alternate Audio",LANGUAGE="ara",DEFAULT=YES,URI="a1.css"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="alt",NAME="Alternate Audio",LANGUAGE="und",DEFAULT=NO,URI="a2.css"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="alt",NAME="Alternate Audio",LANGUAGE="und",DEFAULT=NO,URI="a3.css"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="alt",NAME="Alternate Audio",LANGUAGE="und",DEFAULT=NO,URI="a4.css"',
  '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="alt"', 'v2.css'].join('\n');

test('audios: identically named tracks are told apart by URI', async () => {
  const storage = memoryStorage();
  const session = new PlaylistSession({ baseKey: 'hls-test/rep', storage, capacity: 4,
    audios: [{ lang: 'und', name: 'Alternate Audio', uri: 'a3.css' }] });
  const base = 'https://src.test/live/';
  session.discover(FOUR_SAME_NAME, base + 'master.css');
  assert.deepEqual([...session.tracks.keys()].sort(),
    ['https://src.test/live/a3.css', 'https://src.test/live/v2.css'],
    'exactly one audio track is created, the one whose URI was kept');
  await session.updateAll([[base + 'v2.css', media(4, 4)], [base + 'a1.css', media(4, 4)],
    [base + 'a2.css', media(4, 4)], [base + 'a3.css', media(4, 4)], [base + 'a4.css', media(4, 4)]]);
  const master = storage.files.get('hls-test/rep/master.m3u8').text;
  const mediaLines = master.split('\n').filter(l => l.startsWith('#EXT-X-MEDIA:'));
  assert.equal(mediaLines.length, 1, 'only one EXT-X-MEDIA entry survives');
  assert.match(mediaLines[0], /URI="https:\/\/cdn\.test\/hls-test\/rep\/track-1\.m3u8"/);
  assert.match(master, /AUDIO="alt"/, 'the group is still referenced by the variant');
  const copiedTracks = new Set([...storage.copies.keys()].map(k => (k.match(/track-(\d+)\//) || [])[1]));
  assert.equal(copiedTracks.size, 2, 'copies exist for the video track and the one kept audio track only');
});

test('audios: lang+name fallback is only reachable without a URI', () => {
  const muxed = ['#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="alt",NAME="Alternate Audio",LANGUAGE="ara"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="alt"', 'v2.css'].join('\n');
  const session = new PlaylistSession({ baseKey: 'hls-test/rep4', storage: memoryStorage(),
    audios: [{ lang: 'ara', name: 'Alternate Audio' }] });
  session.discover(muxed, 'https://src.test/live/master.css');
  assert.equal(session.master.renditions.length, 1, 'a URI-less rendition is matched by lang+name');
  assert.equal(session.tracks.size, 1, 'and it has no track of its own, since it is muxed in the variant');
});

test('window: a source whose subtitle playlist repeats one URI is sized by its video', async () => {
  const storage = memoryStorage();
  const master = ['#EXTM3U',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="cc",LANGUAGE="ara",DEFAULT=YES,URI="s.css"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6096000,RESOLUTION=1920x1080,SUBTITLES="subs"', 'v.css'].join('\n');
  const session = new PlaylistSession({ baseKey: 'hls-test/win', storage, capacity: null });
  const base = 'https://src.test/live/';
  session.discover(master, base + 'master.css');
  const video = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:0',
    ...Array.from({ length: 15 }, (_, i) => `#EXTINF:3.84,\nv${i}.ts`)].join('\n');
  const subs = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:0',
    ...Array.from({ length: 15 }, () => '#EXTINF:3.84,\n0.vtt')].join('\n');
  await session.updateAll([[base + 'v.css', video], [base + 's.css', subs]]);
  const vp = storage.files.get('hls-test/win/track-0.m3u8').text;
  assert.equal((vp.match(/#EXTINF/g) || []).length, 15, 'the video window follows the source, not the side track');
  // Subtitles are not published at all now: no playlist, no copy, and
  // the master carries neither the group nor the SUBTITLES attribute.
  assert.equal(storage.files.has('hls-test/win/track-1.m3u8'), false, 'no subtitle playlist');
  const winMaster = storage.files.get('hls-test/win/master.m3u8').text;
  assert.doesNotMatch(winMaster, /SUBTITLES/);
  assert.ok(![...storage.copies.keys()].some(k => k.includes('.vtt')), 'no subtitle object copied');
});
