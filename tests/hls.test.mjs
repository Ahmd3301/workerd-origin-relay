import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAttributes, parseMaster, parseMedia } from '../src/hls/playlist.mjs';
import { SegmentWindow, renderMedia, renderMaster } from '../src/hls/window.mjs';
import { TrackPublisher } from '../src/relay/track.mjs';
import { PlaylistSession } from '../src/relay/session.mjs';
import { pollSession } from '../src/relay/poll.mjs';

function media(first, count, extra = '') {
  return parseMedia(['#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${first}`,
    ...Array.from({ length: count }, (_, i) => `#EXTINF:3.84,\nseg-${first + i}.ts`), extra].join('\n'),
  'https://example.test/live/index.m3u8');
}

test('master preserves video and audio attributes and resolves relative URIs', () => {
  const master = parseMaster('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="ar.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="avc1.4d,mp4a.40",AUDIO="a"\nv.m3u8',
    'https://example.test/live/master.m3u8');
  assert.equal(master.variants[0].attrs.CODECS, 'avc1.4d,mp4a.40');
  assert.equal(master.renditions[0].uri, 'https://example.test/live/ar.m3u8');
  const output = renderMaster(master, () => 'https://cdn.test/v', () => 'https://cdn.test/a');
  assert.match(output, /CODECS="avc1.4d,mp4a.40"/);
  assert.equal(parseMaster(output, 'https://cdn.test/master').variants.length, 1);
  assert.deepEqual(parseAttributes('A=1,B="x,y"'), { A: '1', B: 'x,y' });
});

test('window grows before evicting and preserves discontinuity numbering', () => {
  const window = new SegmentWindow(2);
  assert.equal(window.append({ uri: 'a', duration: 4, discontinuity: true }).length, 0);
  window.append({ uri: 'b', duration: 4 });
  assert.equal(window.append({ uri: 'c', duration: 4 })[0].uri, 'a');
  assert.match(renderMedia(window), /#EXT-X-MEDIA-SEQUENCE:1/);
  assert.match(renderMedia(window), /#EXT-X-DISCONTINUITY-SEQUENCE:1/);
});

test('publisher starts at latest, fills, publishes before collecting', async () => {
  const events = [];
  let clock = 0;
  const storage = {
    async copy(uri, key) { events.push(['copy', key]); return 'https://cdn.test/' + key; },
    async publish(key, body) { events.push(['publish', body]); },
    async remove(key) { events.push(['remove', key]); },
  };
  const track = new TrackPublisher({ capacity: 2, playlistKey: 'video', storage, now: () => clock });
  await track.update(media(10, 3));
  assert.equal(track.window.segments.length, 1);
  assert.equal(track.lastSource.sequence, 12);
  await track.update(media(11, 3));
  await track.update(media(12, 3));
  assert.equal(track.window.segments.length, 2);
  assert.equal(await track.update(media(12, 3)), false);
  await track.collect();
  assert.equal(events.filter(([type]) => type === 'remove').length, 0);
  clock = 30000;
  await track.collect();
  assert.equal(events.filter(([type]) => type === 'remove').length, 0);
  // Retention is 240s after a segment leaves the window.
  clock = 240001;
  await track.collect();
  assert.equal(events.filter(([type]) => type === 'remove').length, 1);
});

test('failed publication leaves the last successful window intact', async () => {
  let fail = false;
  const storage = {
    async copy(uri) { return uri; },
    async publish() { if (fail) throw new Error('upload failed'); },
    async remove() {},
  };
  const track = new TrackPublisher({ capacity: 2, playlistKey: 'video', storage });
  await track.update(media(0, 1));
  fail = true;
  await assert.rejects(track.update(media(0, 2)), /upload failed/);
  assert.equal(track.lastSource.sequence, 0);
  assert.equal(track.window.segments.length, 1);
  fail = false;
  await track.update(media(0, 2));
  assert.equal(track.lastSource.sequence, 1);
});

test('unsupported playlist features fail explicitly', () => {
  const base = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n';
  assert.throws(() => parseMedia(base + '#EXT-X-BYTERANGE:10@0\n', 'https://example.test/'), /unsupported/i);
  assert.throws(() => parseMedia(base + '#EXT-X-KEY:METHOD=AES-128,URI="key"\n', 'https://example.test/'), /unsupported/i);
});

test('master is published only when all discovered tracks are ready', async () => {
  const objects = new Map();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri, key) { return this.publicUrl(key); },
    async publish(key, body) { objects.set(key, body); },
    async remove() {},
  };
  const session = new PlaylistSession({ baseKey: 'session', capacity: 8, storage });
  const tracks = session.discover('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const body = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:3.84,\nsegment.ts';
  await session.updateTrack(tracks[0], body);
  assert.equal(objects.has('session/master.m3u8'), false);
  await session.updateTrack(tracks[1], body);
  assert.match(objects.get('session/master.m3u8'), /https:\/\/cdn.test\/session\/track-1.m3u8/);
});

test('master is republished periodically so external deletion self-heals', async () => {
  const objects = new Map();
  let masterPublishes = 0;
  let failMaster = false;
  let clock = 0;
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri, key) { return this.publicUrl(key); },
    async publish(key, body) {
      if (key.endsWith('/master.m3u8')) {
        masterPublishes++;
        if (failMaster) throw new Error('upload failed');
      }
      objects.set(key, body);
    },
    async remove(key) { objects.delete(key); },
  };
  const session = new PlaylistSession({ baseKey: 'session', capacity: 8, storage, now: () => clock });
  const tracks = session.discover('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const body = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:3.84,\nsegment.ts';
  await session.updateTrack(tracks[0], body);
  assert.equal(session.masterPublished, true);
  assert.ok(objects.has('session/master.m3u8'));
  assert.equal(masterPublishes, 1);

  // Simulate the master object being deleted outside the engine while the
  // track keeps polling. Before the republish interval it stays missing
  // and no extra writes happen.
  objects.delete('session/master.m3u8');
  clock += 30000;
  await session.updateTrack(tracks[0], body);
  assert.equal(objects.has('session/master.m3u8'), false);
  assert.equal(masterPublishes, 1);

  // The first poll after the interval republishes it, even though the
  // track playlist itself did not change.
  clock += 30000;
  await session.updateTrack(tracks[0], body);
  assert.match(objects.get('session/master.m3u8'), /https:\/\/cdn\.test\/session\/track-0\.m3u8/);
  assert.equal(masterPublishes, 2);

  // A failed republication does not break track polling, and the next
  // interval retries and restores the master.
  objects.delete('session/master.m3u8');
  failMaster = true;
  clock += 60000;
  await session.updateTrack(tracks[0], body);
  assert.equal(objects.has('session/master.m3u8'), false);
  assert.match(String(session.masterError), /upload failed/);
  failMaster = false;
  clock += 60000;
  await session.updateTrack(tracks[0], body);
  assert.ok(objects.has('session/master.m3u8'));
  assert.equal(session.masterError, null);
});

test('source gaps mark a discontinuity', async () => {
  let playlist;
  const storage = {
    async copy(uri) { return uri; },
    async publish(key, body) { playlist = body; },
    async remove() {},
  };
  const track = new TrackPublisher({ capacity: 8, playlistKey: 'video.m3u8', storage });
  await track.update(media(1, 1));
  await track.update(media(5, 2));
  assert.match(playlist, /#EXT-X-DISCONTINUITY\n/);
  assert.equal(track.lastSource.sequence, 6);
});

test('seven six-second segments produce a 42-second window', async () => {
  const storage = {
    async copy(uri) { return uri; },
    async publish() {},
    async remove() {},
  };
  const track = new TrackPublisher({ capacity: 7, playlistKey: 'video.m3u8', storage });
  const source = (first, count) => parseMedia([
    '#EXTM3U', '#EXT-X-TARGETDURATION:7', '#EXT-X-MEDIA-SEQUENCE:' + first,
    ...Array.from({ length: count }, (_, i) => '#EXTINF:6,\n' + (first + i) + '.m4s'),
  ].join('\n'), 'https://example.test/live/');
  await track.update(source(0, 1));
  await track.update(source(0, 7));
  assert.equal(track.window.segments.length, 7);
  assert.equal(track.window.segments.reduce((sum, s) => sum + s.duration, 0), 42);
  await track.update(source(1, 7));
  assert.equal(track.window.segments.length, 7);
  assert.equal(track.window.segments[0].sequence, 1);
});

test('four independent sessions can publish and stop', async () => {
  const objects = new Map();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri, key) { return this.publicUrl(key); },
    async publish(key, body) { objects.set(key, body); },
    async remove() {},
  };
  const controller = new AbortController();
  let cycles = 0;
  await Promise.all(Array.from({ length: 4 }, (_, i) => pollSession({
    session: new PlaylistSession({ baseKey: 'session-' + i, storage, capacity: 8 }),
    source: 'https://example.test/' + i + '/master.m3u8',
    signal: controller.signal,
    async readPlaylist(url) {
      return url.endsWith('master.m3u8')
        ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvideo.m3u8'
        : '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:3.84,\nsegment.ts';
    },
    onCycle() { if (++cycles === 4) controller.abort(); },
  })));
  for (let i = 0; i < 4; i++) assert.ok(objects.has('session-' + i + '/master.m3u8'));
});

test('advancing live source advances MEDIA-SEQUENCE, adds new and evicts old segments', async () => {
  const published = [];
  const removed = [];
  let clock = 0;
  const storage = {
    async copy(uri, key) { return 'https://cdn.test/' + key; },
    async publish(key, body) { published.push(body); },
    async remove(key) { removed.push(key); },
  };
  const track = new TrackPublisher({ capacity: 3, playlistKey: 'session/track-0.m3u8', storage, now: () => clock });
  // Source window of five segments advancing by one segment per poll,
  // like a live origin: first poll starts at the latest segment (104),
  // then 105, 106, ... arrive one at a time.
  for (let first = 100; first <= 105; first++) {
    assert.equal(await track.update(media(first, 5)), true);
    clock += 4000;
    await track.collect();
  }
  const sequences = published.map(body => Number(body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)[1]));
  assert.deepEqual(sequences, [0, 0, 0, 1, 2, 3]);
  const latest = published.at(-1);
  // Newest source segments are present, evicted ones are gone.
  assert.match(latest, /s107-[0-9a-f]{10}\.ts/);
  assert.match(latest, /s108-[0-9a-f]{10}\.ts/);
  assert.match(latest, /s109-[0-9a-f]{10}\.ts/);
  assert.doesNotMatch(latest, /s104-|s105-|s106-/);
  assert.equal(track.window.segments.length, 3);
  assert.equal(track.lastSource.sequence, 109);
  // Evicted segment objects are deleted once their 240s retention passes.
  clock += 300000;
  await track.collect();
  // Object keys carry a source-URI hash after the sequence (stable
  // g0 folder for the whole session, no generation switch).
  assert.deepEqual(removed.sort().map(k => k.replace(/-[0-9a-f]{10}\.ts$/, '.ts')), [
    'session/track-0/g0/s104.ts',
    'session/track-0/g0/s105.ts',
    'session/track-0/g0/s106.ts',
  ]);
  // Re-polling an unchanged source playlist publishes nothing new.
  assert.equal(await track.update(media(105, 5)), false);
  assert.equal(published.length, 6);
});

test('aligned atomic publishing keeps audio and video windows in sync', async () => {
  // Simulate the measured origin: no PROGRAM-DATE-TIME, segment names
  // carry a FILETIME start timestamp (100ns units, +38,400,000 per
  // 3.84s segment), audio PTS is 28.9222ms after video, and the audio
  // window starts and ends one whole segment later than the video
  // window. Independent per-track publishing turned that into a
  // 3.868922s window offset; aligned publishing must keep the first
  // published audio and video segments within 50ms of each other.
  const objects = new Map();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri) { return uri; },
    async publish(key, body) { objects.set(key, body); },
    async remove() {},
  };
  const session = new PlaylistSession({ baseKey: 'sync', capacity: 3, storage });
  const tracks = session.discover(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const base = 133000000000000000n;
  const segName = (index, offset) => `${base + BigInt(index) * 38400000n + BigInt(offset)}.ts`;
  const playlist = (firstIndex, offset, sequence) => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    '#EXT-X-DISCONTINUITY-SEQUENCE:95028', '#EXT-X-START:TIME-OFFSET=-12,PRECISE=YES',
    ...Array.from({ length: 5 }, (_, i) => `#EXTINF:3.84,\n${segName(firstIndex + i, offset)}`),
  ].join('\n');
  const firstStart = body => {
    const parsed = parseMedia(body, 'https://cdn.test/');
    return parsed.segments[0];
  };
  for (let cycle = 0; cycle < 3; cycle++) {
    const video = playlist(cycle, 0, 500 + cycle);
    const audio = playlist(cycle + 1, 289222, 501 + cycle);
    const byName = Object.fromEntries(tracks.map(t => [t.split('/').at(-1), t]));
    await session.updateAll([[byName['video.m3u8'], video], [byName['audio.m3u8'], audio]]);
    const bodies = [...objects.entries()]
      .filter(([key]) => key.includes('/track-'))
      .map(([, body]) => body);
    assert.equal(bodies.length, 2);
    const [a, b] = bodies.map(firstStart);
    const skewMs = Math.abs(a.startTime - b.startTime) * 1000;
    assert.ok(skewMs < 50, `window skew ${skewMs}ms must stay under 50ms`);
    // Synchronized segments share one sequence number, and the
    // generated PROGRAM-DATE-TIME values agree within the same bound.
    assert.equal(a.sequence, b.sequence);
    const pdtSkewMs = Math.abs(Date.parse(a.programDateTime) - Date.parse(b.programDateTime));
    assert.ok(pdtSkewMs < 50, `PDT skew ${pdtSkewMs}ms must stay under 50ms`);
    for (const body of bodies) {
      // Engine-owned low-latency start: one segment + margin, not the
      // origin's -12 clamped to the 3-segment window (-7.680).
      assert.match(body, /#EXT-X-START:TIME-OFFSET=-4\.480,PRECISE=YES/);
      assert.match(body, /#EXT-X-DISCONTINUITY-SEQUENCE:95028/);
      assert.equal(parseMedia(body, 'https://cdn.test/').segments.length, 3);
    }
  }
  assert.ok(objects.has('sync/master.m3u8'));
});

test('untimed subtitle track does not cut audio window to sequence overlap', async () => {
  // Live beIN Sports 02 case: video/audio segment names carry FILETIME
  // start timestamps, subtitle names carry none, and origin media
  // sequences are offset between renditions (audio +12, subtitles far
  // away). Sequence-range alignment published 7 video segments but
  // only 1-2 audio segments; every rendition must publish the same
  // count over the same PROGRAM-DATE-TIME period.
  const objects = new Map();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri) { return uri; },
    async publish(key, body) { objects.set(key, body); },
    async remove() {},
  };
  const session = new PlaylistSession({ baseKey: 'live02', capacity: 7, storage });
  const tracks = session.discover(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Arabic",URI="subs.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a",SUBTITLES="s"\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const base = 133000000000000000n;
  const segName = (index, offset) => `${base + BigInt(index) * 38400000n + BigInt(offset)}.ts`;
  const timed = (firstIndex, offset, sequence) => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    '#EXT-X-DISCONTINUITY-SEQUENCE:782241', '#EXT-X-START:TIME-OFFSET=-25,PRECISE=YES',
    ...Array.from({ length: 15 }, (_, i) => `#EXTINF:3.84,\n${segName(firstIndex + i, offset)}`),
  ].join('\n');
  const subs = cycle => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${9000 + cycle}`,
    '#EXT-X-START:TIME-OFFSET=-25,PRECISE=YES',
    ...Array.from({ length: 15 }, (_, i) => `#EXTINF:3.84,\nsub-${9000 + cycle + i}.vtt`),
  ].join('\n');
  const byName = Object.fromEntries(tracks.map(t => [t.split('/').at(-1), t]));
  for (let cycle = 0; cycle < 3; cycle++) {
    await session.updateAll([
      [byName['video.m3u8'], timed(cycle, 0, 700 + cycle)],
      [byName['audio.m3u8'], timed(cycle + 1, 289222, 712 + cycle)],
      [byName['subs.m3u8'], subs(cycle)],
    ]);
    const bodies = [...objects.entries()]
      .filter(([key]) => key.includes('/track-')).map(([, body]) => body);
    assert.equal(bodies.length, 3);
    const parsedBodies = bodies.map(body => parseMedia(body, 'https://cdn.test/'));
    for (const parsed of parsedBodies) assert.equal(parsed.segments.length, 7);
    const firsts = parsedBodies.map(parsed => parsed.segments[0]);
    const pdt = firsts.map(segment => Date.parse(segment.programDateTime));
    assert.ok(Math.max(...pdt) - Math.min(...pdt) < 50,
      `first PDT spread ${Math.max(...pdt) - Math.min(...pdt)}ms`);
    assert.equal(new Set(firsts.map(segment => segment.sequence)).size, 1);
    for (const body of bodies) {
      // Not the origin's -25 clamped to -23.040 (six segments behind):
      // the engine's own start, one segment + margin.
      assert.match(body, /#EXT-X-START:TIME-OFFSET=-4\.480,PRECISE=YES/);
    }
  }
});

test('timed track on an offset timestamp base is re-anchored, not cut', async () => {
  const objects = new Map();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri) { return uri; },
    async publish(key, body) { objects.set(key, body); },
    async remove() {},
  };
  const session = new PlaylistSession({ baseKey: 'offset-base', capacity: 7, storage });
  const tracks = session.discover(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const base = 133000000000000000n;
  const segName = (index, offset) => `${base + BigInt(index) * 38400000n + BigInt(offset)}.ts`;
  // Audio names run 12 segments (46.08s) ahead on their own clock.
  const playlist = (firstIndex, offset, sequence) => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    ...Array.from({ length: 15 }, (_, i) => `#EXTINF:3.84,\n${segName(firstIndex + i, offset)}`),
  ].join('\n');
  const byName = Object.fromEntries(tracks.map(t => [t.split('/').at(-1), t]));
  await session.updateAll([
    [byName['video.m3u8'], playlist(0, 0, 700)],
    [byName['audio.m3u8'], playlist(12, 289222, 712)],
  ]);
  const bodies = [...objects.entries()]
    .filter(([key]) => key.includes('/track-')).map(([, body]) => body);
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.equal(parseMedia(body, 'https://cdn.test/').segments.length, 7);
  }
});

test('live origin 10ns name timestamps keep full window and real-time PDT', async () => {
  // The live origin's segment names carry 18 digits like a FILETIME
  // but increase by 384,000,000 per 3.84s segment (10ns units), with
  // audio offset by 2,892,222 units (28.9222ms). Scaling by digit
  // count alone read spacing as 38.4s: one segment per window,
  // sequence jumps of 10, and PROGRAM-DATE-TIME advancing 10x faster
  // than real time. Calibration must restore 7 segments per track,
  // sequence +1 per segment, PDT walking with the wall clock, and
  // audio/video sync under 50ms across cycles.
  const objects = new Map();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri) { return uri; },
    async publish(key, body) { objects.set(key, body); },
    async remove() {},
  };
  let clock = Date.parse('2026-12-20T17:28:38.000Z');
  const session = new PlaylistSession({
    baseKey: 'live10ns', capacity: 7, storage, now: () => clock,
  });
  const tracks = session.discover(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Arabic",URI="subs.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a",SUBTITLES="s"\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const base = 133000000000000000n;
  const segName = (index, offset) =>
    `${base + BigInt(index) * 384000000n + BigInt(offset)}.ts`;
  const timed = (firstIndex, offset, sequence) => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    '#EXT-X-DISCONTINUITY-SEQUENCE:782241', '#EXT-X-START:TIME-OFFSET=-25,PRECISE=YES',
    ...Array.from({ length: 15 }, (_, i) =>
      `#EXTINF:3.84,\n${segName(firstIndex + i, offset)}`),
  ].join('\n');
  const subs = cycle => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${9000 + cycle}`,
    '#EXT-X-START:TIME-OFFSET=-25,PRECISE=YES',
    ...Array.from({ length: 15 }, (_, i) =>
      `#EXTINF:3.84,\nsub-${9000 + cycle + i}.vtt`),
  ].join('\n');
  const byName = Object.fromEntries(tracks.map(t => [t.split('/').at(-1), t]));
  let previousFirstSequence = null;
  let previousFirstPdt = null;
  for (let cycle = 0; cycle < 5; cycle++) {
    await session.updateAll([
      [byName['video.m3u8'], timed(cycle, 0, 700 + cycle)],
      [byName['audio.m3u8'], timed(cycle + 1, 2892222, 712 + cycle)],
      [byName['subs.m3u8'], subs(cycle)],
    ]);
    const bodies = [...objects.entries()]
      .filter(([key]) => key.includes('/track-')).map(([, body]) => body);
    assert.equal(bodies.length, 3);
    const parsedBodies = bodies.map(body => parseMedia(body, 'https://cdn.test/'));
    for (const parsed of parsedBodies) {
      assert.equal(parsed.segments.length, 7);
      parsed.segments.forEach((segment, i) => {
        if (i > 0) assert.equal(segment.sequence, parsed.segments[i - 1].sequence + 1);
      });
    }
    const firsts = parsedBodies.map(parsed => parsed.segments[0]);
    assert.equal(new Set(firsts.map(segment => segment.sequence)).size, 1);
    const pdt = firsts.map(segment => Date.parse(segment.programDateTime));
    assert.ok(Math.max(...pdt) - Math.min(...pdt) < 50,
      `first PDT spread ${Math.max(...pdt) - Math.min(...pdt)}ms`);
    if (previousFirstSequence !== null) {
      assert.equal(firsts[0].sequence, previousFirstSequence + 1);
      assert.equal(pdt[0] - previousFirstPdt, 3840);
    }
    // Published PDT stays near the wall clock, never minutes ahead.
    assert.ok(Math.abs(pdt[0] - (clock - 7 * 3840)) < 5000,
      `PDT ${new Date(pdt[0]).toISOString()} vs clock ${new Date(clock).toISOString()}`);
    previousFirstSequence = firsts[0].sequence;
    previousFirstPdt = pdt[0];
    clock += 3840;
  }
});

test('deadline scheduling and a slow track do not freeze publishing', async () => {
  // Scaled-down live origin: a new segment every 120ms poll period,
  // segment copies taking 30ms each, and the audio playlist fetch
  // taking 300ms for a stretch. Sleep-after-work scheduling published
  // every cycle-time + segment-duration (batches, then a freeze); the
  // deadline grid plus last-playlist reuse must keep publishing on
  // period, with the full 7-segment window and sync under 50ms.
  const objects = new Map();
  const publishTimes = [];
  let copying = 0;
  let maxCopying = 0;
  const started = Date.now();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri, key) {
      copying++; maxCopying = Math.max(maxCopying, copying);
      await new Promise(resolve => setTimeout(resolve, 30));
      copying--;
      return this.publicUrl(key);
    },
    async publish(key, body) {
      // track-0 is the video variant (discover order: variants
      // first); it must keep publishing on period while the audio
      // fetch is slow. The audio track holds its previous playlist
      // and catches up in sync afterwards instead of freezing the
      // video with it.
      if (key.endsWith('track-0.m3u8') && objects.get(key) !== body) {
        publishTimes.push(Date.now() - started);
      }
      objects.set(key, body);
    },
    async remove() {},
  };
  const base = 133000000000000000n;
  const segName = (index, offset) =>
    `${base + BigInt(index) * 384000000n + BigInt(offset)}.ts`;
  const timed = (firstIndex, offset, sequence) => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    ...Array.from({ length: 15 }, (_, i) =>
      `#EXTINF:3.84,\n${segName(firstIndex + i, offset)}`),
  ].join('\n');
  const cycleAt = () => Math.floor((Date.now() - started) / 120);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1500);
  await pollSession({
    session: new PlaylistSession({ baseKey: 'deadline', capacity: 7, storage }),
    source: 'https://example.test/master.m3u8',
    signal: controller.signal,
    periodMs: 120,
    playlistTimeoutMs: 50,
    async readPlaylist(url) {
      if (url.endsWith('master.m3u8')) {
        return '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvideo.m3u8';
      }
      const cycle = cycleAt();
      if (url.endsWith('audio.m3u8')) {
        const elapsed = Date.now() - started;
        if (elapsed > 360 && elapsed < 900) {
          await new Promise(resolve => setTimeout(resolve, 300));
        }
        return timed(cycle + 1, 2892222, 712 + cycle);
      }
      return timed(cycle, 0, 700 + cycle);
    },
  });
  assert.ok(publishTimes.length >= 5, `only ${publishTimes.length} publishes`);
  const gaps = publishTimes.slice(1).map((time, i) => time - publishTimes[i]);
  assert.ok(Math.max(...gaps) <= 400, `publish gaps ${gaps.join(',')}ms`);
  assert.ok(maxCopying > 1 && maxCopying <= 8, `copy concurrency ${maxCopying}`);
  const bodies = [...objects.entries()]
    .filter(([key]) => key.includes('/track-')).map(([, body]) => body);
  assert.equal(bodies.length, 2);
  const parsedBodies = bodies.map(body => parseMedia(body, 'https://cdn.test/'));
  for (const parsed of parsedBodies) assert.equal(parsed.segments.length, 7);
  const firsts = parsedBodies.map(parsed => parsed.segments[0]);
  const pdt = firsts.map(segment => Date.parse(segment.programDateTime));
  assert.ok(Math.abs(pdt[0] - pdt[1]) < 50, `PDT skew ${Math.abs(pdt[0] - pdt[1])}ms`);
});
