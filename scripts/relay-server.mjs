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

function allowedHttpsUrl(value, hosts) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return hosts.has(url.hostname.toLowerCase()) ? url : null;
  } catch {
    return null;
  }
}

function allowedOrigin(value, hosts) {
  const url = allowedHttpsUrl(value, hosts);
  if (!url || url.pathname !== '/' || url.search || url.hash) return null;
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
function cleanHeaderValue(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

function upstreamHeaders({ origin, userAgent, referer, request }) {
  const headers = new Headers({
    origin,
    referer: referer || `${origin}/`,
    'user-agent': userAgent || 'Mozilla/5.0',
  });
  if (request) {
    for (const name of ['range', 'if-range', 'accept']) {
      const value = request.headers[name];
      if (value) headers.set(name, value);
    }
  }
  return headers;
}

async function fetchUpstream(target, { method, headers, hosts, fetchImpl }) {
  let current = target;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const upstream = await fetchImpl(current, { method, headers, redirect: 'manual' });
    const location = upstream.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(upstream.status) || !location) return upstream;
    const next = allowedHttpsUrl(new URL(location, current).href, hosts);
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
export async function startR2HlsSession({ source, origin, userAgent, referer, capacity, env = process.env }) {
  const { createR2Session } = await import('../src/runtime/r2-session.mjs');
  const controller = new AbortController();
  const runtime = createR2Session({
    accountId: env.R2_ACCOUNT_ID,
    bucket: env.R2_BUCKET,
    publicBase: env.R2_PUBLIC_BASE,
    capacity,
    signal: controller.signal,
    headers: upstreamHeaders({ origin, userAgent, referer }),
  });
  const done = runtime.run(source, {
    onError({ failures }) { console.error('HLS track update failed; attempt', failures); },
  }).catch((error) => {
    if (!controller.signal.aborted) console.error('HLS session failed:', error.message);
    throw error;
  }).finally(() => runtime.close());
  // The session runs for the life of the relay; avoid an unhandled
  // rejection taking the relay down with it.
  done.catch(() => {});
  return {
    masterUrl: runtime.masterUrl,
    get ready() { return runtime.session.masterPublished; },
    done,
    stop() { controller.abort(); },
  };
}

export function createRelayServer({
  relayKey,
  upstreamHosts,
  originHosts,
  hlsConfigured = false,
  maxHlsSessions = 6,
  startHls = startR2HlsSession,
  fetchImpl = fetch,
} = {}) {
  const upHosts = upstreamHosts instanceof Set ? upstreamHosts : hostList(upstreamHosts);
  const orgHosts = originHosts instanceof Set ? originHosts : hostList(originHosts);
  const hlsSessions = new Map(); // id -> { source, session, state, error }

  async function handleRelay(req, res, url) {
    const target = allowedHttpsUrl(url.searchParams.get('u'), upHosts);
    const origin = allowedOrigin(url.searchParams.get('o'), orgHosts);
    if (!target || !origin) return sendText(res, 400, 'invalid relay target');
    const headers = upstreamHeaders({
      origin,
      userAgent: cleanHeaderValue(url.searchParams.get('ua')),
      referer: cleanHeaderValue(url.searchParams.get('rf')),
      request: req,
    });
    try {
      const upstream = await fetchUpstream(target, { method: req.method, headers, hosts: upHosts, fetchImpl });
      const out = { ...CORS_HEADERS };
      for (const name of ['accept-ranges', 'content-length', 'content-range', 'content-type', 'etag', 'last-modified']) {
        const value = upstream.headers.get(name);
        if (value) out[name] = value;
      }
      res.writeHead(upstream.status, out);
      if (req.method === 'HEAD' || !upstream.body) return res.end();
      for await (const chunk of upstream.body) res.write(chunk);
      res.end();
    } catch {
      if (!res.headersSent) sendText(res, 502, 'upstream request failed');
      else res.end();
    }
  }

  function hlsStatus(entry) {
    return entry.state === 'starting' && entry.session.ready ? 'ready' : entry.state;
  }

  function hlsView(id, entry) {
    return { id, status: hlsStatus(entry), masterUrl: entry.session.masterUrl, ...(entry.error ? { error: entry.error } : {}) };
  }

  async function handleHlsStart(req, res) {
    if (!hlsConfigured) return sendJson(res, 503, { error: 'hls_not_configured' });
    let body;
    try { body = await readJsonBody(req); } catch { return sendJson(res, 400, { error: 'invalid_json' }); }
    const id = body.id === undefined ? 'default' : body.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return sendJson(res, 400, { error: 'invalid_hls_id' });
    }
    const target = allowedHttpsUrl(body.u, upHosts);
    const origin = allowedOrigin(body.o, orgHosts);
    if (!target || !origin) return sendJson(res, 400, { error: 'invalid_hls_target' });
    const capacity = body.capacity === undefined ? undefined : Number(body.capacity);
    if (capacity !== undefined && (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 60)) {
      return sendJson(res, 400, { error: 'invalid_capacity' });
    }
    const existing = hlsSessions.get(id);
    if (existing && existing.source === target.href && existing.state !== 'error') {
      return sendJson(res, 200, hlsView(id, existing));
    }
    if (!existing && hlsSessions.size >= maxHlsSessions) {
      return sendJson(res, 429, { error: 'hls_session_limit', limit: maxHlsSessions });
    }
    existing?.session.stop();
    hlsSessions.delete(id);
    try {
      const session = await startHls({
        id,
        source: target.href,
        origin,
        userAgent: cleanHeaderValue(body.ua),
        referer: cleanHeaderValue(body.rf),
        capacity,
      });
      const entry = { source: target.href, session, state: 'starting', error: null };
      hlsSessions.set(id, entry);
      session.done.then(
        () => { if (hlsSessions.get(id) === entry && entry.state === 'starting') entry.state = 'stopped'; },
        (error) => { if (hlsSessions.get(id) === entry) { entry.state = 'error'; entry.error = error.message; } },
      );
      return sendJson(res, 202, hlsView(id, entry));
    } catch (error) {
      return sendJson(res, 502, { error: 'hls_start_failed', detail: error.message });
    }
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
            hlsSessions.get(id)?.session.stop();
            hlsSessions.delete(id);
            return sendJson(res, 200, { id, status: 'stopped' });
          }
          for (const entry of hlsSessions.values()) entry.session.stop();
          hlsSessions.clear();
          return sendJson(res, 200, { status: 'stopped' });
        }
      }
      return sendText(res, 404, 'not found');
    } catch {
      if (!res.headersSent) sendText(res, 500, 'relay error');
      else res.end();
    }
  });

  server.on('close', () => { for (const entry of hlsSessions.values()) entry.session.stop(); });
  return server;
}

export function hlsConfiguredFromEnv(env = process.env) {
  return Boolean(env.R2_ACCOUNT_ID && env.R2_BUCKET && env.R2_PUBLIC_BASE
    && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY);
}

async function main() {
  const relayKey = process.env.RELAY_SHARED_KEY;
  if (!relayKey || relayKey.length < 32) throw new Error('RELAY_SHARED_KEY must be at least 32 characters');
  const upstreamHosts = hostList(process.env.ALLOWED_UPSTREAM_HOSTS);
  const originHosts = hostList(process.env.ALLOWED_ORIGIN_HOSTS);
  if (!upstreamHosts.size || !originHosts.size) throw new Error('ALLOWED_UPSTREAM_HOSTS and ALLOWED_ORIGIN_HOSTS are required');
  const hlsConfigured = hlsConfiguredFromEnv();
  const maxHlsSessions = Math.min(16, Math.max(1, Number(process.env.HLS_MAX_SESSIONS || 6) || 6));
  const server = createRelayServer({ relayKey, upstreamHosts, originHosts, hlsConfigured, maxHlsSessions });
  const port = Number(process.env.PORT || 8080);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(`Relay listening on 127.0.0.1:${port}; HLS engine ${hlsConfigured ? 'enabled (POST /hls)' : 'disabled (R2 settings missing)'}`);
  const shutdown = () => server.close(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}
