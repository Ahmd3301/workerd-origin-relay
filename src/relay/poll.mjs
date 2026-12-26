import { setTimeout as delay } from 'node:timers/promises';
import { parseMedia } from '../hls/playlist.mjs';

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
  advanced = null, partial = false, partialStreak = 0, heldOnly = false }) {
  if (!Number.isFinite(segmentMs) || segmentMs <= 0) return 1000;
  const lead = Math.min(350, segmentMs * 0.1);
  const boundary = Math.max(250, segmentMs - lead);
  // A partial advance (some core renditions held) must retry
  // quickly at first: waiting a full segment period here is what
  // turned a one-track hiccup into a 7-12s freeze for that
  // rendition, then a +2/+3 jump, even though its segment copy had
  // long landed. But an unbounded 500ms retry is its own failure:
  // a persistently held track kept the loop at ~2 cycles/s forever
  // (measured ~7.5 source playlist requests/s for one 5-track
  // stream) without making the held track arrive any sooner. Two
  // fast retries cover copy/fetch landing; after that, back off
  // geometrically to the boundary schedule.
  if (partial) {
    // Held-only retry refetches just the held renditions (usually
    // one), so a flat 500ms cadence costs heldCount*2 requests/s
    // instead of every track; keep it for a few more retries
    // before backing off to the boundary.
    if (heldOnly && partialStreak <= 6) return 500;
    if (partialStreak <= 2) return 500;
    return Math.min(boundary, 500 * 2 ** (partialStreak - 2));
  }
  if (changed && advanced === false) return 350;
  if (changed) return boundary;
  // Unchanged: the origin has not listed a new segment yet (its
  // playlist updates in batches: measured per-track update gaps
  // 1.9-5.7s at 3.84s segments). Retry fast at first so detection
  // lag stays small, then back off to a quarter segment period;
  // hammering every 350-700ms for a whole batch gap multiplies
  // source requests without advancing detection by more than the
  // cap difference.
  const retry = 350 * 2 ** Math.max(unchangedStreak - 1, 0);
  return Math.min(retry, Math.max(700, segmentMs / 4));
}

// Failure backoff, capped at one segment period once the session is
// publishing (see the scheduling loop): a transient failure must not
// freeze publishing for multiples of the segment duration.
export function failureBackoffMs(failures, segmentMs) {
  if (!failures) return 0;
  const cap = segmentMs ? Math.max(1000, segmentMs) : 30000;
  return Math.min(cap, 1000 * 2 ** Math.min(failures - 1, 5));
}

// End sequence of a media playlist, or null when unparseable.
export function playlistEndSequence(text, url) {
  try {
    const media = parseMedia(text, url);
    return media.segments.length ? media.segments.at(-1).sequence : null;
  } catch { return null; }
}

export async function pollSession({
  session, source, readPlaylist, signal,
  onError = () => {}, onCycle = () => {},
  // A slow rendition's playlist is reused after this grace instead of
  // holding the whole publish cycle: at 2500ms one slow track added
  // up to 2.5s to every viewer's latency.
  playlistTimeoutMs = null, periodMs = null, now = Date.now,
  staleFatalMs = null, maxConsecutiveFailures = 12,
}) {
  const master = await readPlaylist(source, signal);
  const tracks = session.discover(master, source);
  const state = new Map(tracks.map(track => [track,
    { last: null, pending: null, pendingSince: 0, fetchId: 0, acceptedId: 0,
      maxEndSeq: null, regressions: 0, errorStreak: 0 }]));
  let failures = 0;
  let unchangedStreak = 0;
  let partialStreak = 0;
  // An ended (VOD) source never changes: once the session marks it
  // static, reuse the fetched playlists instead of re-downloading
  // thousands of segment lines per track every cycle. The virtual
  // live position advances from the wall clock inside the session.
  // Refetch every 10 minutes in case the asset at the URL is replaced.
  let staticEntries = null;
  let staticAt = 0;
  let nextAt = now();
  let prevInfo = null;
  let heldOnly = false;
  let allStaleSince = null;

  // Source playlist fetches measured 0.34-0.92s for one track; the
  // old fixed 800ms deadline routinely reused a stale playlist for
  // a track whose fetch was about to land, marking the cycle
  // partial and feeding the fast-retry loop. Derive the deadline
  // from the segment duration: ~0.35 periods, bounded.
  const effectivePlaylistTimeoutMs = () => playlistTimeoutMs ??
    (session.refDuration
      ? Math.min(1500, Math.max(800, session.refDuration * 350))
      : 800);

  async function fetchTrack(track) {
    const timeoutMs = effectivePlaylistTimeoutMs();
    const entry = state.get(track);
    if (!entry.pending ||
        (entry.last !== null &&
         now() - entry.pendingSince > Math.max(timeoutMs * 2, 1200))) {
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
            // Source CDN regression filter: measured 2026-12-22,
            // every rendition's source playlist regressed by 1-2
            // segments 10-20 times in 180s (stale edge answers),
            // while the true edge only moves forward. Accepting a
            // regressed playlist marks the track lagging, the
            // others publish ahead, and recovery jumps +2/+3.
            // Keep the high-water playlist instead; a regression
            // that persists for 3 consecutive fetches is a genuine
            // origin restart and is accepted for the session's
            // restart remapping.
            const endSeq = playlistEndSequence(text, track);
            if (endSeq !== null && entry.maxEndSeq !== null &&
                endSeq < entry.maxEndSeq && entry.last !== null) {
              entry.regressions++;
              if (entry.regressions >= 3) {
                entry.maxEndSeq = endSeq;
                entry.regressions = 0;
                entry.last = text;
              }
            } else {
              if (endSeq !== null)
                entry.maxEndSeq = Math.max(entry.maxEndSeq ?? endSeq, endSeq);
              entry.regressions = 0;
              entry.last = text;
            }
          }
          entry.errorStreak = 0;
          if (entry.pending === pending) entry.pending = null;
          return entry.last ?? text;
        }, error => {
          entry.errorStreak++;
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
              timeoutMs * 4);
            timer.unref?.();
          }),
        ]);
      } finally { clearTimeout(timer); }
    }
    let timer;
    try {
      return await Promise.race([
        entry.pending.catch(error => { onError({ track, error, failures: failures + 1 }); return entry.last; }),
        new Promise(resolve => { timer = setTimeout(() => resolve(entry.last), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  // Publish-timing probe (HLS_DEBUG_TIMING=1): one compact record per cycle,
  // flushed to <baseKey>/debug.json so the stages that stall can be told
  // apart from outside. Off by default; it must never affect the data path.
  const debugTiming = process.env.HLS_DEBUG_TIMING === '1';
  const debugLog = [];
  let lastFetchMs = null;
  let lastFetchInfo = null;

  while (!signal?.aborted) {
    const cycleStart = now();
    let changed = false;
    try {
      let entries;
      const activeTracks = tracks.filter(track =>
        !session.disabledTracks?.has(track));
      if (staticEntries && session.staticSource &&
          now() - staticAt < 600000) {
        entries = staticEntries;
      } else {
        // Tracks proven duplicate (same audio under another label)
        // are never fetched again once the session disables them.
        // Held-only retry: after a partial publish, refetch only
        // the held renditions and reuse the others' last playlists.
        // Refetching every track at the partial cadence was the
        // request multiplier; the held track is the only one whose
        // answer can change the outcome. Only when the held set is
        // at most half the tracks, else it saves nothing.
        const heldSet = new Set(prevInfo?.heldSources ?? []);
        // Every track is fetched every cycle. Held-only fetching (refetch
        // just the held renditions, reuse the others' last playlists) is
        // what starved the edge once renditions publish on their own
        // windows: the healthy tracks' cached playlists froze at the value
        // they had when the first rendition was held, so nothing new could
        // be published for any track until the held one recovered.
        heldOnly = false;
        const fetchList = heldOnly
          ? activeTracks.filter(track => heldSet.has(track))
          : activeTracks;
        const fetchStartedAt = now();
        const results = await Promise.allSettled(fetchList.map(fetchTrack));
        lastFetchMs = now() - fetchStartedAt;
        if (signal?.aborted) break;
        const fetched = new Map();
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') fetched.set(fetchList[index], result.value);
          else onError({ track: fetchList[index], error: result.reason, failures: failures + 1 });
        });
        entries = [];
        for (const track of activeTracks) {
          if (fetched.has(track)) entries.push([track, fetched.get(track)]);
          else if (heldOnly && state.get(track).last !== null)
            entries.push([track, state.get(track).last]);
        }
        lastFetchInfo = {
          heldOnly,
          fetched: fetchList.length,
          ends: fetchList.map(track => {
            const entry = state.get(track);
            return entry && entry.last ? playlistEndSequence(entry.last, track) : null;
          }),
        };
        if (!entries.length) throw results[0].reason;
      }
      // Fatal-stale escalation (Bb, 2026-12-23): when every track
      // fetch fails (expired signed track URLs / source 403 from the
      // runner), fetchTrack returns the last playlist, updateAll
      // succeeds on stale data, failures reset, and the session
      // looks healthy while the published edge freezes forever --
      // desired-state review keeps it because state never becomes
      // error. A fresh-but-unchanged source is legitimate and never
      // escalates; only all-tracks-failing for a sustained window
      // kills the session so the relay revives it (re-discovering
      // the master for fresh signed URLs) under bounded backoff.
      const activeEntries = activeTracks.map(track => state.get(track));
      if (activeEntries.length &&
          activeEntries.every(entry => entry.errorStreak > 0)) {
        allStaleSince ??= now();
        const fatalMs = staleFatalMs ??
          Math.max(45000, (session.refDuration || 0) * 12000);
        if (now() - allStaleSince >= fatalMs) {
          const fatal = new Error('Source playlists unreachable on every track; session revival required');
          fatal.fatalSession = true;
          throw fatal;
        }
      } else allStaleSince = null;
      const updateStartedAt = now();
      changed = await session.updateAll(entries);
      if (debugTiming) {
        const info = session.lastPublishInfo ?? {};
        debugLog.push({
          t: cycleStart, fetchMs: lastFetchMs,
          updateMs: now() - updateStartedAt, cycleMs: now() - cycleStart,
          changed: Boolean(changed), partial: Boolean(info.partial),
          heldCore: info.heldCore ?? 0, paced: Boolean(info.paced),
          candidateEnd: info.candidateEnd ?? null,
          publishedEnd: info.publishedEnd ?? null,
          copyDeadlineHolds: session.stats?.copyDeadlineHolds ?? null,
          copyFailures: session.stats?.copyFailures ?? null,
          laggingHolds: session.stats?.laggingHolds ?? null,
          maxPublishGapMs: session.stats?.maxPublishGapMs ?? null,
          heldOnly: lastFetchInfo?.heldOnly ?? null,
          fetched: lastFetchInfo?.fetched ?? null,
          ends: lastFetchInfo?.ends ?? null,
        });
        if (debugLog.length > 240) debugLog.splice(0, debugLog.length - 240);
        if (debugLog.length % 6 === 0) {
          Promise.resolve()
            .then(() => session.storage.publish(`${session.baseKey}/debug.json`,
              JSON.stringify({ at: now(), records: debugLog })))
            .catch(() => {});
        }
      }
      // staticSource is only known after the first updateAll parses
      // the ended playlists, so cache for reuse here, not at fetch.
      if (session.staticSource && entries.length === activeTracks.length) {
        staticEntries = entries;
        staticAt = now();
      }
      failures = 0;
      const info = session.lastPublishInfo;
      unchangedStreak = changed && info?.advanced && !info?.partial
        ? 0 : unchangedStreak + 1;
      partialStreak = info?.partial ? partialStreak + 1 : 0;
      prevInfo = info ?? null;
      onCycle({ changed, tracks: entries.map(([track]) => track) });
    } catch (error) {
      if (signal?.aborted) break;
      failures++;
      onError({ error, failures });
      // Same freeze, other door: every copy/R2 publish failing
      // throws each cycle, but the loop retried the identical dead
      // session forever (retention then deleted the frozen
      // window's segments, leaving 404s behind a 200 playlist).
      // Bounded consecutive failures end the session; the relay
      // revives it under backoff instead of freezing indefinitely.
      if (error.fatalSession || failures >= maxConsecutiveFailures) throw error;
    }
    const segmentMs = session.refDuration ? session.refDuration * 1000 : null;
    const info = session.lastPublishInfo;
    // A paced (smoothed) release is due at a known time: wake for
    // it instead of the boundary schedule, so the held segment
    // releases on time without hammering the source meanwhile.
    const period = periodMs ?? (info?.paced && info.releaseInMs
      ? Math.min(Math.max(info.releaseInMs, 100),
          segmentMs ?? info.releaseInMs)
      : nextPollDelayMs(
      { changed, segmentMs, unchangedStreak, partialStreak,
        advanced: info ? info.advanced : null,
        partial: Boolean(info?.partial), heldOnly }));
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
