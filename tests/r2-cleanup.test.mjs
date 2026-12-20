import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaylistSession } from '../src/relay/session.mjs';
import { createRelayServer } from '../scripts/relay-server.mjs';

// The R2 storage/runtime modules import @aws-sdk/client-s3 at module
// level. Their tests run wherever dependencies are installed and skip
// cleanly where they are not, like a bare local checkout.
let R2Storage = null;
let createR2Session = null;
try { ({ R2Storage } = await import('../src/storage/r2.mjs')); } catch { /* sdk absent */ }
try { ({ createR2Session } = await import('../src/runtime/r2-session.mjs')); } catch { /* sdk absent */ }

function bucketStorage(objects = new Map()) {
  return {
    objects,
    prefixSweeps: [],
    publicUrl(key) { return 'https://cdn.test/' + key; },
    async copy(uri, key) { objects.set(key, uri); return this.publicUrl(key); },
    async publish(key, body) { objects.set(key, body); },
    async remove(key) { objects.delete(key); },
    async removePrefix(prefix) {
      this.prefixSweeps.push(prefix);
      let deleted = 0;
      for (const key of [...objects.keys()]) {
        if (key.startsWith(prefix)) { objects.delete(key); deleted++; }
      }
      return deleted;
    },
  };
}

const MASTER = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Arabic",URI="audio.m3u8"\n' +
  '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"\nvideo.m3u8';

function mediaBody(name, first) {
  return ['#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${first}`,
    '#EXT-X-MAP:URI="init.mp4"',
    `#EXTINF:3.84,\n${name}-${first}.m4s`,
    `#EXTINF:3.84,\n${name}-${first + 1}.m4s`].join('\n');
}

// A two-track session whose window advanced once, so each track has a
// segment in the window, one segment pending retention deletion (not
// yet due), an initialization map, both playlists and the master.
async function liveSession(storage, { baseKey = 'hls-test/aaa', now } = {}) {
  const session = new PlaylistSession({ baseKey, capacity: 2, storage, now });
  const tracks = session.discover(MASTER, 'https://example.test/master.m3u8');
  for (const first of [10, 11]) {
    await session.updateTrack(tracks[0], mediaBody('video', first));
    await session.updateTrack(tracks[1], mediaBody('audio', first));
  }
  await session.collect();
  return { session, tracks };
}

test('cleanup sweep deletes only the stopped session prefix, everything in it', async () => {
  const objects = new Map();
  const storage = bucketStorage(objects);
  const { session, tracks } = await liveSession(storage, { now: () => 0 });
  // Orphans the session no longer tracks, plus another channel that
  // must survive untouched.
  objects.set('hls-test/aaa/config.json', '{}');
  objects.set('hls-test/aaa/track-0/g0/s99.m4s', 'leftover');
  objects.set('hls-test/bbb/master.m3u8', 'other');
  objects.set('hls-test/bbb/track-0/g0/s11.m4s', 'other');

  const own = [...objects.keys()].filter(key => key.startsWith('hls-test/aaa/'));
  // Master, 2 track playlists, 2 init maps, window + pending segments.
  assert.ok(own.includes('hls-test/aaa/master.m3u8'));
  assert.ok(own.includes('hls-test/aaa/track-0.m3u8'));
  assert.ok(own.includes('hls-test/aaa/track-1.m3u8'));
  assert.ok(own.includes('hls-test/aaa/track-0/init-0.mp4'));
  assert.ok(own.some(key => key.endsWith('/s10.m4s')), 'pending-retention segment present');
  assert.ok(own.some(key => key.endsWith('/s12.m4s')), 'unexpired window segment present');

  const result = await session.cleanup({ sweep: true });
  assert.deepEqual(result, { deleted: own.length, failed: 0, timedOut: false });
  assert.deepEqual(storage.prefixSweeps, ['hls-test/aaa/']);
  assert.deepEqual([...objects.keys()].sort(),
    ['hls-test/bbb/master.m3u8', 'hls-test/bbb/track-0/g0/s11.m4s']);

  // Idempotent, and a closed session cannot republish anything.
  assert.deepEqual(await session.cleanup({ sweep: true }), result);
  assert.equal(storage.prefixSweeps.length, 1);
  assert.equal(await session.updateTrack(tracks[0], mediaBody('video', 12)), false);
  await session.publishMasterIfDue();
  assert.equal(objects.size, 2);
});

test('cleanup without sweep deletes known keys only, other session untouched', async () => {
  const objects = new Map();
  const storage = bucketStorage(objects);
  delete storage.removePrefix;
  const { session } = await liveSession(storage, { now: () => 0 });
  objects.set('hls-test/aaa/config.json', '{}');
  objects.set('hls-test/bbb/master.m3u8', 'other');

  const result = await session.cleanup();
  assert.equal(result.failed, 0);
  assert.equal(result.timedOut, false);
  const remaining = [...objects.keys()].sort();
  // Master, playlists, window and pending segments are gone. The init
  // maps (known only by URL) and the unknown orphan remain: that is
  // exactly why the R2 runtime sweeps the prefix instead.
  assert.deepEqual(remaining, [
    'hls-test/aaa/config.json',
    'hls-test/aaa/track-0/init-0.mp4',
    'hls-test/aaa/track-1/init-0.mp4',
    'hls-test/bbb/master.m3u8',
  ]);
});

test('retention collect: pending segment waits out the 240s retention, then deletes alone', async () => {
  const objects = new Map();
  const storage = bucketStorage(objects);
  let clock = 0;
  const { session } = await liveSession(storage, { now: () => clock });
  const pending = [...objects.keys()].filter(key => key.endsWith('/s10.m4s'));
  assert.equal(pending.length, 2);

  await session.collect();
  assert.ok(pending.every(key => objects.has(key)), 'not deleted before retention expires');

  clock = 240001; // retention = 240s after the segment leaves the window
  await session.collect();
  assert.ok(pending.every(key => !objects.has(key)), 'deleted once due');
  assert.ok(objects.has('hls-test/aaa/master.m3u8'));
  assert.ok(objects.has('hls-test/aaa/track-0.m3u8'));
  assert.ok([...objects.keys()].some(key => key.endsWith('/s12.m4s')));
});

test('cleanup retries a failing sweep and reports failure without throwing', async () => {
  let calls = 0;
  const flaky = {
    publicUrl: key => 'https://cdn.test/' + key,
    async removePrefix() { calls++; if (calls === 1) throw new Error('r2 down'); return 7; },
  };
  const recovered = new PlaylistSession({ baseKey: 'hls-test/aaa', capacity: 2, storage: flaky });
  assert.deepEqual(await recovered.cleanup({ sweep: true, retryDelayMs: 1 }),
    { deleted: 7, failed: 0, timedOut: false });
  assert.equal(calls, 2);

  calls = 0;
  const down = {
    publicUrl: key => 'https://cdn.test/' + key,
    async removePrefix() { calls++; throw new Error('r2 down'); },
  };
  const failed = new PlaylistSession({ baseKey: 'hls-test/aaa', capacity: 2, storage: down });
  const result = await failed.cleanup({ sweep: true, retryDelayMs: 1 });
  assert.equal(result.deleted, 0);
  assert.equal(result.failed, null); // remaining count unknown after a failed sweep
  assert.equal(result.timedOut, false);
  assert.match(result.error, /r2 down/);
  assert.equal(calls, 2);
});

test('cleanup retries failed known-key deletes and counts the rest', async () => {
  const objects = new Map();
  const storage = bucketStorage(objects);
  delete storage.removePrefix;
  const { session } = await liveSession(storage, { now: () => 0 });
  const realRemove = storage.remove.bind(storage);
  let masterAttempts = 0;
  storage.remove = async key => {
    if (key.endsWith('/master.m3u8')) { masterAttempts++; throw new Error('nope'); }
    return realRemove(key);
  };
  const result = await session.cleanup({ retryDelayMs: 1 });
  assert.equal(result.failed, 1);
  assert.ok(result.deleted > 0);
  assert.equal(masterAttempts, 2);
  assert.ok(objects.has('hls-test/aaa/master.m3u8'));
  assert.ok(!objects.has('hls-test/aaa/track-0.m3u8'));
});

test('cleanup is bounded: a hanging delete reports timedOut instead of hanging stop', async () => {
  const storage = {
    publicUrl: key => 'https://cdn.test/' + key,
    removePrefix: () => new Promise(() => {}),
  };
  const session = new PlaylistSession({ baseKey: 'hls-test/aaa', capacity: 2, storage });
  const started = Date.now();
  const result = await session.cleanup({ sweep: true, timeoutMs: 50 });
  assert.deepEqual(result, { deleted: 0, failed: null, timedOut: true });
  assert.ok(Date.now() - started < 1000);
});

const KEY = 'k'.repeat(40);

async function withServer(options, run) {
  const server = createRelayServer({
    relayKey: KEY,
    upstreamHosts: 'cdn.example.test',
    originHosts: 'player.example.test',
    ...options,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base, server); } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function fakeSessions(events) {
  const sessions = [];
  const startHls = async ({ id, source }) => {
    const session = {
      id, source, ready: true,
      masterUrl: `https://cdn.example.test/hls/${id}/master.m3u8`,
      done: new Promise(() => {}),
      stopped: false,
      async stop() {
        await new Promise(resolve => setTimeout(resolve, 20));
        this.stopped = true;
        events.push(`stopped:${id}:${source}`);
      },
    };
    sessions.push(session);
    events.push(`started:${id}:${source}`);
    return session;
  };
  return { sessions, startHls };
}

const post = (base, body) => fetch(`${base}/hls`, {
  method: 'POST',
  headers: { 'x-relay-key': KEY, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const del = (base, query = '') => fetch(`${base}/hls${query}`, {
  method: 'DELETE', headers: { 'x-relay-key': KEY },
});
const target = (id, name) => ({
  id, u: `https://cdn.example.test/${name}/master.m3u8`, o: 'https://player.example.test',
});

test('DELETE awaits the session stop cleanup and leaves other channels running', async () => {
  const events = [];
  const { sessions, startHls } = fakeSessions(events);
  await withServer({ hlsConfigured: true, startHls }, async base => {
    await post(base, target('a', 'one'));
    await post(base, target('b', 'two'));

    const one = await (await del(base, '?id=a')).json();
    assert.deepEqual(one, { id: 'a', status: 'stopped' });
    assert.equal(sessions[0].stopped, true, 'cleanup finished before the response');
    assert.equal(sessions[1].stopped, false, 'other channel untouched');

    const all = await (await del(base)).json();
    assert.deepEqual(all, { status: 'stopped' });
    assert.equal(sessions[1].stopped, true);
  });
});

test('replacing a channel awaits the old cleanup before starting the new session', async () => {
  const events = [];
  const { startHls } = fakeSessions(events);
  await withServer({ hlsConfigured: true, startHls }, async base => {
    await post(base, target('a', 'one'));
    await post(base, target('a', 'moved'));
    assert.deepEqual(events, [
      'started:a:https://cdn.example.test/one/master.m3u8',
      'stopped:a:https://cdn.example.test/one/master.m3u8',
      'started:a:https://cdn.example.test/moved/master.m3u8',
    ]);
  });
});

test('a hanging stop cannot hang DELETE: bounded, cleanup reported pending', async () => {
  const startHls = async () => ({
    masterUrl: 'https://cdn.example.test/hls/a/master.m3u8', ready: true,
    done: new Promise(() => {}), stop: () => new Promise(() => {}),
  });
  await withServer({ hlsConfigured: true, startHls, hlsStopTimeoutMs: 50 }, async base => {
    await post(base, target('a', 'one'));
    const started = Date.now();
    const body = await (await del(base, '?id=a')).json();
    assert.deepEqual(body, { id: 'a', status: 'stopped', cleanup: 'pending' });
    assert.ok(Date.now() - started < 1000);
  });
});

test('stopHlsSessions stops every session for process shutdown', async () => {
  const events = [];
  const { sessions, startHls } = fakeSessions(events);
  await withServer({ hlsConfigured: true, startHls }, async (base, server) => {
    await post(base, target('a', 'one'));
    await post(base, target('b', 'two'));
    await server.stopHlsSessions();
    assert.ok(sessions.every(session => session.stopped));
    const status = await (await fetch(`${base}/hls`, { headers: { 'x-relay-key': KEY } })).json();
    assert.equal(status.sessions.length, 0);
  });
});

test('R2 removePrefix pages, deletes only its prefix and rejects broad prefixes',
  { skip: !R2Storage && '@aws-sdk/client-s3 not installed' }, async () => {
    const calls = [];
    const client = {
      async send(command) {
        calls.push(command);
        if (command.constructor.name === 'ListObjectsV2Command') {
          return command.input.ContinuationToken
            ? { Contents: [{ Key: 'hls-test/aaa/track-0.m3u8' }], IsTruncated: false }
            : {
                Contents: [
                  { Key: 'hls-test/aaa/master.m3u8' },
                  { Key: 'hls-test/bbb/master.m3u8' }, // outside: never deleted
                  { Key: 'hls-test/aaa/track-0/g0/s12.m4s' },
                ],
                IsTruncated: true, NextContinuationToken: 'page-2',
              };
        }
        return {};
      },
    };
    const storage = new R2Storage({
      client, bucket: 'bucket', publicBase: 'https://cdn.test',
      async readSource() { throw new Error('unused'); },
    });
    assert.equal(await storage.removePrefix('hls-test/aaa/'), 3);
    const deletes = calls.filter(c => c.constructor.name === 'DeleteObjectsCommand')
      .flatMap(c => c.input.Delete.Objects.map(object => object.Key));
    assert.deepEqual(deletes.sort(), [
      'hls-test/aaa/master.m3u8',
      'hls-test/aaa/track-0.m3u8',
      'hls-test/aaa/track-0/g0/s12.m4s',
    ]);
    const lists = calls.filter(c => c.constructor.name === 'ListObjectsV2Command');
    assert.equal(lists[0].input.Prefix, 'hls-test/aaa/');
    assert.equal(lists[1].input.ContinuationToken, 'page-2');

    for (const bad of ['', '/', 'hls-test/aaa', '/hls-test/aaa/', '../x/', 'a/../b/']) {
      const before = calls.length;
      await assert.rejects(storage.removePrefix(bad), /Invalid object prefix/);
      assert.equal(calls.length, before, `no storage call for ${JSON.stringify(bad)}`);
    }

    const failing = new R2Storage({
      client: {
        async send(command) {
          return command.constructor.name === 'ListObjectsV2Command'
            ? { Contents: [{ Key: 'hls-test/aaa/master.m3u8' }], IsTruncated: false }
            : { Errors: [{ Key: 'hls-test/aaa/master.m3u8', Code: 'InternalError' }] };
        },
      },
      bucket: 'bucket', publicBase: 'https://cdn.test',
      async readSource() { throw new Error('unused'); },
    });
    await assert.rejects(failing.removePrefix('hls-test/aaa/'), /Prefix delete failed/);
  });

test('R2 runtime close deletes the whole session prefix and is idempotent',
  { skip: !createR2Session && '@aws-sdk/client-s3 not installed' }, async () => {
    const bucket = new Map();
    let listCalls = 0;
    const client = {
      async send(command) {
        const { input } = command;
        switch (command.constructor.name) {
          case 'PutObjectCommand': bucket.set(input.Key, input.Body); return {};
          case 'DeleteObjectCommand': bucket.delete(input.Key); return {};
          case 'ListObjectsV2Command':
            listCalls++;
            return {
              Contents: [...bucket.keys()]
                .filter(key => key.startsWith(input.Prefix)).map(Key => ({ Key })),
              IsTruncated: false,
            };
          case 'DeleteObjectsCommand':
            for (const object of input.Delete.Objects) bucket.delete(object.Key);
            return {};
          default: throw new Error(`unexpected ${command.constructor.name}`);
        }
      },
    };
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow.m3u8\n';
    const media = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:1\n' +
      '#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\nseg1.m4s\n';
    const fetchImpl = async url => String(url).endsWith('.m3u8')
      ? new Response(String(url).endsWith('master.m3u8') ? master : media)
      : new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-length': '3' } });
    const controller = new AbortController();
    const runtime = createR2Session({
      accountId: 'example', bucket: 'test', publicBase: 'https://cdn.example.test',
      client, signal: controller.signal, fetchImpl,
    });
    await runtime.run('https://cdn.example.test/master.m3u8', {
      onCycle() { if (runtime.session.masterPublished) controller.abort(); },
    });
    const published = [...bucket.keys()];
    assert.ok(published.some(key => key.endsWith('/master.m3u8')));
    assert.ok(published.some(key => key.endsWith('/track-0.m3u8')));
    assert.ok(published.some(key => key.endsWith('/init-0.mp4')));
    assert.ok(published.some(key => key.endsWith('/s1.m4s')));

    const result = await runtime.close();
    assert.deepEqual(result, { deleted: published.length, failed: 0, timedOut: false });
    assert.equal(bucket.size, 0);

    const lists = listCalls;
    assert.deepEqual(await runtime.close(), result);
    assert.equal(listCalls, lists, 'second close does not sweep again');

    // A runtime that never ran published nothing and touches no storage.
    const idle = createR2Session({
      accountId: 'example', bucket: 'test', publicBase: 'https://cdn.example.test', client,
    });
    assert.equal((await idle.close()).skipped, true);
    assert.equal(listCalls, lists);
  });
