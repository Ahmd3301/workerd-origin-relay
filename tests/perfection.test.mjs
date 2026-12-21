import test from 'node:test';
import assert from 'node:assert/strict';
import { createUsage, parseNetDev, parseDefaultRouteIface } from '../src/usage.mjs';
import { R2Storage } from '../src/storage/r2.mjs';
import { startOffsetSeconds, correctedBandwidth } from '../src/relay/session.mjs';
import { createRelayServer } from '../scripts/relay-server.mjs';

// Field numbers (2026-12-21): 5 tracks, 68 advances in ~5 minutes,
// 340 segment Puts + 340 playlist Puts + 1 master Put = 681 Class A.
async function simulate({ memory }) {
  const usage = createUsage({});
  const sent = [];
  const client = { send: async command => { sent.push(command.constructor.name); return {}; } };
  const playlistStore = memory ? new Map() : null;
  const storage = new R2Storage({
    client, bucket: 'b', publicBase: 'https://cdn.example.test/',
    usage, playlistStore, playlistBase: memory ? 'https://tunnel.example.test' : null,
    readSource: async () => ({ body: Buffer.alloc(1000), length: 1000, contentType: 'video/mp2t' }),
  });
  const uuid = '123e4567-e89b-12d3-a456-426614174000';
  for (let cycle = 0; cycle < 68; cycle++) {
    for (let track = 0; track < 5; track++) {
      await storage.copy(`https://src.example.test/s${cycle}.ts`,
        `hls-test/${uuid}/track-${track}/g0/s${cycle}.bin`);
      await storage.publish(`hls-test/${uuid}/track-${track}.m3u8`,
        `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${cycle}\n`);
    }
  }
  await storage.publish(`hls-test/${uuid}/master.m3u8`, '#EXTM3U\n');
  await storage.removeMany([`hls-test/${uuid}/track-0/g0/s0.bin`]);
  return { usage, sent, storage, playlistStore, uuid };
}

test('perfection: 681 Class A model, memory playlists halve it', async () => {
  const before = await simulate({ memory: false });
  const b = before.usage.snapshot().counters.r2;
  assert.equal(b.classA, 681);
  assert.deepEqual(
    { segment: b.byKind.segment, playlist: b.byKind.playlist, master: b.byKind.master },
    { segment: 340, playlist: 340, master: 1 });
  assert.equal(b.byKind.delete, 1); // free, counted separately
  assert.equal(b.free, 1);

  const after = await simulate({ memory: true });
  const a = after.usage.snapshot().counters.r2;
  assert.equal(a.classA, 341); // 340 segments + 1 master heartbeat
  assert.equal(a.byKind.playlist, 0);
  assert.equal(a.byKind.segment, 340);
  assert.ok(a.classA / b.classA < 0.51, `ratio ${a.classA / b.classA}`);
  // 3h match extrapolation at the same rate (68 cycles = 261s of media)
  const perHour = a.classA / (68 * 3.84) * 3600;
  // steady state: 5 tracks x 937.5 seg/h x 3h = 14062 + master republish
  assert.ok(perHour * 3 < 14500, `3h Class A ${Math.round(perHour * 3)}`);
  // Playlist is in memory and master points at the relay endpoint.
  assert.match(after.playlistStore.get(`hls-test/${after.uuid}/track-0.m3u8`).text,
    /MEDIA-SEQUENCE:67/);
  assert.equal(
    after.storage.playlistUrl(`hls-test/${after.uuid}/track-0.m3u8`),
    `https://tunnel.example.test/hls-playlist/hls-test/${after.uuid}/track-0.m3u8`);
  assert.equal(
    after.storage.playlistUrl(`hls-test/${after.uuid}/master.m3u8`),
    `https://cdn.example.test/hls-test/${after.uuid}/master.m3u8`);
});

test('perfection: relay serves memory playlists read-only, 404 otherwise', async () => {
  const uuid = '123e4567-e89b-12d3-a456-426614174000';
  const playlistStore = new Map([[`hls-test/${uuid}/track-2.m3u8`,
    { text: '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:9\n', at: Date.now() }]]);
  const server = createRelayServer({
    relayKey: 'k'.repeat(40), upstreamHosts: 'cdn.example.test',
    originHosts: 'player.example.test', playlistStore,
    usage: createUsage({ enabled: false }),
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/hls-playlist/hls-test/${uuid}/track-2.m3u8`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /max-age=2/);
    assert.match(await res.text(), /MEDIA-SEQUENCE:9/);
    assert.equal((await fetch(`${base}/hls-playlist/hls-test/${uuid}/track-9.m3u8`)).status, 404);
    assert.equal((await fetch(`${base}/hls-playlist/../../etc/passwd`)).status, 404);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('perfection: net counting uses default-route interface, never sums', () => {
  const dev = [
    'Inter-|   Receive |  Transmit',
    ' face |bytes packets errs drop fifo frame compressed multicast|bytes packets',
    '    lo: 999999 1 0 0 0 0 0 0 999999 1 0 0 0 0 0 0',
    '  eth0: 287500000 1 0 0 0 0 0 0 288000000 1 0 0 0 0 0 0',
    'docker0: 287700000 1 0 0 0 0 0 0 288400000 1 0 0 0 0 0 0',
  ].join('\n');
  const route = [
    'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT',
    'eth0 00000000 0100A8C0 0003 0 0 100 00000000 0 0 0',
    'docker0 000011AC 00000000 0001 0 0 0 0000FFFF 0 0 0',
  ].join('\n');
  assert.equal(parseDefaultRouteIface(route), 'eth0');
  const net = parseNetDev(dev, parseDefaultRouteIface(route));
  // Field report: summed display was 575/576MB; one interface is ~half.
  assert.equal(net.rxBytes, 287500000);
  assert.equal(net.txBytes, 288000000);
  // No route table: busiest single interface, still never a sum.
  assert.equal(parseNetDev(dev).iface, 'docker0');
  assert.ok(parseNetDev(dev).rxBytes < 300000000);
});

test('perfection: BANDWIDTH is measured peak +15%, not 2x average', () => {
  // Madrid/field: declared 7.94M, measured peak 3.65M, audio 0.14M.
  const published = correctedBandwidth(
    { BANDWIDTH: '7940000', RESOLUTION: '1920x1080' },
    { peakBitrate: 3650000, sampleCount: 68 }, 140000);
  assert.equal(published, 4360000); // (3.65+0.14)*1.15 rounded up to 10k
  assert.ok(published / 7940000 < 0.55);
});

test('perfection: 12.6s gap vs buffer and ~5s regular latency tradeoff', () => {
  const seg = 3.84;
  const offset = startOffsetSeconds(seg, 7 * seg);
  assert.ok(Math.abs(offset - 4.48) < 1e-9);
  // Regular publishing: offset + publish lag budget 0.52s = 5.0s.
  assert.ok(Math.abs(offset + 0.52 - 5.0) < 1e-9);
  // Player buffer at liveSync 2 segments; a 12.6s publish gap drains it.
  const buffer = 2 * seg;
  assert.ok(Math.abs((12.6 - buffer) - 4.92) < 1e-9); // stall seconds
  // Adaptive extra after a gap (capped 2 segments) protects joiners:
  const extra = Math.min(12.6 - seg, 2 * seg);
  assert.ok(buffer + extra > 12.6); // no stall on the next equal gap
  assert.ok(offset + extra <= 7 * seg - seg); // START stays in window
});
