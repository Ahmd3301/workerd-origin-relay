import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayServer } from '../scripts/relay-server.mjs';

const KEY = 'k'.repeat(40);
const headers = { 'x-relay-key': KEY, 'content-type': 'application/json' };

async function withServer(options, run) {
  const server = createRelayServer({ relayKey: KEY, hlsConfigured: true, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base); } finally { await new Promise((resolve) => server.close(resolve)); }
}
const post = (base, body) => fetch(`${base}/hls`, { method: 'POST', headers, body: JSON.stringify(body) });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('off/delete: DELETE stops the session and removes it from usage', async () => {
  let stopped = false;
  const startHls = async () => ({
    masterUrl: 'https://cdn.example.test/hls/doc/master.m3u8', ready: true,
    done: new Promise(() => {}), stop() { stopped = true; },
  });
  await withServer({ startHls }, async (base) => {
    const body = { id: 'doc', name: 'Doc', u: 'https://cdn.example.test/live/master.m3u8', o: '' };
    assert.equal((await post(base, body)).status, 202);
    let usage = await (await fetch(`${base}/usage`, { headers })).json();
    assert.deepEqual(usage.streams.map((s) => s.id), ['doc']);

    const del = await (await fetch(`${base}/hls?id=doc`, { method: 'DELETE', headers })).json();
    assert.equal(del.status, 'stopped');
    assert.equal(stopped, true, 'session stop() called');
    assert.deepEqual((await (await fetch(`${base}/hls`, { headers })).json()).sessions, []);
    usage = await (await fetch(`${base}/usage`, { headers })).json();
    assert.deepEqual(usage.streams, [], 'deleted stream does not hang in usage');
  });
});

test('error session backs off instead of restarting on every ensure', async () => {
  let nowMs = 1_700_000_000_000;
  let starts = 0;
  let rejectDone;
  const startHls = async () => {
    starts += 1;
    return {
      masterUrl: 'https://cdn.example.test/hls/bein/master.m3u8', ready: false,
      done: new Promise((_, reject) => { rejectDone = reject; }), stop() {},
    };
  };
  await withServer({ startHls, now: () => nowMs }, async (base) => {
    const body = { id: 'bein', name: 'beIN', u: 'https://cdn.example.test/live/master.m3u8', o: '' };
    assert.equal((await post(base, body)).status, 202);
    rejectDone(new Error('source 403'));
    await tick(); await tick();

    // Bot ensure every ~45s must not restart a dead source each time.
    for (let i = 0; i < 3; i++) {
      nowMs += 45_000;
      const res = await post(base, body);
      assert.equal(res.status, 200);
      const view = await res.json();
      assert.equal(view.status, 'error');
      assert.ok(view.retryInSec > 0, 'cooldown reported');
    }
    assert.equal(starts, 1, 'no restart during cooldown');

    // After the cooldown a retry is allowed again.
    nowMs += 600_000;
    assert.equal((await post(base, body)).status, 202);
    assert.equal(starts, 2);

    // DELETE clears the error entry and its usage record at once.
    rejectDone(new Error('source 403 again'));
    await tick(); await tick();
    await fetch(`${base}/hls?id=bein`, { method: 'DELETE', headers });
    assert.deepEqual((await (await fetch(`${base}/hls`, { headers })).json()).sessions, []);
    const usage = await (await fetch(`${base}/usage`, { headers })).json();
    assert.deepEqual(usage.streams, []);
    // And a fresh start after delete is not blocked by old failures.
    assert.equal((await post(base, body)).status, 202);
    assert.equal(starts, 3);
  });
});

test('start failure is kept as an error entry with backoff, not retried blindly', async () => {
  let starts = 0;
  const startHls = async () => { starts += 1; throw new Error('boom'); };
  await withServer({ startHls }, async (base) => {
    const body = { id: 'bad', name: 'Bad', u: 'https://cdn.example.test/live/master.m3u8', o: '' };
    assert.equal((await post(base, body)).status, 502);
    const again = await post(base, body);
    assert.equal(again.status, 200);
    assert.equal((await again.json()).status, 'error');
    assert.equal(starts, 1, 'second ensure inside cooldown does not restart');
    const list = await (await fetch(`${base}/hls`, { headers })).json();
    assert.deepEqual(list.sessions.map((s) => [s.id, s.status]), [['bad', 'error']]);
  });
});
