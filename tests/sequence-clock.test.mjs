import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMedia } from '../src/hls/playlist.mjs';
import { PlaylistSession } from '../src/relay/session.mjs';

// MBC ACTION field case (2026-12-22): video segment names carry a
// 9-digit number (not read as a timestamp), audio names carry a
// 10-digit 48kHz clock (+184,320 per 3.84s segment). Digit-count
// scaling read the audio clock as seconds, calibration only corrected
// powers of ten, and the published MEDIA-SEQUENCE jumped 48,000 per
// segment, throwing players behind the live window
// (ERROR_CODE_BEHIND_LIVE_WINDOW). Calibration must derive the factor
// from the source itself for any clock unit, and the published
// sequence must advance by exactly one per segment.

function harness(baseKey) {
  const objects = new Map();
  const storage = {
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri) { return uri; },
    async publish(key, body) { objects.set(key, body); },
    async remove() {},
  };
  let clock = Date.parse('2026-12-22T20:49:00.000Z');
  const session = new PlaylistSession({
    baseKey, capacity: 7, storage, now: () => clock,
  });
  const tracks = session.discover(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvideo.m3u8',
    'https://example.test/master.m3u8');
  const byName = Object.fromEntries(tracks.map(t => [t.split('/').at(-1), t]));
  const bodies = () => [...objects.entries()]
    .filter(([key]) => key.includes('/track-')).map(([, body]) => body);
  return { session, byName, bodies, advance: ms => { clock += ms; } };
}

async function runClockCase({ label, audioName }) {
  const { session, byName, bodies, advance } = harness(label);
  // Source window 46 segments like the measured MBC ACTION origin.
  const video = cycle => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${5000 + cycle}`,
    '#EXT-X-START:TIME-OFFSET=-25,PRECISE=YES',
    ...Array.from({ length: 46 }, (_, i) =>
      `#EXTINF:3.84,\nvid-${100000000 + cycle + i}.ts`),
  ].join('\n');
  const audio = cycle => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${5000 + cycle}`,
    '#EXT-X-START:TIME-OFFSET=-25,PRECISE=YES',
    ...Array.from({ length: 46 }, (_, i) =>
      `#EXTINF:3.84,\n${audioName(cycle + i)}`),
  ].join('\n');
  let previousFirst = null;
  let previousPdt = null;
  for (let cycle = 0; cycle < 6; cycle++) {
    await session.updateAll([
      [byName['video.m3u8'], video(cycle)],
      [byName['audio.m3u8'], audio(cycle)],
    ]);
    advance(3840);
    const parsed = bodies().map(body => parseMedia(body, 'https://cdn.test/'));
    assert.equal(parsed.length, 2, label);
    for (const body of parsed) {
      assert.equal(body.segments.length, 7, `${label} window`);
      body.segments.forEach((segment, i) => {
        if (i > 0) {
          assert.equal(segment.sequence, body.segments[i - 1].sequence + 1,
            `${label} in-window sequence +1`);
        }
      });
    }
    const firsts = parsed.map(body => body.segments[0]);
    assert.equal(new Set(firsts.map(s => s.sequence)).size, 1,
      `${label} shared sequence`);
    const pdt = firsts.map(s => Date.parse(s.programDateTime));
    assert.ok(Math.max(...pdt) - Math.min(...pdt) < 50,
      `${label} PDT spread ${Math.max(...pdt) - Math.min(...pdt)}ms`);
    if (previousFirst !== null) {
      assert.equal(firsts[0].sequence, previousFirst + 1,
        `${label} sequence advances exactly 1 per segment`);
      assert.equal(pdt[0] - previousPdt, 3840, `${label} PDT real time`);
    }
    previousFirst = firsts[0].sequence;
    previousPdt = pdt[0];
  }
}

test('48kHz audio clock names publish sequence +1 per segment', async () => {
  // 10-digit names, +184,320 = 3.84s x 48,000 per segment, audio
  // phase 33ms after video (1,584 units).
  await runClockCase({
    label: 'clock48k',
    audioName: index => `aud-${1797986581 + index * 184320 + 1584}.ts`,
  });
});

test('90kHz PTS clock names publish sequence +1 per segment', async () => {
  // +345,600 = 3.84s x 90,000 per segment, phase 33ms (2,970 units).
  await runClockCase({
    label: 'clock90k',
    audioName: index => `aud-${1797986581 + index * 345600 + 2970}.ts`,
  });
});

test('true FILETIME audio names stay unscaled and publish +1', async () => {
  // 18-digit 100ns FILETIME: +38,400,000 per segment, phase 33ms.
  const base = 133000000000000000n;
  await runClockCase({
    label: 'clockfiletime',
    audioName: index => `${base + BigInt(index) * 38400000n + 330000n}.ts`,
  });
});

test('sequence jump guard anchors overlapping segments to published numbers', async () => {
  // Residual scale error simulation: untimed origin whose sequence
  // header jumps 48,000 while the segment URIs overlap the published
  // window. The guard must keep published numbers, so the edge
  // advances by the one new segment only.
  const { session, byName, bodies, advance } = harness('guard-overlap');
  const playlist = (firstUri, sequence) => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    ...Array.from({ length: 15 }, (_, i) => `#EXTINF:3.84,\nseg-${firstUri + i}.ts`),
  ].join('\n');
  const firstSequences = [];
  for (let cycle = 0; cycle < 4; cycle++) {
    const jump = cycle === 0 ? 0 : 48000 * cycle;
    await session.updateAll([
      [byName['video.m3u8'], playlist(cycle, 100 + cycle + jump)],
      [byName['audio.m3u8'], playlist(1000 + cycle, 100 + cycle + jump)],
    ]);
    advance(3840);
    const parsed = bodies().map(body => parseMedia(body, 'https://cdn.test/'));
    assert.equal(parsed.length, 2);
    firstSequences.push(parsed[0].segments[0].sequence);
    if (cycle > 0) {
      assert.equal(firstSequences[cycle], firstSequences[cycle - 1] + 1,
        'guard keeps advance at exactly 1');
    }
  }
  assert.ok(session.stats.sequenceJumpsRepaired > 0);
});

test('sequence jump guard caps a no-overlap jump to one window', async () => {
  const { session, byName, bodies, advance } = harness('guard-cap');
  const playlist = (firstUri, sequence) => [
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    ...Array.from({ length: 15 }, (_, i) => `#EXTINF:3.84,\nseg-${firstUri + i}.ts`),
  ].join('\n');
  await session.updateAll([
    [byName['video.m3u8'], playlist(0, 100)],
    [byName['audio.m3u8'], playlist(1000, 100)],
  ]);
  advance(3840);
  const before = bodies().map(body => parseMedia(body, 'https://cdn.test/'));
  const beforeEnd = before[0].segments.at(-1).sequence;
  // Whole new window, sequence 48,000 ahead, no URI overlap.
  await session.updateAll([
    [byName['video.m3u8'], playlist(500, 100 + 48000)],
    [byName['audio.m3u8'], playlist(1500, 100 + 48000)],
  ]);
  const after = bodies().map(body => parseMedia(body, 'https://cdn.test/'));
  for (const body of after) {
    assert.ok(body.segments.at(-1).sequence <= beforeEnd + 7,
      'advance capped to capacity');
    body.segments.forEach((segment, i) => {
      if (i > 0) assert.equal(segment.sequence, body.segments[i - 1].sequence + 1);
    });
  }
  assert.ok(session.stats.sequenceJumpsRepaired > 0);
});
