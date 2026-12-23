import { S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { R2Storage } from '../storage/r2.mjs';
import { PlaylistSession } from '../relay/session.mjs';
import { pollSession } from '../relay/poll.mjs';

async function readResponse(url, signal, headers, fetchImpl = fetch, timeoutMs = 15000) {
  const response = await fetchImpl(url, { headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Source returned HTTP ${response.status}`);
  return response;
}

async function readObject(url, signal, headers, fetchImpl) {
  const response = await readResponse(url, signal, headers, fetchImpl);
  const header = response.headers.get('content-length');
  const length = header === null ? NaN : Number(header);
  const contentType = response.headers.get('content-type')?.split(';')[0];
  // Always buffer (bounded): the storage layer inspects the media
  // itself (duplicate-audio fingerprint, real frame rate) before the
  // sole master is written, which a streamed body cannot do. Segment
  // sizes here are a few MB and copy concurrency is formula-bounded,
  // so peak memory stays a small fraction of the runner.
  if (Number.isSafeInteger(length) && length > 32 * 1024 * 1024) {
    throw new Error('Source object exceeds buffer limit');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Source has no body');
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 32 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('Source object exceeds buffer limit');
    }
    chunks.push(Buffer.from(value));
  }
  return { body: Buffer.concat(chunks), length: size, contentType };
}

export function createR2Session({ accountId, bucket, publicBase, capacity = null, renditions = null, audios = null, retentionSeconds, signal, client, headers, fetchImpl, usage, playlistStore = null, playlistBase = null, virtualLive = null, virtualStartMs = null, streamId = null }) {
  if (!accountId || !bucket || !publicBase) throw new Error('R2 account, bucket and public domain are required');
  // A window size is only checked when the caller chooses one. Left
  // null, the session follows the source: its own playlist length is
  // the window the origin publishes, so a 15-segment origin gets a
  // 15-segment window and an 8-segment origin still gets 8. A fixed 8
  // here cut every window to 8 regardless of the source (measured
  // 2026-12-23: a 15x4s source published as 8x4s, 60s of origin
  // window reduced to 32s).
  if (capacity !== null && capacity !== undefined &&
      (!Number.isSafeInteger(capacity) || capacity < 1)) throw new Error('Invalid segment count');
  const objectClient = client ?? new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
  });
  // Count every real R2 HTTP attempt, including SDK retries: a
  // deserialize-step middleware sits inside the retry loop, so it runs
  // once per attempt. Guarded so monitoring can never break storage.
  let countAttempts = true;
  try {
    if (usage?.enabled && objectClient.middlewareStack && !objectClient.__usageCounted) {
      objectClient.middlewareStack.add(next => async args => {
        try { usage.r2Attempt(Array.isArray(args.schema) ? args.schema[2] : 'Unknown', usage.currentR2Context?.() ?? usage.currentR2Kind?.() ?? null); } catch { /* ignore */ }
        return next(args);
      }, { step: 'deserialize', priority: 'low', name: 'usage-attempt-counter' });
      objectClient.__usageCounted = true;
      countAttempts = false;
    }
  } catch { countAttempts = true; }
  const storage = new R2Storage({ client: objectClient, bucket, publicBase, usage, countAttempts, playlistStore, playlistBase, streamId,
    readSource: async url => {
      try {
        const result = await readObject(url, signal, headers, fetchImpl);
        usage?.engineFetch('segment', result.length, streamId);
        return result;
      } catch (error) { usage?.engineError(streamId); throw error; }
    } });
  // Every session gets a unique random prefix, owned by this session
  // alone; that is what makes the whole-prefix sweep in close() safe:
  // it can never touch another channel's objects.
  const baseKey = `hls-test/${randomUUID()}`;
  const session = new PlaylistSession({ baseKey, capacity: capacity ?? undefined, renditions, audios, storage, retentionSeconds, virtualLive, virtualStartMs });
  let started = false;
  let closing = null;
  return {
    session,
    baseKey,
    playlistStore,
    masterUrl: storage.publicUrl(`${baseKey}/master.m3u8`),
    run(source, options = {}) {
      started = true;
      return pollSession({
        session, source, signal,
        // Playlists are tiny and on the publish critical path: 5s, not the
        // 15s a multi-megabyte segment gets. The poll loop additionally
        // stops waiting for a late track after 800ms and reuses its last
        // playlist, so one slow rendition cannot freeze the others or
        // add seconds to the publish lag.
        readPlaylist: async url => {
          try {
            const text = await (await readResponse(url, signal, headers, fetchImpl, 5000)).text();
            usage?.engineFetch('playlist', text.length, streamId);
            return text;
          } catch (error) { usage?.engineError(streamId); throw error; }
        },
        ...options,
      });
    },
    // Stop-time cleanup: delete everything under this session's prefix
    // (master, track playlists, initialization maps, segments still
    // inside their retention), then release the object client. Bounded
    // and idempotent via session.cleanup(); resolves with its result
    // ({ deleted, failed, timedOut }) and never throws. A runtime that
    // never ran published nothing, so it skips storage entirely. The
    // caller must stop polling and let run() settle first, so no
    // in-flight copy can land after the sweep.
    close(options = {}) {
      if (!closing) {
        closing = (async () => {
          try {
            if (!started && !session.master) {
              return { deleted: 0, failed: 0, timedOut: false, skipped: true };
            }
            return await session.cleanup({ sweep: true, ...options });
          } finally {
            if (!client) objectClient.destroy();
          }
        })();
      }
      return closing;
    },
  };
}
