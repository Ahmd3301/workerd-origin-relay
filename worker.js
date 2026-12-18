const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Range, If-Range, Accept",
  "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function allowedHosts(env) {
  return new Set(
    (env.ALLOWED_UPSTREAM_HOSTS || "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

function validTarget(value, hosts) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && hosts.has(url.hostname.toLowerCase())
      ? url
      : null;
  } catch {
    return null;
  }
}

function sameToken(expected, actual) {
  if (!expected || !actual || expected.length !== actual.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return difference === 0;
}

function relayUrl(requestUrl, target, token) {
  const url = new URL("/fetch", requestUrl);
  url.searchParams.set("key", token);
  url.searchParams.set("url", target.href);
  return url.href;
}

function rewritePlaylist(body, requestUrl, env, hosts, baseUrl) {
  const rewrite = (value) => {
    const target = validTarget(new URL(value, baseUrl).href, hosts);
    if (!target) throw new Error("playlist_target_not_allowed");
    return relayUrl(requestUrl, target, env.ACCESS_TOKEN);
  };

  return body.split(/\r?\n/).map((line) => {
    if (!line) return line;
    if (line.startsWith("#")) {
      return line.replace(/URI=(['"])(.*?)\1/g, (_match, quote, value) => `URI=${quote}${rewrite(value)}${quote}`);
    }
    return rewrite(line.trim());
  }).join("\n");
}

async function fetchUpstream(target, request, origin, hosts) {
  let current = target;
  const headers = new Headers();
  for (const name of ["range", "if-range", "accept", "user-agent"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("origin", origin);

  for (let redirect = 0; redirect <= 5; redirect++) {
    const response = await fetch(current, {
      method: request.method,
      headers,
      redirect: "manual",
    });
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      return { response, finalUrl: current };
    }

    const next = validTarget(new URL(location, current).href, hosts);
    if (!next || redirect === 5) {
      return { response: new Response(null, { status: 502 }), finalUrl: current };
    }
    current = next;
  }
  return new Response(null, { status: 502 });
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

export default {
  async fetch(request, env) {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname === "/health" && request.method === "GET") {
      return new Response("ok", { headers: CORS_HEADERS });
    }
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", { status: 405, headers: CORS_HEADERS });
    }
    if (requestUrl.pathname !== "/stream" && requestUrl.pathname !== "/fetch") {
      return new Response("not found", { status: 404, headers: CORS_HEADERS });
    }
    if (!sameToken(env.ACCESS_TOKEN, requestUrl.searchParams.get("key"))) {
      return new Response("unauthorized", { status: 401, headers: CORS_HEADERS });
    }

    const hosts = allowedHosts(env);
    const target = requestUrl.pathname === "/stream"
      ? validTarget(env.UPSTREAM_URL, hosts)
      : validTarget(requestUrl.searchParams.get("url"), hosts);
    if (!target) return new Response("upstream not allowed", { status: 403, headers: CORS_HEADERS });

    try {
      const { response: upstream, finalUrl } = await fetchUpstream(target, request, env.ORIGIN, hosts);
      const headers = copyHeaders(upstream);
      const type = upstream.headers.get("content-type") || "";
      const isPlaylist = request.method === "GET"
        && /mpegurl|text\/(plain|css)/i.test(type)
        && upstream.status >= 200 && upstream.status < 300;

      if (isPlaylist) {
        const body = await upstream.text();
        if (body.trimStart().startsWith("#EXTM3U")) {
          try {
            headers.delete("content-length");
            return new Response(rewritePlaylist(body, requestUrl, env, hosts, finalUrl), {
              status: upstream.status,
              headers,
            });
          } catch {
            return new Response("playlist target not allowed", { status: 502, headers: CORS_HEADERS });
          }
        }
        return new Response(body, { status: upstream.status, headers });
      }

      return new Response(request.method === "HEAD" ? null : upstream.body, {
        status: upstream.status,
        headers,
      });
    } catch {
      return new Response("upstream request failed", { status: 502, headers: CORS_HEADERS });
    }
  },
};
