// Relay server for the GitHub Actions run path.
//
// One Node process serves both halves of the repository:
//   1. The existing origin-relay contract used by the Flash Bot
//      (GET /?u=<stream>&o=<origin> with x-relay-key), unchanged.
//   2. The HLS engine in src/, started on demand over the same
//      authenticated channel (POST /hls) and publishing to R2.
//
// The HLS engine is optional: without R2 settings the relay still
// starts and /hls answers 503, so the bot path never breaks.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createUsageFromEnv } from '../src/usage.mjs';
import { normalizeRenditions, normalizeAudios } from '../src/relay/session.mjs';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'Range, If-Range, Accept, X-Relay-Key, Content-Type',
  'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function hostList(value) {
  return new Set((value || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean));
}

// The relay is key-authenticated and only the bot calls it, so like the
// Vercel/Lambda relays it accepts any public HTTPS host: Ahmed can add a
// stream from a host nobody listed in advance. The old static allowlists
// (ALLOWED_UPSTREAM_HOSTS / ALLOWED_ORIGIN_HOSTS) rejected every new
// host with 400, which surfaced in the bot as "Probe failed: Source
// replied 400" even though the source itself answered 200. What stays
// blocked is anything non-public, so the relay cannot be aimed at the
// runner itself or a cloud metadata endpoint.
function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 0 || b === 168))
      || (a === 198 && (b === 18 || b === 19));
  }
  if (h.includes(':')) {
    return h === '::1' || h === '::'
      || /^fe[89ab]/.test(h) || /^f[cd]/.test(h)
      || /^::ffff:(127\.|10\.|192\.168\.|169\.254\.)/.test(h);
  }
  return false;
}

function allowedHttpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return isPrivateHost(url.hostname) ? null : url;
  } catch {
    return null;
  }
}

// Origin is optional: a stream added with Skip has none, and the relay
// must fetch it without an Origin header instead of rejecting it.
// Returns undefined for a malformed Origin, null for none, else the
// origin string.
function parseOrigin(value) {
  if (value === undefined || value === null || value === '') return null;
  const url = allowedHttpsUrl(value);
  if (!url || url.pathname !== '/' || url.search || url.hash) return undefined;
  return url.origin;
}

function keyMatches(expected, actual) {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Optional per-stream User-Agent / Referer from the bot. Reject anything
// that could smuggle extra headers.
function cleanStreamName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  return name || null;
}

function cleanHeaderValue(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

function upstreamHeaders({ origin, userAgent, referer, request }) {
  const headers = new Headers({ 'user-agent': userAgent || 'Mozilla/5.0' });
  if (origin) headers.set('origin', origin);
  const ref = referer || (origin ? `${origin}/` : null);
  if (ref) headers.set('referer', ref);
  if (request) {
    for (const name of ['range', 'if-range', 'accept']) {
      const value = request.headers[name];
      if (value) headers.set(name, value);
    }
  }
  return headers;
}

async function fetchUpstream(target, { method, headers, fetchImpl }) {
  let current = target;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const upstream = await fetchImpl(current, { method, headers, redirect: 'manual' });
    const location = upstream.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(upstream.status) || !location) return upstream;
    const next = allowedHttpsUrl(new URL(location, current).href);
    if (!next || redirects === 5) return new Response(null, { status: 502 });
    current = next;
  }
  return new Response(null, { status: 502 });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...CORS_HEADERS, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function sendText(res, status, text) {
  res.writeHead(status, { ...CORS_HEADERS, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Default HLS starter: the R2 session from src/runtime, fetching the
// source with the same Origin/Referer/User-Agent the relay would use,
// so Origin-protected playlists and segments work through the engine.
export async function startR2HlsSession({ id = null, source, origin, userAgent, referer, capacity, renditions = null, audios = null, virtualLive = null, virtualStartMs = null, usage, playlistStore = null, playlistBase = null, env = process.env }) {
  const { createR2Session } = await import('../src/runtime/r2-session.mjs');
  const controller = new AbortController();
  const runtime = createR2Session({
    accountId: env.R2_ACCOUNT_ID,
    bucket: env.R2_BUCKET,
    publicBase: env.R2_PUBLIC_BASE,
    capacity,
    renditions,
    audios,
    virtualLive,
    virtualStartMs,
    signal: controller.signal,
    headers: upstreamHeaders({ origin, userAgent, referer }),
    usage,
    playlistStore,
    playlistBase,
    streamId: id,
  });
  const done = runtime.run(source, {
    onError({ failures }) { console.error('HLS track update failed; attempt', failures); },
  }).catch((error) => {
    if (!controller.signal.aborted) console.error('HLS session failed:', error.message);
    throw error;
  });
  // The session runs for the life of the relay; avoid an unhandled
  // rejection taking the relay down with it.
  done.catch(() => {});
  // Stopping is abort, wait for the poll loop to fully exit (so no
  // in-flight segment copy can land afterwards), then delete the
  // session's whole R2 prefix and release the client. Retention
  // deletes alone left the master, playlists and unexpired segments
  // behind forever. Bounded by the cleanup deadline and idempotent;
  // a session that ends on its own (fatal error) cleans up the same
  // way instead of orphaning its prefix until someone deletes it.
  let stopping = null;
  // A session that ends on its own because the SOURCE failed must not
  // delete what it already published: the signed upstream URL expires
  // (measured 2026-12-26: the origin answered 403 "invalid or expired"
  // and the player site was unreachable), the poll loop treats it as
  // fatal after ~45s, and sweeping the prefix turned a source outage
  // into a black screen for every viewer. Keep the last published
  // window on disk; the bot's next session publishes over it, and
  // retention collects the rest. A normal stop still sweeps.
  function stop({ sourceFailure = false } = {}) {
    if (!stopping) {
      stopping = (async () => {
        controller.abort();
        await done.catch(() => {});
        const result = await runtime.close(sourceFailure ? { sweep: false } : {});
        if (playlistStore && runtime.baseKey) {
          for (const key of [...playlistStore.keys()]) {
            if (key.startsWith(runtime.baseKey + '/')) playlistStore.delete(key);
          }
        }
        if (result.failed || result.timedOut) {
          console.error('HLS R2 cleanup incomplete:', JSON.stringify(result));
        }
        return result;
      })();
    }
    return stopping;
  }
  done.then(() => { if (!controller.signal.aborted) void stop(); },
    () => { void stop({ sourceFailure: true }); });
  return {
    masterUrl: runtime.masterUrl,
    get ready() { return runtime.session.masterPublished; },
    done,
    stop,
  };
}

export function createRelayServer({
  relayKey,
  upstreamHosts,
  originHosts,
  hlsConfigured = false,
  maxHlsSessions = 6,
  hlsStopTimeoutMs = 10000,
  startHls = startR2HlsSession,
  fetchImpl = fetch,
  usage = createUsageFromEnv(),
  playlistStore = new Map(),
  now = () => Date.now(),
} = {}) {
  // Legacy allowlist settings are accepted for compatibility but no
  // longer restrict targets (see isPrivateHost above).
  void upstreamHosts; void originHosts;
  const hlsSessions = new Map(); // id -> { source, session, state, error }
  // Dead-source backoff per channel: a session that errors (expired
  // signed URL, source 403) must not restart on every bot ensure
  // (~45s) forever, hanging in the list and hammering the source.
  // Cooldown doubles per consecutive failure, 180s -> 300s cap; a
  // changed source/window (new sessionKey) or a DELETE clears it, so
  // Ahmed fixing the link retries immediately.
  const hlsFailures = new Map(); // id -> { count, retryAtMs, sessionKey }
  function noteHlsFailure(id, sessionKey, ranMs) {
    const prev = hlsFailures.get(id);
    const count = ranMs > 300000 || !prev || prev.sessionKey !== sessionKey
      ? 1 : prev.count + 1;
    // A session that ran healthily for minutes then died (Bb freeze)
    // revives after 30s, not 180s; repeated quick deaths double
    // 30/60/120/240 to the 300s cap, so a dead source is never
    // hammered and desired-state review (20s) only restarts when
    // retryAt passes.
    const delayMs = ranMs > 300000 ? 30000
      : Math.min(300000, 90000 * 2 ** count);
    hlsFailures.set(id, { count, sessionKey, retryAtMs: now() + delayMs });
  }

  async function handleRelay(req, res, url) {
    const streamId = /^[A-Za-z0-9_-]{1,64}$/.test(url.searchParams.get('sid') || '')
      ? url.searchParams.get('sid') : null;
    usage.relayRequest(streamId);
    const target = allowedHttpsUrl(url.searchParams.get('u'));
    const origin = parseOrigin(url.searchParams.get('o'));
    if (!target || origin === undefined) return sendText(res, 400, 'invalid relay target');
    const headers = upstreamHeaders({
      origin,
      userAgent: cleanHeaderValue(url.searchParams.get('ua')),
      referer: cleanHeaderValue(url.searchParams.get('rf')),
      request: req,
    });
    try {
      const upstream = await fetchUpstream(target, { method: req.method, headers, fetchImpl });
      const out = { ...CORS_HEADERS };
      for (const name of ['accept-ranges', 'content-length', 'content-range', 'content-type', 'etag', 'last-modified']) {
        const value = upstream.headers.get(name);
        if (value) out[name] = value;
      }
      if (upstream.status >= 400) usage.relayError(streamId);
      res.writeHead(upstream.status, out);
      if (req.method === 'HEAD' || !upstream.body) return res.end();
      for await (const chunk of upstream.body) { usage.relayBytes(chunk.length, streamId); res.write(chunk); }
      res.end();
    } catch {
      usage.relayError(streamId);
      if (!res.headersSent) sendText(res, 502, 'upstream request failed');
      else res.end();
    }
  }

  function hlsStatus(entry) {
    return entry.state === 'starting' && entry.session.ready ? 'ready' : entry.state;
  }

  // Await a session's stop (poll exit + R2 prefix cleanup) without
  // letting a stuck session hang the request or shutdown: after
  // hlsStopTimeoutMs the stop continues in the background and the
  // caller proceeds. Returns true when the stop settled in time.
  async function stopEntry(entry) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => entry.session.stop()).then(() => true, () => true),
        new Promise(resolve => {
          timer = setTimeout(() => resolve(false), hlsStopTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  function hlsView(id, entry) {
    return {
      id,
      ...(entry.name ? { name: entry.name } : {}),
      status: hlsStatus(entry),
      startedAt: entry.startedAtMs ? new Date(entry.startedAtMs).toISOString() : null,
      uptimeSec: entry.startedAtMs
        ? Math.max(0, Math.round((now() - entry.startedAtMs) / 1000)) : null,
      masterUrl: entry.session.masterUrl,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.state === 'error' && hlsFailures.get(id)?.retryAtMs > now()
        ? { retryInSec: Math.ceil((hlsFailures.get(id).retryAtMs - now()) / 1000) } : {}),
    };
  }

  async function startOrKeepHls(body) {
    if (!hlsConfigured) return { status: 503, body: { error: 'hls_not_configured' } };
    const id = body.id === undefined ? 'default' : body.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return { status: 400, body: { error: 'invalid_hls_id' } };
    }
    const target = allowedHttpsUrl(body.u);
    const origin = parseOrigin(body.o);
    if (!target || origin === undefined) return { status: 400, body: { error: 'invalid_hls_target' } };
    const capacity = body.capacity === undefined ? undefined : Number(body.capacity);
    if (capacity !== undefined && (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 60)) {
      return { status: 400, body: { error: 'invalid_capacity' } };
    }
    // The bot sends the renditions Ahmed kept, by the source's own
    // RESOLUTION and BANDWIDTH. The field is absent when everything is
    // selected, so that request stays byte-identical to before.
    // normalizeRenditions returns null for "everything", undefined for
    // a list the engine cannot read (empty, oversized, malformed).
    const renditions = normalizeRenditions(body.renditions);
    if (renditions === undefined) {
      return { status: 400, body: { error: 'invalid_renditions' } };
    }
    // Same contract for audio: the probe's LANGUAGE and NAME, absent
    // when every track is kept.
    const audios = normalizeAudios(body.audios);
    if (audios === undefined) {
      return { status: 400, body: { error: 'invalid_audios' } };
    }
    // Virtual live (VOD-as-live): the bot sends Ahmed's window choice
    // as capacity, his virtual-live choice, and the vliveStart epoch
    // so position survives a relay restart. Absent virtualLive means
    // an older caller; the engine still loops a long ended source.
    const virtualLive = body.virtualLive === undefined ? null
      : body.virtualLive === true;
    const virtualStartMs = Number.isFinite(Number(body.vliveStart)) &&
      Number(body.vliveStart) > 0 ? Number(body.vliveStart) : null;
    const name = cleanStreamName(body.name);
    const existing = hlsSessions.get(id);
    // Same source but a changed window/virtual-live choice is a new
    // session: Ahmed editing the window in the bot must take effect
    // on the next ensure cycle, not be ignored forever.
    const sessionKey = JSON.stringify([target.href, capacity ?? null,
      virtualLive, virtualStartMs,
      renditions ? renditions.map(r => `${r.res}@${r.bw}`).sort().join('|') : null,
      audios ? audios.map(a => `${a.uri || a.lang + '|' + a.name}`).sort().join(',') : null]);
    if (existing && existing.sessionKey === sessionKey && existing.state !== 'error') {
      if (name) existing.name = name;
      usage.streamSeen(id, { name: existing.name, state: hlsStatus(existing) });
      return { status: 200, body: hlsView(id, existing) };
    }
    if (existing && existing.sessionKey === sessionKey && existing.state === 'error') {
      const failure = hlsFailures.get(id);
      if (failure && failure.sessionKey === sessionKey && now() < failure.retryAtMs) {
        if (name) existing.name = name;
        return { status: 200, body: hlsView(id, existing) };
      }
    }
    if (!existing && hlsSessions.size >= maxHlsSessions) {
      return { status: 429, body: { error: 'hls_session_limit', limit: maxHlsSessions } };
    }
    if (existing) {
      hlsSessions.delete(id);
      if (existing.sessionKey !== sessionKey) hlsFailures.delete(id);
      // Wait (bounded) for the old session's R2 cleanup before the
      // replacement starts, so a replaced channel leaves nothing
      // behind and the two sessions never overlap.
      await stopEntry(existing);
    }
    // The tunnel is control-only (bot commands). Master, track
    // playlists and segments are published to R2 behind the CDN
    // domain, so any playlistBase a caller sends is ignored and
    // playlists are never served from relay memory to viewers.
    const playlistBase = null;
    const startedAtMs = now();
    usage.streamStart(id, { name, state: 'starting', force: true });
    try {
      const session = await startHls({
        id,
        name,
        source: target.href,
        origin,
        userAgent: cleanHeaderValue(body.ua),
        referer: cleanHeaderValue(body.rf),
        capacity,
        renditions,
        audios,
        virtualLive,
        virtualStartMs,
        usage,
        playlistStore: null,
        playlistBase,
      });
      const entry = { source: target.href, sessionKey, session, state: 'starting', error: null, name, startedAtMs };
      hlsSessions.set(id, entry);
      session.done.then(
        () => {
          if (hlsSessions.get(id) === entry && entry.state === 'starting') {
            entry.state = 'stopped';
            hlsFailures.delete(id);
            usage.streamStop(id, 'stopped');
          }
        },
        (error) => {
          if (hlsSessions.get(id) === entry) {
            entry.state = 'error';
            entry.error = error.message;
            noteHlsFailure(id, sessionKey, now() - startedAtMs);
            usage.streamStop(id, 'error');
          }
        },
      );
      return { status: 202, body: hlsView(id, entry) };
    } catch (error) {
      // Keep the failure as an error entry so the backoff above can
      // hold off blind restarts and DELETE can clear it like any
      // other session, instead of vanishing and retrying every ensure.
      noteHlsFailure(id, sessionKey, 0);
      hlsSessions.set(id, {
        source: target.href, sessionKey, state: 'error', error: error.message,
        name, startedAtMs,
        session: { masterUrl: null, ready: false, done: Promise.resolve(), stop() {} },
      });
      usage.streamStop(id, 'error');
      return { status: 502, body: { error: 'hls_start_failed', detail: error.message } };
    }
  }

  async function handleHlsStart(req, res) {
    let body;
    try { body = await readJsonBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }); }
    const out = await startOrKeepHls(body);
    return sendJson(res, out.status, out.body);
  }

  async function stopHlsById(id) {
    const entry = hlsSessions.get(id);
    hlsSessions.delete(id);
    const settled = entry ? await stopEntry(entry) : true;
    hlsFailures.delete(id);
    usage.streamRemove(id);
    return settled;
  }

  // Desired-state reconcile driven by the engine itself: the bot is
  // the source of truth for which channels should run; this process
  // starts missing/changed sessions and stops orphans (R2 cleanup via
  // the same stop path as DELETE). No Cloudflare cron or DO involved.
  async function reconcileDesired(desired) {
    if (!Array.isArray(desired)) throw new Error('desired state is not a list');
    const wanted = new Set(desired.map((x) => String(x?.id || '')).filter(Boolean));
    const stopped = [];
    for (const id of [...hlsSessions.keys()]) {
      if (!wanted.has(id)) { await stopHlsById(id); stopped.push(id); }
    }
    const results = [];
    for (const item of desired) results.push(await startOrKeepHls(item));
    return { stopped, results };
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/health' && req.method === 'GET') return sendText(res, 200, 'ok');
      if (req.method === 'OPTIONS') { res.writeHead(204, CORS_HEADERS); return res.end(); }
      const authed = keyMatches(relayKey, req.headers['x-relay-key']);
      if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!authed) return sendText(res, 403, 'forbidden');
        return await handleRelay(req, res, url);
      }
      if (url.pathname === '/usage' && req.method === 'GET') {
        if (!authed) return sendJson(res, 403, { error: 'forbidden' });
        if (!usage.enabled) return sendJson(res, 503, { error: 'usage_disabled' });
        for (const [sid, entry] of hlsSessions) {
          usage.streamSeen(sid, { name: entry.name, state: hlsStatus(entry) });
        }
        return sendJson(res, 200, usage.snapshot({ history: url.searchParams.get('history') === '1' }));
      }
      if (url.pathname === '/hls') {
        if (!authed) return sendJson(res, 403, { error: 'forbidden' });
        if (req.method === 'POST') return await handleHlsStart(req, res);
        if (req.method === 'GET') {
          const id = url.searchParams.get('id');
          if (id) {
            const entry = hlsSessions.get(id);
            if (!entry) return sendJson(res, 200, { id, status: hlsConfigured ? 'idle' : 'not_configured' });
            return sendJson(res, 200, hlsView(id, entry));
          }
          const sessions = [...hlsSessions.entries()].map(([sid, entry]) => hlsView(sid, entry));
          return sendJson(res, 200, {
            status: hlsConfigured ? (sessions.length ? 'ready' : 'idle') : 'not_configured',
            sessions,
            limit: maxHlsSessions,
          });
        }
        if (req.method === 'DELETE') {
          const id = url.searchParams.get('id');
          if (id) {
            const entry = hlsSessions.get(id);
            hlsSessions.delete(id);
            // The channel is stopped either way; cleanup:'pending'
            // only reports that R2 deletion outlived the stop bound
            // and is finishing in the background.
            const settled = entry ? await stopEntry(entry) : true;
            hlsFailures.delete(id);
            usage.streamRemove(id);
            return sendJson(res, 200, { id, status: 'stopped',
              ...(settled ? {} : { cleanup: 'pending' }) });
          }
          const entries = [...hlsSessions.entries()];
          hlsSessions.clear();
          const settled = await Promise.all(entries.map(([, entry]) => stopEntry(entry)));
          for (const [sid] of entries) { hlsFailures.delete(sid); usage.streamRemove(sid); }
          return sendJson(res, 200, { status: 'stopped',
            ...(settled.every(Boolean) ? {} : { cleanup: 'pending' }) });
        }
      }
      return sendText(res, 404, 'not found');
    } catch {
      if (!res.headersSent) sendText(res, 500, 'relay error');
      else res.end();
    }
  });

  // Stop every HLS session and await their R2 cleanup (each bounded by
  // hlsStopTimeoutMs, in parallel). Used by process shutdown; the
  // server 'close' event is the fallback for any other close path.
  server.stopHlsSessions = async () => {
    const entries = [...hlsSessions.entries()];
    hlsSessions.clear();
    await Promise.all(entries.map(([, entry]) => stopEntry(entry)));
    for (const [sid] of entries) usage.streamStop(sid, 'stopped');
  };
  server.reconcileDesired = reconcileDesired;
  server.hlsSessionViews = () => [...hlsSessions.entries()].map(([sid, entry]) => hlsView(sid, entry));
  usage.start();
  server.on('close', () => { usage.stop(); void server.stopHlsSessions(); });
  return server;
}

// Periodic desired-state review from inside the GitHub Action. The
// bot owns the channel list; the engine asks for it, reports its
// sessions, and reconciles. Any failure (network, stale run before
// the ready callback lands, bot storage hiccup) keeps every session
// running and retries with backoff -- a failed review must never
// stop a live channel.
export function createDesiredStatePoller({
  callbackUrl, callbackSecret, runId, reconcile, sessionViews,
  fetchImpl = fetch, intervalMs = 20000, maxBackoffMs = 60000,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  if (!callbackUrl || !callbackSecret || !reconcile) return null;
  let desiredUrl;
  try {
    const u = new URL(callbackUrl);
    u.pathname = '/internal/github-desired';
    u.search = '';
    desiredUrl = u.href;
  } catch { return null; }
  let timer = null;
  let stopped = false;
  let failures = 0;
  async function pollOnce() {
    const res = await fetchImpl(desiredUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-relay-secret': callbackSecret },
      body: JSON.stringify({ run_id: String(runId || ''), sessions: sessionViews ? sessionViews() : [] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`desired-state review failed: HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data?.sessions)) throw new Error('desired-state review: no session list');
    return reconcile(data.sessions);
  }
  function schedule(delay) {
    if (stopped) return;
    timer = setTimeoutImpl(async () => {
      try { await pollOnce(); failures = 0; schedule(intervalMs); }
      catch (error) {
        failures += 1;
        console.error('Desired-state review failed; sessions kept:', error.message);
        schedule(Math.min(maxBackoffMs, intervalMs * 2 ** Math.min(failures, 3)));
      }
    }, delay);
    timer?.unref?.();
  }
  return {
    pollOnce,
    start() { schedule(0); },
    stop() { stopped = true; if (timer) clearTimeoutImpl(timer); },
  };
}

export function hlsConfiguredFromEnv(env = process.env) {
  return Boolean(env.R2_ACCOUNT_ID && env.R2_BUCKET && env.R2_PUBLIC_BASE
    && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY);
}

async function main() {
  const relayKey = process.env.RELAY_SHARED_KEY;
  if (!relayKey || relayKey.length < 32) throw new Error('RELAY_SHARED_KEY must be at least 32 characters');
  const hlsConfigured = hlsConfiguredFromEnv();
  const maxHlsSessions = Math.min(16, Math.max(1, Number(process.env.HLS_MAX_SESSIONS || 6) || 6));
  const server = createRelayServer({ relayKey, hlsConfigured, maxHlsSessions });
  const port = Number(process.env.PORT || 8080);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(`Relay listening on 127.0.0.1:${port}; HLS engine ${hlsConfigured ? 'enabled (POST /hls)' : 'disabled (R2 settings missing)'}`);
  const desiredPoller = hlsConfigured ? createDesiredStatePoller({
    callbackUrl: process.env.BOT_CALLBACK_URL,
    callbackSecret: process.env.BOT_CALLBACK_SECRET,
    runId: process.env.GITHUB_RUN_ID,
    reconcile: server.reconcileDesired,
    sessionViews: server.hlsSessionViews,
  }) : null;
  desiredPoller?.start();
  if (desiredPoller) console.log('Desired-state review: engine polls the bot every 20s (no cron, no DO)');
  // Best-effort R2 cleanup on shutdown: stop every HLS session and
  // await its prefix deletion (bounded per session, in parallel, so
  // about hlsStopTimeoutMs worst case) before exiting. If the platform
  // hard-kills the process (SIGKILL, runner teardown without SIGTERM)
  // no code can run and the prefixes remain; a bucket lifecycle rule
  // expiring hls-test/ is the backstop for that case.
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const hardExit = setTimeout(() => process.exit(0), 15000);
    desiredPoller?.stop();
    await server.stopHlsSessions().catch(() => {});
    server.close(() => { clearTimeout(hardExit); process.exit(0); });
    server.closeAllConnections?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
