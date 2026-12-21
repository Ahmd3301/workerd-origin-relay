import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { S3Client } from '@aws-sdk/client-s3';
import {
  RingBuffer, parseProcStat, parseMeminfo, parseNetDev, parseDiskstats,
  parsePidStat, classifyR2, createUsage,
} from '../src/usage.mjs';
import { createRelayServer } from '../scripts/relay-server.mjs';
import { createR2Session } from '../src/runtime/r2-session.mjs';

test('usage: /proc parsers from fixtures', () => {
  assert.deepEqual(parseProcStat('cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 2 3 4\n'),
    { total: 1000, idle: 800 });
  assert.equal(parseProcStat('nope'), null);
  const mem = parseMeminfo('MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n');
  assert.equal(mem.totalBytes, 16384000 * 1024);
  assert.equal(mem.usedBytes, (16384000 - 8192000) * 1024);
  const net = parseNetDev([
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets',
    '    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0',
    '  eth0: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0',
  ].join('\n'));
  assert.deepEqual(net, { iface: 'eth0', rxBytes: 1000, txBytes: 2000 });
  const disk = parseDiskstats('   8       0 sda 1 0 100 0 1 0 200 0 0 0 0\n   8       1 sda1 1 0 999 0 1 0 999 0 0 0 0\n');
  assert.deepEqual(disk, { readBytes: 100 * 512, writeBytes: 200 * 512 });
  const pid = parsePidStat('123 (node) S 1 2 3 4 5 6 7 8 9 10 300 100 0 0 20 0 1 0 0 0 250');
  assert.equal(pid.cpuTicks, 400);
  assert.equal(pid.rssBytes, 250 * 4096);
});

test('usage: ring buffer bounds and R2 classification', () => {
  const ring = new RingBuffer(3);
  for (let i = 0; i < 10; i++) ring.push(i);
  assert.deepEqual(ring.toArray(), [7, 8, 9]);
  assert.equal(classifyR2('PutObject'), 'classA');
  assert.equal(classifyR2('ListObjectsV2'), 'classA');
  assert.equal(classifyR2('UploadPart'), 'classA');
  assert.equal(classifyR2('GetObject'), 'classB');
  assert.equal(classifyR2('HeadObject'), 'classB');
  assert.equal(classifyR2('DeleteObjects'), 'free');
});

test('usage: disabled hooks are no-ops', () => {
  const usage = createUsage({ enabled: false });
  usage.relayRequest(); usage.relayBytes(10); usage.engineFetch('segment', 5);
  usage.r2Logical(); usage.r2Attempt('PutObject');
  const snap = usage.snapshot();
  assert.equal(snap.counters.relay.requests, 0);
  assert.equal(snap.counters.r2.classA, 0);
});

test('usage: sampler computes deltas, peak/avg and history bounds', async () => {
  let t = 0;
  let stat = 'cpu  0 0 0 1000 0 0 0 0 0 0\n';
  const files = {
    '/proc/meminfo': 'MemTotal: 1024000 kB\nMemAvailable: 512000 kB\n',
    '/proc/net/dev': 'h\nh\n  eth0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n',
    '/proc/diskstats': ' 8 0 sda 0 0 0 0 0 0 0 0 0 0 0\n',
    '/proc/1/stat': '1 (node) S 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100',
  };
  const usage = createUsage({
    now: () => t, pid: 1,
    readFile: async path => path === '/proc/stat' ? stat : (files[path] ?? Promise.reject(new Error('missing'))),
    readdir: async () => ['1', 'self'],
  });
  await usage.sample();
  t = 5000;
  stat = 'cpu  250 0 250 1500 0 0 0 0 0 0\n'; // 50% busy over the interval
  files['/proc/net/dev'] = 'h\nh\n  eth0: 5000 0 0 0 0 0 0 0 10000 0 0 0 0 0 0 0\n';
  await usage.sample();
  const snap = usage.snapshot({ history: true });
  assert.equal(snap.now.cpuPct, 50);
  assert.equal(snap.now.netRxBps, 1000);
  assert.equal(snap.totals.netTxBytes, 10000);
  assert.equal(snap.peak.cpuPct, 50);
  assert.ok(snap.history.recent.length <= 360);
  assert.ok(usage._buffers.recent.capacity === 120 && usage._buffers.session.capacity === 360);
});

const KEY = 'k'.repeat(40);
async function withServer(options, run) {
  const server = createRelayServer({
    relayKey: KEY, upstreamHosts: 'cdn.example.test',
    originHosts: 'player.example.test', ...options,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('usage: GET /usage auth, shape, and disabled mode', async () => {
  const usage = createUsage({ env: { GITHUB_RUN_ID: '42' } });
  await withServer({ usage }, async base => {
    assert.equal((await fetch(`${base}/usage`)).status, 403);
    assert.equal((await fetch(`${base}/usage`, { headers: { 'x-relay-key': 'wrong' } })).status, 403);
    const res = await fetch(`${base}/usage?history=1`, { headers: { 'x-relay-key': KEY } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control'), /no-store/);
    const body = await res.json();
    assert.equal(body.v, 1);
    assert.equal(body.runId, '42');
    for (const k of ['startedAt', 'uptimeSec', 'now', 'procs', 'totals', 'peak', 'avg', 'counters', 'history'])
      assert.ok(k in body, k);
    assert.ok('classA' in body.counters.r2 && 'byOp' in body.counters.r2);
  });
  await withServer({ usage: createUsage({ enabled: false }) }, async base => {
    const res = await fetch(`${base}/usage`, { headers: { 'x-relay-key': KEY } });
    assert.equal(res.status, 503);
  });
});

test('usage: one failed + one successful R2 attempt counts 2 Class A', async () => {
  let hits = 0;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      hits += 1;
      if (hits < 2) {
        res.writeHead(500, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0"?><Error><Code>InternalError</Code><Message>x</Message></Error>');
      } else {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end('<?xml version="1.0"?><PutObjectResult/>');
      }
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  try {
    const client = new S3Client({
      region: 'auto', endpoint: `http://127.0.0.1:${srv.address().port}`,
      credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      forcePathStyle: true, maxAttempts: 3,
    });
    const usage = createUsage({});
    const runtime = createR2Session({
      accountId: 'acct', bucket: 'b', publicBase: 'https://cdn.example.test/',
      client, usage,
    });
    await runtime.session.storage.publish('hls-test/x/master.m3u8', '#EXTM3U\n');
    const snap = usage.snapshot();
    assert.equal(hits, 2);
    assert.equal(snap.counters.r2.classA, 2);
    assert.equal(snap.counters.r2.byOp.PutObject, 2);
    assert.equal(snap.counters.r2.retries, 1);
    client.destroy();
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});

test('usage: per-stream clock, request counters, R2 attribution and restart', async () => {
  let t = Date.parse('2026-12-21T11:00:00Z');
  const usage = createUsage({ now: () => t, env: { GITHUB_RUN_ID: '99' } });
  usage.streamStart('z stream', { name: 'ignored' }); // invalid id: no record
  usage.streamStart('zzzzz', { name: 'Zzzzz', state: 'starting', force: true });
  usage.streamStart('vvvv', { name: 'Vvvv', state: 'ready', force: true });

  t += 65_000;
  usage.engineFetch('playlist', 100, 'zzzzz');
  usage.engineFetch('segment', 1000, 'zzzzz');
  usage.engineFetch('segment', 2000, 'vvvv');
  usage.engineError('vvvv');
  usage.relayRequest('zzzzz');
  usage.relayBytes(50, 'zzzzz');
  usage.r2Logical('zzzzz');
  await usage.withR2Kind('segment', async () => {
    usage.r2Attempt('PutObject', usage.currentR2Context());
    usage.r2Attempt('PutObject', usage.currentR2Context()); // SDK retry
  }, 'zzzzz');
  usage.r2Logical('vvvv');
  usage.r2Attempt('PutObject', 'playlist', 'vvvv');
  usage.r2Logical('vvvv');
  usage.r2Attempt('DeleteObjects', 'delete', 'vvvv');

  let snap = usage.snapshot();
  assert.equal(snap.streams.length, 2);
  const z = snap.streams.find(x => x.id === 'zzzzz');
  const v = snap.streams.find(x => x.id === 'vvvv');
  assert.equal(z.name, 'Zzzzz');
  assert.equal(z.startedAt, '2026-12-21T11:00:00.000Z');
  assert.equal(z.uptimeSec, 65);
  assert.deepEqual(z.requests, {
    total: 5, source: 2, sourcePlaylists: 1, sourceSegments: 1,
    relay: 1, r2: 2, errors: 0,
  });
  assert.equal(z.bytes.total, 1150);
  assert.equal(z.r2.classA, 2);
  assert.equal(z.r2.retries, 1);
  assert.equal(z.r2.byKind.segment, 2);
  assert.equal(v.requests.total, 3);
  assert.equal(v.requests.errors, 1);
  assert.equal(v.r2.classA, 1);
  assert.equal(v.r2.free, 1);
  assert.equal(snap.counters.engine.segments, 2);
  assert.equal(snap.counters.r2.classA, 3);

  // A repeated ensure updates name/state only; it must not reset the
  // stream clock or counters.
  t += 5_000;
  usage.streamStart('zzzzz', { name: 'Zzzzz renamed', state: 'ready' });
  snap = usage.snapshot();
  assert.equal(snap.streams.find(x => x.id === 'zzzzz').uptimeSec, 70);
  assert.equal(snap.streams.find(x => x.id === 'zzzzz').requests.total, 5);
  assert.equal(snap.streams.find(x => x.id === 'zzzzz').name, 'Zzzzz renamed');

  // Stop freezes uptime. A later forced start is a new current
  // session: clock and counters restart, session count increments.
  usage.streamStop('zzzzz');
  t += 30_000;
  snap = usage.snapshot();
  assert.equal(snap.streams.find(x => x.id === 'zzzzz').state, 'stopped');
  assert.equal(snap.streams.find(x => x.id === 'zzzzz').uptimeSec, 70);
  usage.streamStart('zzzzz', { name: 'Zzzzz', force: true });
  snap = usage.snapshot();
  const restarted = snap.streams.find(x => x.id === 'zzzzz');
  assert.equal(restarted.sessions, 2);
  assert.equal(restarted.uptimeSec, 0);
  assert.equal(restarted.requests.total, 0);
});

test('usage: R2 session attributes source and storage requests to its stream', async () => {
  const usage = createUsage({});
  usage.streamStart('abc', { name: 'ABC', force: true });
  const sent = [];
  const client = {
    async send(command) { sent.push(command.constructor.name); return {}; },
  };
  const runtime = createR2Session({
    accountId: 'acct', bucket: 'b', publicBase: 'https://cdn.example.test/',
    client, usage, streamId: 'abc',
    fetchImpl: async () => new Response('segment-bytes', {
      status: 200,
      headers: { 'content-length': '13', 'content-type': 'video/mp2t' },
    }),
  });
  await runtime.session.storage.copy('https://source.example.test/s.ts', 'hls-test/x/s.ts');
  await runtime.session.storage.publish('hls-test/x/track-0.m3u8', '#EXTM3U\n');
  const stream = usage.snapshot().streams[0];
  assert.deepEqual(sent, ['PutObjectCommand', 'PutObjectCommand']);
  assert.equal(stream.requests.sourceSegments, 1);
  assert.equal(stream.requests.r2, 2);
  assert.equal(stream.requests.total, 3);
  assert.equal(stream.r2.classA, 2);
  assert.equal(stream.r2.byKind.segment, 1);
  assert.equal(stream.r2.byKind.playlist, 1);
});
