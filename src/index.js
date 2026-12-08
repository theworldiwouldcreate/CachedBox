import { selectStreamsForCache } from "./cache-filter.js";
import { formatStream } from "./formatter.js";
import { getShowboxStreams, resolveTmdbId } from "./showbox.js";

const LOGO_URL =
  "https://raw.githubusercontent.com/theworldiwouldcreate/CachedBox/main/logo.png";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function decodeConfig(encoded) {
  try {
    if (!encoded || encoded === "default") return {};
    const normalized = decodeURIComponent(encoded)
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function hashCookie(cookie = "") {
  const data = new TextEncoder().encode(cookie.trim());
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function toStremioStream(raw, config) {
  const label = String(config.addonName || config.n || "").trim();
  const formatted = formatStream(
    raw,
    "Stream",
    label,
    config.formatter || config.f || "pawplay"
  );
  return {
    name: formatted.name,
    title: formatted.title,
    url: raw.url,
    ...(raw.headers
      ? { behaviorHints: { proxyHeaders: { request: raw.headers } } }
      : {}),
  };
}

function buildManifest(config) {
  const ttl = Number(config.ttlMinutes) || 20;
  const capGB = Math.min(Number(config.maxCacheGB) || 5, 10);
  const customName = String(config.addonName || config.n || "").trim();
  const displayName = customName ? `CachedBox (${customName})` : "CachedBox";
  const safeId = customName
    ? customName.toLowerCase().replace(/[^a-z0-9]/g, "")
    : "default";

  return {
    id: `org.theworldiwouldcreate.cachedbox.${safeId}`,
    version: "1.0.1",
    name: displayName,
    description: `Edge-cached ShowBox streams (${ttl}m TTL, ≤${capGB}GB cache cap).`,
    logo: LOGO_URL,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb"],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    if (parts.length === 0 || (parts.length === 1 && parts[0] === "configure")) {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), request));
    }

    let configSegment = "default";
    let rest = parts;
    if (parts[0] !== "manifest.json" && parts[0] !== "stream" && parts[0] !== "debug") {
      configSegment = parts[0];
      rest = parts.slice(1);
    }

    if (rest[0] === "configure" || rest[1] === "configure") {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), request));
    }

    const config = decodeConfig(configSegment);

    if (rest[0] === "manifest.json") {
      return new Response(JSON.stringify(buildManifest(config)), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    if (rest[0] === "debug" && rest.length >= 3) {
      const mediaType = rest[1];
      const rawId = decodeURIComponent(rest.slice(2).join("/").replace(/\.json$/i, ""));
      const idParts = rawId.split(":");
      const baseId = rawId.startsWith("tmdb:") ? `${idParts[0]}:${idParts[1]}` : idParts[0];
      const season = rawId.startsWith("tmdb:") ? idParts[2] : idParts[1];
      const episode = rawId.startsWith("tmdb:") ? idParts[3] : idParts[2];
      const cookie = String(config.uiCookie || config.t || "").trim();
      const tmdbId = await resolveTmdbId(baseId, mediaType);
      const nuvioType = mediaType === "series" ? "tv" : "movie";
      const rawStreams = tmdbId && cookie
        ? await getShowboxStreams(
            tmdbId,
            nuvioType,
            season ? Number(season) : null,
            episode ? Number(episode) : null,
            cookie
          )
        : [];
      return new Response(
        JSON.stringify(
          {
            hasCookie: Boolean(cookie),
            mediaType,
            rawId,
            tmdbId,
            rawStreamCount: rawStreams.length,
            sample: rawStreams.slice(0, 2),
          },
          null,
          2
        ),
        { headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
      );
    }

    if (rest[0] === "stream" && rest.length >= 3) {
      const mediaType = rest[1]; // "movie" or "series"
      const rawId = decodeURIComponent(
        rest.slice(2).join("/").replace(/\.json$/i, "")
      );
      const idParts = rawId.split(":");
      const baseId = rawId.startsWith("tmdb:")
        ? `${idParts[0]}:${idParts[1]}`
        : idParts[0];
      const season = rawId.startsWith("tmdb:") ? idParts[2] : idParts[1];
      const episode = rawId.startsWith("tmdb:") ? idParts[3] : idParts[2];

      const ttlMinutes = Math.max(
        5,
        Math.min(Number(config.ttlMinutes) || 20, 120)
      );
      const maxCacheGB = Math.min(Number(config.maxCacheGB) || 5, 10);
      const episodeOrgMaxGB = Math.min(
        Number(config.episodeOrgMaxGB) || 3,
        maxCacheGB
      );
      const cookie = String(config.uiCookie || config.t || "").trim();
      const cHash = await hashCookie(cookie);

      const cacheKey = new Request(
        `https://cache.cachedbox.internal/v1/streams?type=${encodeURIComponent(
          mediaType
        )}&id=${encodeURIComponent(
          rawId
        )}&c=${cHash}&cap=${maxCacheGB}&eorg=${episodeOrgMaxGB}`
      );

      const cache = caches.default;
      const cachedRes = await cache.match(cacheKey);
      if (cachedRes) {
        const hitHeaders = new Headers(cachedRes.headers);
        hitHeaders.set("X-CachedBox", "HIT");
        Object.entries(CORS_HEADERS).forEach(([k, v]) => hitHeaders.set(k, v));
        return new Response(cachedRes.body, { status: 200, headers: hitHeaders });
      }

      const tmdbId = await resolveTmdbId(baseId, mediaType);
      if (!tmdbId || !cookie) {
        return new Response(JSON.stringify({ streams: [] }), {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "X-CachedBox": "MISS",
          },
        });
      }

      const nuvioType = mediaType === "series" ? "tv" : "movie";
      const rawStreams = await getShowboxStreams(
        tmdbId,
        nuvioType,
        season ? Number(season) : null,
        episode ? Number(episode) : null,
        cookie
      );

      const cacheSubsetRaw = selectStreamsForCache(rawStreams, mediaType, {
        maxCacheGB,
        episodeOrgMaxGB,
      });

      if (cacheSubsetRaw.length > 0) {
        const cachedStreams = cacheSubsetRaw.map((s) => toStremioStream(s, config));
        const ttlSec = ttlMinutes * 60;
        const toCache = new Response(JSON.stringify({ streams: cachedStreams }), {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": `public, max-age=${ttlSec}`,
          },
        });
        ctx.waitUntil(cache.put(cacheKey, toCache));
      }

      const allFormatted = (rawStreams || []).map((s) => toStremioStream(s, config));
      return new Response(JSON.stringify({ streams: allFormatted }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "X-CachedBox": "MISS",
        },
      });
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },
};
