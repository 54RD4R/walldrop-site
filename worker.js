// Cloudflare Worker entrypoint for WallDrop4K:
// - Serves the Eleventy static site via env.ASSETS
// - Proxies /api/*, /download/*, and /vendor/ort/* same-origin to env.BACKEND_ORIGIN (Railway)

const PROXY_PREFIXES = ["/api", "/download", "/vendor/ort"];

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

function shouldProxy(pathname) {
  return PROXY_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + "/")
  );
}

function resolveBackendOrigin(env) {
  const raw = String(env && env.BACKEND_ORIGIN ? env.BACKEND_ORIGIN : "")
    .trim()
    .replace(/\/+$/, "");
  if (!raw) return null;

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function jsonError(status, message) {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function buildUpstreamHeaders(incomingHeaders, incomingUrl, cfConnectingIp) {
  const headers = new Headers(incomingHeaders);

  // Strip Host and hop-by-hop headers so fetch() sets the Railway Host cleanly.
  headers.delete("host");
  for (const name of HOP_BY_HOP_HEADERS) {
    headers.delete(name);
  }

  headers.set("X-Forwarded-Host", incomingUrl.host);
  headers.set("X-Forwarded-Proto", incomingUrl.protocol.replace(":", ""));

  if (cfConnectingIp) {
    const existingXff = headers.get("X-Forwarded-For");
    headers.set(
      "X-Forwarded-For",
      existingXff ? `${existingXff}, ${cfConnectingIp}` : cfConnectingIp
    );
  }

  return headers;
}

function buildClientHeaders(upstreamHeaders, backendOrigin, publicOrigin) {
  const headers = new Headers(upstreamHeaders);

  for (const name of HOP_BY_HOP_HEADERS) {
    headers.delete(name);
  }

  // Preserve multiple Set-Cookie headers independently (critical for OAuth cookies).
  if (typeof upstreamHeaders.getSetCookie === "function") {
    const setCookies = upstreamHeaders.getSetCookie();
    if (setCookies.length > 0) {
      headers.delete("set-cookie");
      for (const cookie of setCookies) {
        headers.append("set-cookie", cookie);
      }
    }
  }

  // Rewrite any backend-origin redirect Location back to the public Worker origin.
  const location = headers.get("location");
  if (location) {
    try {
      const parsedLoc = new URL(location);
      if (parsedLoc.origin === backendOrigin) {
        headers.set("location", publicOrigin + parsedLoc.pathname + parsedLoc.search + parsedLoc.hash);
      }
    } catch {
      // Relative Location headers already stay on publicOrigin.
    }
  }

  return headers;
}

export default {
  async fetch(request, env) {
    const incomingUrl = new URL(request.url);

    if (!shouldProxy(incomingUrl.pathname)) {
      return env.ASSETS.fetch(request);
    }

    const backendOrigin = resolveBackendOrigin(env);
    if (!backendOrigin) {
      return jsonError(
        502,
        "Backend origin is not configured. Set BACKEND_ORIGIN as a Worker runtime variable."
      );
    }

    const upstreamUrl = new URL(
      incomingUrl.pathname + incomingUrl.search,
      backendOrigin
    );

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const upstreamHeaders = buildUpstreamHeaders(
      request.headers,
      incomingUrl,
      request.headers.get("CF-Connecting-IP")
    );

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(upstreamUrl.toString(), {
        method: request.method,
        headers: upstreamHeaders,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
      });
    } catch {
      return jsonError(502, "Upstream backend request failed.");
    }

    const responseHeaders = buildClientHeaders(
      upstreamResponse.headers,
      backendOrigin,
      incomingUrl.origin
    );

    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  },
};
