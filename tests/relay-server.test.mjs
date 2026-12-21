import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayServer, createDesiredStatePoller } from '../scripts/relay-server.mjs';

const KEY = 'k'.repeat(40);

async function withServer(options, run) {
  const server = createRelayServer({
    relayKey: KEY,
    upstreamHosts: 'cdn.example.test',
    originHosts: 'player.example.test',
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base, server); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test('relay contract: health, auth, allowlist and Origin forwarding', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers });
    return new Response('playlist-body', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  };
  await withServer({ fetchImpl }, async (base) => {
    assert.equal(await (await fetch(`${base}/health`)).text(), 'ok');

    const target = encodeURIComponent('https://cdn.example.test/live/master.m3u8');
    const origin = encodeURIComponent('https://player.example.test');
    assert.equal((await fetch(`${base}/?u=${target}&o=${origin}`)).status, 403);

    const res = await fetch(`${base}/?u=${target}&o=${origin}`, { headers: { 'x-relay-key': KEY, range: 'bytes=0-3' } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'playlist-body');
    assert.equal(seen[0].headers.get('origin'), 'https://player.example.test');
    assert.equal(seen[0].headers.get('referer'), 'https://player.example.test/');
    assert.equal(seen[0].headers.get('range'), 'bytes=0-3');

    const evil = encodeURIComponent('https://127.0.0.1/x.m3u8');
    assert.equal((await fetch(`${base}/?u=${evil}&o=${origin}`, { headers: { 'x-relay-key': KEY } })).status, 400);
    const meta = encodeURIComponent('https://169.254.169.254/latest/meta-data/');
    assert.equal((await fetch(`${base}/?u=${meta}&o=${origin}`, { headers: { 'x-relay-key': KEY } })).status, 400);
  });
});

test('relay + hls: new public host with skipped Origin is accepted (probe 400 regression)', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers });
    return new Response('#EXTM3U', { status: 200 });
  };
  const starts = [];
  const startHls = async ({ source, origin }) => {
    starts.push({ source, origin });
    return { masterUrl: 'https://cdn.example.test/hls/x/master.m3u8', ready: true, done: new Promise(() => {}), stop() {} };
  };
  await withServer({ fetchImpl, hlsConfigured: true, startHls }, async (base) => {
    const headers = { 'x-relay-key': KEY };
    // Exactly what the bot sends after Skip Origin + GitHub: o empty,
    // host in no allowlist. This used to answer 400 invalid relay target.
    for (const u of ['https://live-thaqafiya.asharq.com/asharq.m3u8',
                     'https://vod-cdn.prod.servers8.com/outputs/x/master-avc.m3u8']) {
      const res = await fetch(`${base}/?u=${encodeURIComponent(u)}&o=`, { headers });
      assert.equal(res.status, 200, u);
      assert.equal(await res.text(), '#EXTM3U');
    }
    assert.equal(seen[0].headers.get('origin'), null);
    assert.equal(seen[0].headers.get('referer'), null);

    // Malformed Origin still rejected; private target still rejected.
    const u = encodeURIComponent('https://live-thaqafiya.asharq.com/asharq.m3u8');
    assert.equal((await fetch(`${base}/?u=${u}&o=${encodeURIComponent('https://x.test/path')}`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/?u=${encodeURIComponent('http://live-thaqafiya.asharq.com/asharq.m3u8')}&o=`, { headers })).status, 400);

    // Engine start with skipped Origin and a new host works too.
    const started = await fetch(`${base}/hls`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'el', u: 'https://live-thaqafiya.asharq.com/asharq.m3u8', o: '' }),
    });
    assert.equal(started.status, 202);
    assert.equal(starts[0].origin, null);
  });
});

test('hls engine: concurrent sessions by id, status, per-id replace/stop and limit', async () => {
  const starts = [];
  const startHls = async ({ source, origin }) => {
    const session = {
      masterUrl: `https://cdn.example.test/hls/${starts.length}/master.m3u8`,
      ready: true,
      done: new Promise(() => {}),
      stopped: false,
      stop() { this.stopped = true; },
    };
    starts.push({ source, origin, session });
    return session;
  };
  await withServer({ hlsConfigured: true, startHls }, async (base) => {
    const headers = { 'x-relay-key': KEY, 'content-type': 'application/json' };
    const body = JSON.stringify({ u: 'https://cdn.example.test/live/master.m3u8', o: 'https://player.example.test' });

    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 403);

    const started = await fetch(`${base}/hls`, { method: 'POST', headers, body });
    assert.equal(started.status, 202);
    assert.match((await started.json()).masterUrl, /master\.m3u8$/);
    assert.equal(starts[0].origin, 'https://player.example.test');

    const status = await (await fetch(`${base}/hls`, { headers })).json();
    assert.equal(status.status, 'ready');

    // Same source again: no second session.
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body })).status, 200);
    assert.equal(starts.length, 1);

    // A second channel runs concurrently; the first is not stopped.
    const other = JSON.stringify({ id: 'bein2', u: 'https://cdn.example.test/other/master.m3u8', o: 'https://player.example.test' });
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body: other })).status, 202);
    assert.equal(starts.length, 2);
    assert.equal(starts[0].session.stopped, false);
    assert.equal(starts[1].session.stopped, false);

    const list = await (await fetch(`${base}/hls`, { headers })).json();
    assert.equal(list.sessions.length, 2);
    assert.deepEqual(list.sessions.map((x) => x.id).sort(), ['bein2', 'default']);
    assert.equal((await (await fetch(`${base}/hls?id=bein2`, { headers })).json()).status, 'ready');

    // Replacing one id stops only that session.
    const moved = JSON.stringify({ id: 'bein2', u: 'https://cdn.example.test/moved/master.m3u8', o: 'https://player.example.test' });
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body: moved })).status, 202);
    assert.equal(starts[1].session.stopped, true);
    assert.equal(starts[0].session.stopped, false);

    // Stopping one id leaves the other running; bare DELETE stops all.
    assert.equal((await (await fetch(`${base}/hls?id=bein2`, { method: 'DELETE', headers })).json()).status, 'stopped');
    assert.equal(starts[2].session.stopped, true);
    assert.equal(starts[0].session.stopped, false);
    assert.equal((await (await fetch(`${base}/hls`, { method: 'DELETE', headers })).json()).status, 'stopped');
    assert.equal(starts[0].session.stopped, true);
  });
});

test('hls engine disabled without R2 settings, relay unaffected', async () => {
  await withServer({ hlsConfigured: false, fetchImpl: async () => new Response('ok') }, async (base) => {
    const headers = { 'x-relay-key': KEY, 'content-type': 'application/json' };
    const body = JSON.stringify({ u: 'https://cdn.example.test/live/master.m3u8', o: 'https://player.example.test' });
    const res = await fetch(`${base}/hls`, { method: 'POST', headers, body });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, 'hls_not_configured');
    assert.equal((await (await fetch(`${base}/hls`, { headers })).json()).status, 'not_configured');
    const target = encodeURIComponent('https://cdn.example.test/live/master.m3u8');
    const origin = encodeURIComponent('https://player.example.test');
    assert.equal((await fetch(`${base}/?u=${target}&o=${origin}`, { headers })).status, 200);
  });
});

test('hls engine: session limit and invalid id', async () => {
  const startHls = async () => ({
    masterUrl: 'https://cdn.example.test/hls/x/master.m3u8', ready: true,
    done: new Promise(() => {}), stop() {},
  });
  await withServer({ hlsConfigured: true, maxHlsSessions: 2, startHls }, async (base) => {
    const headers = { 'x-relay-key': KEY, 'content-type': 'application/json' };
    const mk = (id) => JSON.stringify({ id, u: `https://cdn.example.test/${id}/master.m3u8`, o: 'https://player.example.test' });
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body: mk('a') })).status, 202);
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body: mk('b') })).status, 202);
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body: mk('c') })).status, 429);
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body: mk('../evil') })).status, 400);
  });
});

test('hls usage: stream start/name/requests survive ensure, reset on replace, delete removes', async () => {
  const { createUsage } = await import('../src/usage.mjs');
  let t = Date.parse('2026-12-21T11:12:00Z');
  const usage = createUsage({ now: () => t, env: { GITHUB_RUN_ID: '123' } });
  const starts = [];
  const startHls = async ({ id, name }) => {
    const session = {
      masterUrl: `https://cdn.example.test/hls/${id}/${starts.length}/master.m3u8`,
      ready: true,
      done: new Promise(() => {}),
      stopped: false,
      stop() { this.stopped = true; },
    };
    starts.push({ id, name, session });
    usage.engineFetch('playlist', 10, id);
    return session;
  };
  await withServer({
    hlsConfigured: true,
    startHls,
    usage,
    now: () => t,
    fetchImpl: async () => new Response('relay-bytes', { status: 200 }),
  }, async (base) => {
    const headers = { 'content-type': 'application/json', 'x-relay-key': KEY };
    const body = JSON.stringify({
      id: 'zzzzz', name: 'Zzzzz', u: 'https://source.example.test/master.m3u8', o: '',
    });
    const first = await (await fetch(`${base}/hls`, { method: 'POST', headers, body })).json();
    assert.equal(first.name, 'Zzzzz');
    assert.equal(first.startedAt, '2026-12-21T11:12:00.000Z');

    t += 60_000;
    // Bot ensure repeats the same session: no restart, no counter reset.
    const again = await fetch(`${base}/hls`, { method: 'POST', headers, body });
    assert.equal(again.status, 200);
    assert.equal(starts.length, 1);

    // A generic relay fetch carrying sid is attributed to this stream.
    const relay = await fetch(
      `${base}/?u=${encodeURIComponent('https://source.example.test/x.ts')}&sid=zzzzz`,
      { headers: { 'x-relay-key': KEY } });
    assert.equal(relay.status, 200);
    await relay.text();

    let snap = await (await fetch(`${base}/usage`, { headers: { 'x-relay-key': KEY } })).json();
    assert.equal(snap.streams.length, 1);
    assert.equal(snap.streams[0].state, 'ready');
    assert.equal(snap.streams[0].uptimeSec, 60);
    assert.equal(snap.streams[0].requests.sourcePlaylists, 1);
    assert.equal(snap.streams[0].requests.relay, 1);
    assert.equal(snap.streams[0].requests.total, 2);

    // Replacing the source is a new current session: clock/counters reset.
    t += 30_000;
    const moved = JSON.stringify({
      id: 'zzzzz', name: 'Zzzzz 2', u: 'https://source.example.test/other.m3u8', o: '',
    });
    assert.equal((await fetch(`${base}/hls`, { method: 'POST', headers, body: moved })).status, 202);
    snap = await (await fetch(`${base}/usage`, { headers: { 'x-relay-key': KEY } })).json();
    assert.equal(snap.streams[0].name, 'Zzzzz 2');
    assert.equal(snap.streams[0].sessions, 2);
    assert.equal(snap.streams[0].uptimeSec, 0);
    assert.equal(snap.streams[0].requests.total, 1); // only new session playlist

    t += 10_000;
    assert.equal((await fetch(`${base}/hls?id=zzzzz`, { method: 'DELETE', headers })).status, 200);
    t += 60_000;
    snap = await (await fetch(`${base}/usage`, { headers: { 'x-relay-key': KEY } })).json();
    // Off/delete removes the per-stream row at once (it used to hang
    // as stopped forever); session totals keep its counters.
    assert.deepEqual(snap.streams, []);
    assert.ok(snap.counters.engine.playlists >= 2);
  });
});

test('desired-state review: engine starts missing, stops orphans, failure keeps sessions', async () => {
  const starts = []; const stops = [];
  const startHls = async ({ id }) => {
    starts.push(id);
    return { masterUrl: `https://cdn.example.test/hls/${id}/master.m3u8`, ready: true,
      done: new Promise(() => {}), stop() { stops.push(id); } };
  };
  await withServer({ hlsConfigured: true, startHls }, async (base, server) => {
    const mk = (id) => ({ id, name: id, u: `https://source.example.test/${id}.m3u8`, o: '' });
    let out = await server.reconcileDesired([mk('a1'), mk('b2')]);
    assert.deepEqual(starts, ['a1', 'b2']);
    assert.deepEqual(out.stopped, []);
    // b2 switched off in the bot, c3 added: orphan stopped, missing started.
    out = await server.reconcileDesired([mk('a1'), mk('c3')]);
    assert.deepEqual(out.stopped, ['b2']);
    assert.deepEqual(stops, ['b2']);
    assert.deepEqual(starts, ['a1', 'b2', 'c3']);
    assert.deepEqual(server.hlsSessionViews().map((x) => x.id).sort(), ['a1', 'c3']);

    // Poller: bot unreachable -> pollOnce rejects, nothing reconciled/stopped.
    const poller = createDesiredStatePoller({
      callbackUrl: 'https://bot.example.test/internal/github-relay',
      callbackSecret: 'cb', runId: '99',
      reconcile: server.reconcileDesired, sessionViews: server.hlsSessionViews,
      fetchImpl: async () => { throw new Error('network down'); },
    });
    await assert.rejects(() => poller.pollOnce());
    assert.deepEqual(server.hlsSessionViews().map((x) => x.id).sort(), ['a1', 'c3']);

    // Poller happy path posts run id + sessions to the desired endpoint.
    let seenUrl = ''; let seenBody = null;
    const poller2 = createDesiredStatePoller({
      callbackUrl: 'https://bot.example.test/internal/github-relay',
      callbackSecret: 'cb', runId: '99',
      reconcile: server.reconcileDesired, sessionViews: server.hlsSessionViews,
      fetchImpl: async (url, init) => {
        seenUrl = String(url); seenBody = JSON.parse(init.body);
        return Response.json({ sessions: [mk('a1')], pollAfterSec: 20 });
      },
    });
    await poller2.pollOnce();
    assert.equal(seenUrl, 'https://bot.example.test/internal/github-desired');
    assert.equal(seenBody.run_id, '99');
    assert.deepEqual(seenBody.sessions.map((x) => x.id).sort(), ['a1', 'c3']);
    assert.deepEqual(server.hlsSessionViews().map((x) => x.id), ['a1']);
  });
});
