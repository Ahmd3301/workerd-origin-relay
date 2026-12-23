import test from 'node:test';
import assert from 'node:assert/strict';
import { TrackPublisher } from '../src/relay/track.mjs';

// Field failure: overlapping playlists carried the same media
// sequence with different segment hashes (s873-<hash-a> in one
// playlist, s873-<hash-b> in the next). Players reported media
// sequence mismatch, recovered, switched quality, and froze video
// while audio continued. These tests pin the structural rule: a
// published number belongs to one segment identity for the session.

function fakeStorage() {
  const objects = new Map();
  const copies = [];
  return {
    objects,
    copies,
    publicUrl: key => `https://cdn.example/${key}`,
    async copy(source, key) {
      copies.push({ source, key });
      objects.set(key, source);
      return { uri: this.publicUrl(key), bytes: 1000 };
    },
    async publish(key, body) { objects.set(key, body); },
    async remove(key) { objects.delete(key); },
  };
}

const seg = (id, sequence, extra = {}) => ({
  uri: `https://origin.example/seg-${id}.ts`,
  duration: 3.84,
  discontinuity: false,
  sequence,
  ...extra,
});

function publisher(storage = fakeStorage()) {
  return new TrackPublisher({
    capacity: 7,
    playlistKey: 'session/track-0.m3u8',
    storage,
  });
}

async function publish(track, selected) {
  const prepared = await track.prepare(
    { targetDuration: 4, discontinuitySequence: 0 }, selected);
  track.commit(prepared);
  return prepared;
}

const pairs = prepared => prepared.selected.map(segment => [
  segment.sequence,
  segment.uri.split('/').at(-1),
]);

test('one-segment overlapping shift anchors known segments and assigns only the new tail', async () => {
  const track = publisher();
  await publish(track, ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    .map((id, i) => seg(id, 10 + i)));

  // Every proposal shifted one number earlier, as after a DUP/SKIP
  // refill. The old guard tolerated shifts within one window.
  const next = await publish(track, ['b', 'c', 'd', 'e', 'f', 'g', 'h']
    .map((id, i) => seg(id, 10 + i)));

  assert.deepEqual(pairs(next), [
    [11, 'seg-b.ts'], [12, 'seg-c.ts'], [13, 'seg-d.ts'],
    [14, 'seg-e.ts'], [15, 'seg-f.ts'], [16, 'seg-g.ts'],
    [17, 'seg-h.ts'],
  ]);
});

test('one-segment gap does not renumber published segments; post-gap segment is a discontinuity', async () => {
  const track = publisher();
  await publish(track, ['a', 'b', 'c', 'd'].map((id, i) => seg(id, 10 + i)));

  // d is missing from the next candidate; e/f proposals keep the gap.
  const next = await publish(track, [
    seg('b', 11), seg('c', 12), seg('e', 14), seg('f', 15),
  ]);
  // d already owns 13, so e cannot take it. The window shortens and
  // starts at e's own number instead of renumbering b/c/e/f.
  assert.deepEqual(pairs(next), [
    [14, 'seg-e.ts'], [15, 'seg-f.ts'],
  ]);
  assert.equal(next.selected[0].discontinuity, true);

  // The following cycle retains e/f at 14/15 instead of moving them
  // back to their original proposal numbers.
  const after = await publish(track, [
    seg('c', 12), seg('e', 14), seg('f', 15), seg('g', 16),
  ]);
  assert.deepEqual(pairs(after), [
    [14, 'seg-e.ts'], [15, 'seg-f.ts'], [16, 'seg-g.ts'],
  ]);
});

test('older refill segment is omitted instead of reusing a published number', async () => {
  const track = publisher();
  await publish(track, ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    .map((id, i) => seg(id, 10 + i)));

  const next = await publish(track, [
    seg('older', 10), seg('c', 12), seg('d', 13), seg('e', 14),
    seg('f', 15), seg('g', 16), seg('h', 17),
  ]);
  assert.equal(next.selected.length, 6, 'shorter window temporarily');
  assert.deepEqual(pairs(next)[0], [12, 'seg-c.ts']);
  assert.deepEqual(pairs(next).at(-1), [17, 'seg-h.ts']);
  assert.ok(!next.selected.some(segment => segment.uri.includes('older')));
});

test('restart window begins after the last published number', async () => {
  const track = publisher();
  await publish(track, ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    .map((id, i) => seg(id, 10 + i)));

  const restarted = await publish(track,
    ['p', 'q', 'r', 's', 't', 'u', 'v'].map((id, i) => seg(id, i)));
  assert.deepEqual(restarted.selected.map(s => s.sequence),
    [17, 18, 19, 20, 21, 22, 23]);
  assert.equal(restarted.selected[0].discontinuity, true);
});

test('prefetch/smoothing copy does not freeze a guessed sequence into the object name', async () => {
  const storage = fakeStorage();
  const track = publisher(storage);
  await publish(track, [seg('a', 10), seg('b', 11)]);

  // Copied early with a guessed next number, as prefetch and held
  // smoothing segments are.
  const prefetched = await track.copySegment(seg('x', 12), { priority: 0 });
  assert.doesNotMatch(prefetched.objectKey, /s12(?:-|\.)/);
  assert.match(prefetched.objectKey, /g0\/[0-9a-f]{16}\.ts$/);

  // Another new segment takes 12; x is finally published at 13, but
  // its already-copied object name does not change or claim 12.
  const next = await publish(track, [
    seg('b', 11), seg('y', 12), seg('x', 13),
  ]);
  assert.deepEqual(pairs(next), [
    [11, 'seg-b.ts'], [12, 'seg-y.ts'], [13, 'seg-x.ts'],
  ]);
  assert.equal(next.next.segments.at(-1).objectKey, prefetched.objectKey);
  assert.equal(storage.copies.filter(copy =>
    copy.source.endsWith('/seg-x.ts')).length, 1);
});

test('VOD loop reuses the URI only as a new occurrence at a later number', async () => {
  const track = publisher();
  const vodSeg = (loop, index, sequence) => seg(index, sequence, {
    identityKey: `vod:${loop}:${index}`,
  });
  await publish(track, [vodSeg(0, 0, 0), vodSeg(0, 1, 1)]);
  const wrapped = await publish(track, [
    vodSeg(0, 1, 1), vodSeg(1, 0, 2), vodSeg(1, 1, 3),
  ]);
  assert.deepEqual(pairs(wrapped), [
    [1, 'seg-1.ts'], [2, 'seg-0.ts'], [3, 'seg-1.ts'],
  ]);
  assert.equal(track.sequenceByIdentity.get('vod:0:0'), 0);
  assert.equal(track.sequenceByIdentity.get('vod:1:0'), 2);
  assert.notEqual(track.identityBySequence.get(0),
    track.identityBySequence.get(2));
});

test('property: across shifting/gapped cycles one number never carries a different URI', async () => {
  const track = publisher();
  const uriBySequence = new Map();
  const sequenceByUri = new Map();
  let publishedEnd = -Infinity;
  let seed = 0x5eed;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (let cycle = 0; cycle < 240; cycle++) {
    const endId = cycle + 6;
    const startId = Math.max(0, endId - 6 - (random() < 0.25 ? 1 : 0));
    const shift = [-1, 0, 0, 1][Math.floor(random() * 4)];
    const missing = random() < 0.3
      ? startId + 1 + Math.floor(random() * Math.max(1, endId - startId - 1))
      : -1;
    const selected = [];
    for (let id = startId; id <= endId; id++) {
      if (id === missing) continue;
      selected.push(seg(id, 100 + id + shift));
      if (random() < 0.08) selected.push(seg(id, 101 + id + shift)); // DUP
    }
    const prepared = await track.prepare(
      { targetDuration: 4, discontinuitySequence: 0 }, selected);
    if (!prepared.selected.length ||
        prepared.endSequence < publishedEnd) continue;
    track.commit(prepared);
    publishedEnd = Math.max(publishedEnd, prepared.endSequence);

    prepared.selected.forEach((segment, i) => {
      if (i > 0) {
        assert.equal(segment.sequence,
          prepared.selected[i - 1].sequence + 1,
          `cycle ${cycle}: playlist positions consecutive`);
      }
      const previousUri = uriBySequence.get(segment.sequence);
      assert.ok(previousUri === undefined || previousUri === segment.uri,
        `cycle ${cycle}: sequence ${segment.sequence} changed URI`);
      uriBySequence.set(segment.sequence, segment.uri);
      const previousSequence = sequenceByUri.get(segment.uri);
      assert.ok(previousSequence === undefined ||
        previousSequence === segment.sequence,
      `cycle ${cycle}: URI changed sequence`);
      sequenceByUri.set(segment.uri, segment.sequence);
    });
  }
  assert.ok(uriBySequence.size > 200, 'property exercised many segments');
});
