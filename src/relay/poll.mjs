import { setTimeout as delay } from 'node:timers/promises';

// One coordinated cycle for every rendition: all track playlists are
// fetched in parallel, then the session cuts them to a common aligned
// window and publishes them together. Independent per-track loops let
// audio and video windows drift a segment apart, which players render
// as desync. The caller owns the transport and lifetime.
//
// Scheduling is deadline-based, not sleep-after-work: cycles start on a
// fixed grid (half a segment by default), so the time a cycle spends
// fetching/copying/publishing is subtracted from the wait instead of
// added to it. Sleeping a whole segment after each cycle made the
// publish period cycle-time + segment-duration (6-12s), so playlists
// advanced in batches of two or three segments and froze in between.
//
// A slow rendition must not hold the others hostage, but publishing the
// fast tracks without it would break the atomic alignment. So each
// track keeps its in-flight fetch across cycles: a fetch that misses
// the per-cycle deadline is left running (never duplicated), the cycle
// reuses that track's last playlist, and the fresh result is picked up
// by the next cycle on the grid. Alignment and sync are preserved; the
// worst case is one grid period without a new segment, not a freeze.
export async function pollSession({
  session, source, readPlaylist, signal,
  onError = () => {}, onCycle = () => {},
  playlistTimeoutMs = 2500, periodMs = null, now = Date.now,
}) {
  const master = await readPlaylist(source, signal);
  const tracks = session.discover(master, source);
  const state = new Map(tracks.map(track => [track, { last: null, pending: null }]));
  let failures = 0;
  let nextAt = now();

  async function fetchTrack(track) {
    const entry = state.get(track);
    if (!entry.pending) {
      entry.pending = Promise.resolve()
        .then(() => readPlaylist(track, signal))
        .then(text => { entry.last = text; entry.pending = null; return text; },
          error => { entry.pending = null; throw error; });
      // A fetch abandoned by the deadline race below must not surface
      // as an unhandled rejection if it later fails.
      entry.pending.catch(() => {});
    }
    if (entry.last === null) return entry.pending;
    let timer;
    try {
      return await Promise.race([
        entry.pending.catch(error => { onError({ track, error, failures: failures + 1 }); return entry.last; }),
        new Promise(resolve => { timer = setTimeout(() => resolve(entry.last), playlistTimeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  while (!signal?.aborted) {
    const cycleStart = now();
    try {
      const results = await Promise.allSettled(tracks.map(fetchTrack));
      if (signal?.aborted) break;
      const entries = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') entries.push([tracks[index], result.value]);
        else onError({ track: tracks[index], error: result.reason, failures: failures + 1 });
      });
      if (!entries.length) throw results[0].reason;
      const changed = await session.updateAll(entries);
      failures = 0;
      onCycle({ changed, tracks: entries.map(([track]) => track) });
    } catch (error) {
      if (signal?.aborted) break;
      failures++;
      onError({ error, failures });
    }
    const target = Math.min(...[...session.tracks.values()]
      .map(track => track.publisher?.targetDuration || 1));
    const period = periodMs ?? Math.max(250, target * 500);
    const backoff = failures ? Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5)) : 0;
    nextAt = Math.max(nextAt + period, cycleStart + backoff);
    const waitMs = nextAt - now();
    if (waitMs <= 0) { nextAt = now(); continue; }
    try { await delay(waitMs, undefined, { signal }); }
    catch (error) { if (!signal?.aborted) throw error; }
  }
  await session.collect();
}
