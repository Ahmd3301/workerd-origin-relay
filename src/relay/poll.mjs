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
// A slow rendition must not hold the others hostage. Each track keeps
// its in-flight fetch across cycles: a fetch that misses the per-cycle
// deadline is left running, the cycle reuses that track's last
// playlist (the session holds that track's previous published
// playlist and publishes the fresh renditions), and the result is
// picked up when it lands. A fetch still pending a full deadline
// later is superseded by a fresh one instead of blocking every
// following cycle behind a hung request (playlist timeout 5s used to
// freeze one track for several segment periods, then jump +2/+3);
// results are accepted in fetch-start order, so a superseded fetch
// landing late can never overwrite a fresher playlist.
// Delay from a cycle's start to the next cycle's start.
export function nextPollDelayMs({ changed, segmentMs, unchangedStreak = 0,
  advanced = null, partial = false }) {
  if (!Number.isFinite(segmentMs) || segmentMs <= 0) return 1000;
  // A partial advance (some core renditions held) or a body-only
  // change with no live-edge advance (EXT-X-START decay) must retry
  // quickly: waiting a full segment period here is what turned a
  // one-track hiccup into a 7-12s freeze for that rendition, then
  // a +2/+3 jump, even though its segment copy had long landed.
  if (partial) return 500;
  if (changed && advanced === false) return 350;
  if (changed) {
    const lead = Math.min(350, segmentMs * 0.1);
    return Math.max(250, segmentMs - lead);
  }
  // Unchanged: the origin has not listed a new segment yet (its
  // playlist may be CDN-cached in batches). Retry fast and keep
  // the cap low so detection lag stays under a second; the old
  // 1.4-1.9s cap added seconds after a batch finally landed.
  const retry = 350 * 2 ** Math.min(Math.max(unchangedStreak - 1, 0), 1);
  return Math.min(retry, 700);
}

// Failure backoff, capped at one segment period once the session is
// publishing (see the scheduling loop): a transient failure must not
// freeze publishing for multiples of the segment duration.
export function failureBackoffMs(failures, segmentMs) {
  if (!failures) return 0;
  const cap = segmentMs ? Math.max(1000, segmentMs) : 30000;
  return Math.min(cap, 1000 * 2 ** Math.min(failures - 1, 5));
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
  const state = new Map(tracks.map(track => [track,
    { last: null, pending: null, pendingSince: 0, fetchId: 0, acceptedId: 0 }]));
  let failures = 0;
  let unchangedStreak = 0;
  // An ended (VOD) source never changes: once the session marks it
  // static, reuse the fetched playlists instead of re-downloading
  // thousands of segment lines per track every cycle. The virtual
  // live position advances from the wall clock inside the session.
  // Refetch every 10 minutes in case the asset at the URL is replaced.
  let staticEntries = null;
  let staticAt = 0;
  let nextAt = now();

  async function fetchTrack(track) {
    const entry = state.get(track);
    if (!entry.pending ||
        (entry.last !== null &&
         now() - entry.pendingSince > Math.max(playlistTimeoutMs * 2, 1200))) {
      // Superseding at the 800ms deadline spawned a duplicate
      // origin fetch every retry cycle while the first was still
      // running (5s transport timeout): under origin slowness the
      // duplicates themselves became the load that kept playlists
      // slow. The deadline race below still returns the last
      // playlist at 800ms; a fresh fetch starts only once the
      // pending one is clearly hung.
      const fetchId = ++entry.fetchId;
      entry.pendingSince = now();
      const pending = Promise.resolve()
        .then(() => readPlaylist(track, signal))
        .then(text => {
          // Accept in fetch-start order: a slow superseded fetch may
          // still be the freshest result available when it lands,
          // but never overwrites a result from a fetch started later.
          if (fetchId > entry.acceptedId) {
            entry.acceptedId = fetchId;
            entry.last = text;
          }
          if (entry.pending === pending) entry.pending = null;
          return text;
        }, error => {
          if (entry.pending === pending) entry.pending = null;
          throw error;
        });
      entry.pending = pending;
      // A fetch abandoned by the deadline race below must not surface
      // as an unhandled rejection if it later fails.
      entry.pending.catch(() => {});
    }
    if (entry.last === null) {
      // Even the first fetch gets a deadline: a hung first request
      // used to block the cycle (and therefore the whole channel)
      // until the transport timeout, with no retry. The fetch keeps
      // running and its result is accepted if it lands later.
      let timer;
      try {
        return await Promise.race([
          entry.pending,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Playlist fetch timeout')),
              playlistTimeoutMs * 4);
            timer.unref?.();
          }),
        ]);
      } finally { clearTimeout(timer); }
    }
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
      let entries;
      if (staticEntries && session.staticSource &&
          now() - staticAt < 600000) {
        entries = staticEntries;
      } else {
        const results = await Promise.allSettled(tracks.map(fetchTrack));
        if (signal?.aborted) break;
        entries = [];
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') entries.push([tracks[index], result.value]);
          else onError({ track: tracks[index], error: result.reason, failures: failures + 1 });
        });
        if (!entries.length) throw results[0].reason;
      }
      changed = await session.updateAll(entries);
      // staticSource is only known after the first updateAll parses
      // the ended playlists, so cache for reuse here, not at fetch.
      if (session.staticSource && entries.length === tracks.length) {
        staticEntries = entries;
        staticAt = now();
      }
      failures = 0;
      const info = session.lastPublishInfo;
      unchangedStreak = changed && info?.advanced && !info?.partial
        ? 0 : unchangedStreak + 1;
      onCycle({ changed, tracks: entries.map(([track]) => track) });
    } catch (error) {
      if (signal?.aborted) break;
      failures++;
      onError({ error, failures });
    }
    const segmentMs = session.refDuration ? session.refDuration * 1000 : null;
    const info = session.lastPublishInfo;
    const period = periodMs ?? nextPollDelayMs(
      { changed, segmentMs, unchangedStreak,
        advanced: info ? info.advanced : null,
        partial: Boolean(info?.partial) });
    // Failure backoff is capped at one segment period once the
    // session is publishing: the old 1/2/4/8/16/30s ladder turned a
    // single transient copy failure into a 7-13s publish freeze.
    // Retrying once per segment period is the same request rate as
    // normal polling. Before the first segment duration is known
    // (master fetch failing), the long ladder still applies.
    const backoff = failureBackoffMs(failures, segmentMs);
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
