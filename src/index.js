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

// Recent activity log for this Worker isolate (max 40 entries)
const recentActivity = [];

function recordActivity(entry) {
  recentActivity.unshift({
    time: new Date().toISOString(),
    ...entry,
  });
  if (recentActivity.length > 40) {
    recentActivity.length = 40;
  }
}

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

function parseMediaParams(rawId) {
  const idParts = rawId.split(":");
  const baseId = rawId.startsWith("tmdb:")
    ? `${idParts[0]}:${idParts[1]}`
    : idParts[0];
  const season = rawId.startsWith("tmdb:") ? idParts[2] : idParts[1];
  const episode = rawId.startsWith("tmdb:") ? idParts[3] : idParts[2];
  return {
    baseId,
    season: season ? Number(season) : null,
    episode: episode ? Number(episode) : null,
  };
}

function buildCacheKey({ mediaType, rawId, cHash, maxCacheGB, episodeOrgMaxGB }) {
  return new Request(
    `https://cache.cachedbox.internal/v6/streams?type=${encodeURIComponent(
      mediaType
    )}&id=${encodeURIComponent(
      rawId
    )}&c=${cHash}&cap=${maxCacheGB}&eorg=${episodeOrgMaxGB}`
  );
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
    version: "1.1.0",
    name: displayName,
    description: `Instant cached ShowBox streams (${ttl}m TTL, ≤${capGB}GB cap).`,
    logo: LOGO_URL,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb"],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

async function fetchAndStoreCache({
  config,
  mediaType,
  rawId,
  cacheKey,
  ctx,
}) {
  const { baseId, season, episode } = parseMediaParams(rawId);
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

  const tmdbId = await resolveTmdbId(baseId, mediaType);
  if (!tmdbId || !cookie) {
    return { cachedCount: 0, rawCount: 0, tmdbId: null };
  }

  const nuvioType = mediaType === "series" ? "tv" : "movie";
  const rawStreams = await getShowboxStreams(
    tmdbId,
    nuvioType,
    season,
    episode,
    cookie
  );

  const cacheSubsetRaw = selectStreamsForCache(rawStreams || [], mediaType, {
    maxCacheGB,
    episodeOrgMaxGB,
  });

  const cachedStreams = cacheSubsetRaw.map((s) => toStremioStream(s, config));
  if (cachedStreams.length > 0) {
    const ttlSec = ttlMinutes * 60;
    const toCache = new Response(JSON.stringify({ streams: cachedStreams }), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${ttlSec}`,
      },
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(caches.default.put(cacheKey, toCache));
    } else {
      await caches.default.put(cacheKey, toCache);
    }
  }

  return {
    cachedCount: cachedStreams.length,
    rawCount: Array.isArray(rawStreams) ? rawStreams.length : 0,
    tmdbId,
    streams: cachedStreams,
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
    if (
      parts[0] !== "manifest.json" &&
      parts[0] !== "stream" &&
      parts[0] !== "cache-status" &&
      parts[0] !== "warm"
    ) {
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

    const maxCacheGB = Math.min(Number(config.maxCacheGB) || 5, 10);
    const episodeOrgMaxGB = Math.min(
      Number(config.episodeOrgMaxGB) || 3,
      maxCacheGB
    );
    const cookie = String(config.uiCookie || config.t || "").trim();
    const cHash = await hashCookie(cookie);

    // Status endpoint for the config monitor
    if (rest[0] === "cache-status") {
      const probeType = url.searchParams.get("type");
      const probeId = url.searchParams.get("id");
      let probeStatus = null;

      if (probeType && probeId) {
        const probeKey = buildCacheKey({
          mediaType: probeType,
          rawId: probeId,
          cHash,
          maxCacheGB,
          episodeOrgMaxGB,
        });
        const hit = await caches.default.match(probeKey);
        if (hit) {
          const body = await hit.clone().json().catch(() => ({}));
          probeStatus = {
            cached: true,
            streamCount: Array.isArray(body.streams) ? body.streams.length : 0,
          };
        } else {
          probeStatus = { cached: false, streamCount: 0 };
        }
      }

      const userLogs = recentActivity.filter((item) => item.cHash === cHash);
      return new Response(
        JSON.stringify({
          cookieHash: cHash,
          probeStatus,
          activity: userLogs.slice(0, 20),
        }),
        {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          },
        }
      );
    }

    // Optional on-demand warm endpoint so you can pre-cache a title into edge cache
    if (rest[0] === "warm" && rest.length >= 3) {
      const mediaType = rest[1];
      const rawId = decodeURIComponent(rest.slice(2).join("/").replace(/\.json$/i, ""));
      const cacheKey = buildCacheKey({
        mediaType,
        rawId,
        cHash,
        maxCacheGB,
        episodeOrgMaxGB,
      });
      const result = await fetchAndStoreCache({
        config,
        mediaType,
        rawId,
        cacheKey,
        ctx,
      });
      recordActivity({
        cHash,
        mediaType,
        id: rawId,
        status: result.cachedCount > 0 ? "WARMED" : "EMPTY",
        cachedCount: result.cachedCount,
        rawCount: result.rawCount,
      });
      return new Response(JSON.stringify(result), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    // Stream endpoint: strictly returns CACHED links only across any client
    if (rest[0] === "stream" && rest.length >= 3) {
      const mediaType = rest[1]; // "movie" or "series"
      const rawId = decodeURIComponent(
        rest.slice(2).join("/").replace(/\.json$/i, "")
      );

      if (!cookie) {
        recordActivity({
          cHash,
          mediaType,
          id: rawId,
          status: "NO_COOKIE",
          cachedCount: 0,
        });
        return new Response(JSON.stringify({ streams: [] }), {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "X-CachedBox": "MISS",
          },
        });
      }

      const cacheKey = buildCacheKey({
        mediaType,
        rawId,
        cHash,
        maxCacheGB,
        episodeOrgMaxGB,
      });

      const cache = caches.default;
      const cachedRes = await cache.match(cacheKey);

      if (cachedRes) {
        const parsed = await cachedRes.clone().json().catch(() => ({ streams: [] }));
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        recordActivity({
          cHash,
          mediaType,
          id: rawId,
          status: "HIT",
          cachedCount: streams.length,
        });
        const hitHeaders = new Headers(cachedRes.headers);
        hitHeaders.set("X-CachedBox", "HIT");
        Object.entries(CORS_HEADERS).forEach(([k, v]) => hitHeaders.set(k, v));
        return new Response(JSON.stringify({ streams }), {
          status: 200,
          headers: hitHeaders,
        });
      }

      // Not in cache yet: fetch, filter, and cache subset, while returning ONLY cached subset
      const result = await fetchAndStoreCache({
        config,
        mediaType,
        rawId,
        cacheKey,
        ctx,
      });
      const cachedOnlyStreams = result.streams || [];

      recordActivity({
        cHash,
        mediaType,
        id: rawId,
        status: cachedOnlyStreams.length > 0 ? "CACHED" : "NOT_CACHED",
        cachedCount: cachedOnlyStreams.length,
        rawCount: result.rawCount,
      });

      return new Response(JSON.stringify({ streams: cachedOnlyStreams }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "X-CachedBox": cachedOnlyStreams.length > 0 ? "CACHED" : "MISS",
        },
      });
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },
};
