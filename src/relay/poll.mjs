import { setTimeout as delay } from 'node:timers/promises';

// One coordinated cycle for every rendition: all track playlists are
// fetched in parallel, then the session cuts them to a common aligned
// window and publishes them together. Independent per-track loops let
// audio and video windows drift a segment apart, which players render
// as desync. The caller owns the transport and lifetime.
//
// Scheduling is deadline-based, not sleep-after-work, and aligned to
// the segment boundary: after a cycle that published a new segment,
// the next cycle is due one segment duration after this cycle
// started, minus a small lead, so it lands just as the next segment
// appears at the origin instead of up to half a segment later (the
// old fixed grid was targetDuration/2 = 2s at 3.84s segments, adding
// 1s average / 2s worst detection delay to the publish lag). A cycle
// that finds nothing new retries quickly (350ms, backing off), which
// re-learns the boundary phase after any drift. Request volume stays
// at roughly one cycle per segment plus occasional retries, instead
// of two cycles per segment on the old grid. An explicit periodMs
// keeps the fixed-grid behaviour for callers/tests that ask for it.
//
// A slow rendition must not hold the others hostage, but publishing the
// fast tracks without it would break the atomic alignment. So each
// track keeps its in-flight fetch across cycles: a fetch that misses
// the per-cycle deadline is left running (never duplicated), the cycle
// reuses that track's last playlist, and the fresh result is picked up
// by the next cycle on the grid. Alignment and sync are preserved; the
// worst case is one grid period without a new segment, not a freeze.
// Delay from a cycle's start to the next cycle's start.
export function nextPollDelayMs({ changed, segmentMs, unchangedStreak = 0 }) {
  if (!Number.isFinite(segmentMs) || segmentMs <= 0) return 1000;
  if (changed) {
    const lead = Math.min(350, segmentMs * 0.1);
    return Math.max(250, segmentMs - lead);
  }
  const retry = 350 * 2 ** Math.min(Math.max(unchangedStreak - 1, 0), 2);
  return Math.min(retry, Math.max(350, segmentMs / 2));
}

export async function pollSession({
  session, source, readPlaylist, signal,
  onError = () => {}, onCycle = () => {},
  // A slow rendition's playlist is reused after this grace instead of
  // holding the whole publish cycle: at 2500ms one slow track added
  // up to 2.5s to every viewer's latency.
  playlistTimeoutMs = 800, periodMs = null, now = Date.now,
}) {
  const master = await readPlaylist(source, signal);
  const tracks = session.discover(master, source);
  const state = new Map(tracks.map(track => [track, { last: null, pending: null }]));
  let failures = 0;
  let unchangedStreak = 0;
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
    let changed = false;
    try {
      const results = await Promise.allSettled(tracks.map(fetchTrack));
      if (signal?.aborted) break;
      const entries = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') entries.push([tracks[index], result.value]);
        else onError({ track: tracks[index], error: result.reason, failures: failures + 1 });
      });
      if (!entries.length) throw results[0].reason;
      changed = await session.updateAll(entries);
      failures = 0;
      unchangedStreak = changed ? 0 : unchangedStreak + 1;
      onCycle({ changed, tracks: entries.map(([track]) => track) });
    } catch (error) {
      if (signal?.aborted) break;
      failures++;
      onError({ error, failures });
    }
    const segmentMs = session.refDuration ? session.refDuration * 1000 : null;
    const period = periodMs ?? nextPollDelayMs(
      { changed, segmentMs, unchangedStreak });
    const backoff = failures ? Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5)) : 0;
    // Boundary alignment anchors on this cycle's start (when the new
    // segment was first seen), not on the previous deadline, so phase
    // error cannot accumulate. The fixed grid keeps its anchor.
    nextAt = Math.max(
      periodMs ? nextAt + period : cycleStart + period,
      cycleStart + backoff);
    const waitMs = nextAt - now();
    if (waitMs <= 0) { nextAt = now(); continue; }
    try { await delay(waitMs, undefined, { signal }); }
    catch (error) { if (!signal?.aborted) throw error; }
  }
  await session.collect();
}
