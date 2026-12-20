import { setTimeout as delay } from 'node:timers/promises';

// One coordinated cycle for every rendition: all track playlists are
// fetched in parallel, then the session cuts them to a common aligned
// window and publishes them together. Independent per-track loops let
// audio and video windows drift a segment apart, which players render
// as desync. The caller owns the transport and lifetime.
export async function pollSession({ session, source, readPlaylist, signal, onError = () => {}, onCycle = () => {} }) {
  const master = await readPlaylist(source, signal);
  const tracks = session.discover(master, source);
  let waitMs = 1000;
  let failures = 0;
  while (!signal?.aborted) {
    try {
      const results = await Promise.allSettled(tracks.map(track => readPlaylist(track, signal)));
      if (signal?.aborted) break;
      const entries = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') entries.push([tracks[index], result.value]);
        else onError({ track: tracks[index], error: result.reason, failures: failures + 1 });
      });
      if (!entries.length) throw results[0].reason;
      const changed = await session.updateAll(entries);
      const target = Math.min(...[...session.tracks.values()]
        .map(track => track.publisher?.targetDuration || 1));
      waitMs = Math.max(250, target * 1000 * (changed ? 1 : 0.5));
      failures = 0;
      onCycle({ changed, tracks: entries.map(([track]) => track) });
    } catch (error) {
      if (signal?.aborted) break;
      failures++;
      waitMs = Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5));
      onError({ error, failures });
    }
    try { await delay(waitMs, undefined, { signal }); }
    catch (error) { if (!signal?.aborted) throw error; }
  }
  await session.collect();
}
