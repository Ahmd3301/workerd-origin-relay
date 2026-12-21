const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Range, If-Range, Accept, X-Relay-Key",
  "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function hostList(value) {
  return new Set((value || "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean));
}

function allowedHttpsUrl(value, hosts) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return hosts.has(url.hostname.toLowerCase()) ? url : null;
  } catch {
    return null;
  }
}

function allowedOrigin(value, hosts) {
  const url = allowedHttpsUrl(value, hosts);
  if (!url || url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

function timingSafeEqual(expected, actual) {
  if (!expected || !actual || expected.length !== actual.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return difference === 0;
}

function copyHeaders(upstream) {
  const headers = new Headers(CORS_HEADERS);
  for (const name of [
    "accept-ranges",
    "content-length",
    "content-range",
    "content-type",
    "etag",
    "last-modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

async function fetchUpstream(target, request, origin, hosts) {
  const headers = new Headers({
    origin,
    referer: `${origin}/`,
    "user-agent": "Mozilla/5.0",
  });
  for (const name of ["range", "if-range", "accept"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  let current = target;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const upstream = await fetch(current, {
      method: request.method,
      headers,
      redirect: "manual",
    });
    const location = upstream.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(upstream.status) || !location) return upstream;

    const next = allowedHttpsUrl(new URL(location, current).href, hosts);
    if (!next || redirects === 5) return new Response(null, { status: 502 });
    current = next;
  }
  return new Response(null, { status: 502 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return new Response("ok", { headers: CORS_HEADERS });
    }
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
    if (url.pathname !== "/" || (request.method !== "GET" && request.method !== "HEAD")) {
      return new Response("not found", { status: 404, headers: CORS_HEADERS });
    }
    if (!timingSafeEqual(env.RELAY_KEY, request.headers.get("x-relay-key"))) {
      return new Response("forbidden", { status: 403, headers: CORS_HEADERS });
    }

    const upstreamHosts = hostList(env.ALLOWED_UPSTREAM_HOSTS);
    const originHosts = hostList(env.ALLOWED_ORIGIN_HOSTS);
    const target = allowedHttpsUrl(url.searchParams.get("u"), upstreamHosts);
    const origin = allowedOrigin(url.searchParams.get("o"), originHosts);
    if (!target || !origin) return new Response("invalid relay target", { status: 400, headers: CORS_HEADERS });

    try {
      const upstream = await fetchUpstream(target, request, origin, upstreamHosts);
      return new Response(request.method === "HEAD" ? null : upstream.body, {
        status: upstream.status,
        headers: copyHeaders(upstream),
      });
    } catch {
      return new Response("upstream request failed", { status: 502, headers: CORS_HEADERS });
    }
  },
};
