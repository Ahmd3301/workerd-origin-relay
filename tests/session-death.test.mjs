import test from 'node:test';
import assert from 'node:assert/strict';
import { pollSession } from '../src/relay/poll.mjs';

// Bb live test, 2026-12-23: source advanced 466-468 segments while
// the published edge froze for ~1121s. Two doors led to the same
// forever-freeze: (1) every track fetch failing returns the last
// playlist, updateAll succeeds on stale data and failures reset;
// (2) every copy/publish failing throws each cycle but the loop
// retried the identical dead session forever. Both must end the
// session so the relay revives it under bounded backoff, while a
// fresh-but-unchanged source must never escalate.
const MASTER = 'https://origin.example/master.m3u8';
const TRACK = 'https://origin.example/v0.m3u8';
const PLAYLIST = ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
  '#EXT-X-MEDIA-SEQUENCE:100', '#EXTINF:3.84,',
  'https://origin.example/seg100.ts', ''].join('\n');

function fakeSession(updateAll) {
  return {
    disabledTracks: new Set(), refDuration: 3.84, staticSource: false,
    lastPublishInfo: { advanced: true, partial: false },
    discover: () => [TRACK],
    updateAll,
    collect: async () => {},
  };
}

test('all track fetches failing ends the session for revival', async () => {
  let fetches = 0;
  await assert.rejects(pollSession({
    session: fakeSession(async () => true), source: MASTER,
    periodMs: 1, staleFatalMs: 0,
    readPlaylist: async (url) => {
      if (url === MASTER) return '#EXTM3U\n';
      fetches++;
      if (fetches === 1) return PLAYLIST;
      throw new Error('Source returned HTTP 403');
    },
  }), /revival required/);
});

test('fresh but unchanged source never escalates', async () => {
  const controller = new AbortController();
  let cycles = 0;
  await pollSession({
    session: fakeSession(async () => { if (++cycles >= 6) controller.abort(); return false; }),
    source: MASTER, signal: controller.signal, periodMs: 1, staleFatalMs: 0,
    readPlaylist: async (url) => url === MASTER ? '#EXTM3U\n' : PLAYLIST,
  });
  assert.ok(cycles >= 6);
});

test('bounded consecutive publish failures end the session', async () => {
  let attempts = 0;
  await assert.rejects(pollSession({
    session: fakeSession(async () => { attempts++; throw new Error('copy 403'); }),
    source: MASTER, periodMs: 1, maxConsecutiveFailures: 3,
    readPlaylist: async (url) => url === MASTER ? '#EXTM3U\n' : PLAYLIST,
  }), /copy 403/);
  assert.equal(attempts, 3);
});
