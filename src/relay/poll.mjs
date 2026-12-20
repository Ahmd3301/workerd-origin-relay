import { setTimeout as delay } from 'node:timers/promises';

// The reader returns playlist text. The caller owns the transport and lifetime.
export async function pollSession({ session, source, readPlaylist, signal, onError = () => {}, onCycle = () => {} }) {
  const master = await readPlaylist(source, signal);
  const tracks = session.discover(master, source);
  await Promise.all(tracks.map(async track => {
    let waitMs = 1000;
    let failures = 0;
    while (!signal?.aborted) {
      try {
        const text = await readPlaylist(track, signal);
        const changed = await session.updateTrack(track, text);
        const target = session.tracks.get(track).publisher?.targetDuration || 1;
        waitMs = Math.max(250, target * 1000 * (changed ? 1 : 0.5));
        failures = 0;
        onCycle({ track, changed });
      } catch (error) {
        if (signal?.aborted) break;
        failures++;
        waitMs = Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5));
        onError({ track, error, failures });
      }
      try { await delay(waitMs, undefined, { signal }); }
      catch (error) { if (!signal?.aborted) throw error; }
    }
  }));
  await session.collect();
}
