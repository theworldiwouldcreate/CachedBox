import { selectStreamsForCache } from "./cache-filter.js";
import { formatStream } from "./formatter.js";
import {
  getShowboxStreams,
  resolveMediaByIdOrTitle,
  searchTmdbByTitle,
} from "./showbox.js";

const LOGO_URL =
  "https://raw.githubusercontent.com/theworldiwouldcreate/CachedBox/main/logo.png";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const localFallbackIndex = new Map();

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
    `https://cache.cachedbox.internal/v8/streams?type=${encodeURIComponent(
      mediaType
    )}&id=${encodeURIComponent(
      rawId
    )}&c=${cHash}&cap=${maxCacheGB}&eorg=${episodeOrgMaxGB}`
  );
}

function toStremioStream(raw, config, fromCache = false) {
  const label = String(config.addonName || config.n || "").trim();
  const formatted = formatStream(
    raw,
    "Stream",
    label,
    config.formatter || config.f || "pawplay"
  );
  const cacheTag = fromCache ? "⚡ CACHED" : "🆕 FRESH";
  return {
    name: `${formatted.name} • ${cacheTag}`,
    title: `${formatted.title}\n${cacheTag}`,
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
    version: "1.3.0",
    name: displayName,
    description: `Cached ShowBox streams (${ttl}m TTL, ≤${capGB}GB cap).`,
    logo: LOGO_URL,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb"],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

async function saveIndexEntry(env, cHash, entry) {
  localFallbackIndex.set(entry.cacheUrl, { ...entry, cHash });
  if (!env?.CACHE_INDEX || typeof env.CACHE_INDEX.get !== "function") return;
  try {
    const kvKey = `idx:${cHash}`;
    const raw = await env.CACHE_INDEX.get(kvKey, { type: "json" });
    const list = Array.isArray(raw) ? raw : [];
    const now = Date.now();
    const filtered = list.filter(
      (x) => x && x.cacheUrl !== entry.cacheUrl && Number(x.expiresAt) > now
    );
    filtered.unshift(entry);
    await env.CACHE_INDEX.put(kvKey, JSON.stringify(filtered.slice(0, 50)), {
      expirationTtl: 86400,
    });
  } catch {
    // Ignore KV write error if namespace is unconfigured
  }
}

async function getActiveCachedEntries(env, cHash) {
  const now = Date.now();
  let candidates = [];

  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.get === "function") {
    try {
      const kvList = await env.CACHE_INDEX.get(`idx:${cHash}`, { type: "json" });
      if (Array.isArray(kvList)) candidates = kvList;
    } catch {
      // Fallback to local map
    }
  }

  if (candidates.length === 0) {
    for (const meta of localFallbackIndex.values()) {
      if (meta.cHash === cHash) candidates.push(meta);
    }
  }

  const active = [];
  for (const meta of candidates) {
    const remainingMs = Number(meta.expiresAt) - now;
    if (!meta.cacheUrl || remainingMs <= 0) continue;

    const hit = await caches.default.match(new Request(meta.cacheUrl));
    if (!hit) continue;

    const body = await hit.clone().json().catch(() => ({}));
    const streams = Array.isArray(body.streams) ? body.streams : [];
    if (streams.length === 0) continue;

    active.push({
      mediaType: meta.mediaType,
      id: meta.rawId,
      title: meta.title || meta.rawId,
      year: meta.year || "",
      season: meta.season || null,
      episode: meta.episode || null,
      streamCount: streams.length,
      expiresAt: Number(meta.expiresAt),
      remainingSec: Math.max(1, Math.floor(remainingMs / 1000)),
    });
  }

  active.sort((a, b) => a.remainingSec - b.remainingSec);
  return active;
}

async function populateCacheForTitle({
  env,
  config,
  mediaType,
  rawId,
  customTitle = "",
  customYear = null,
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
  const cHash = await hashCookie(cookie);

  const resolved = await resolveMediaByIdOrTitle({
    rawId: baseId,
    title: customTitle,
    year: customYear,
    stremioType: mediaType,
  });

  if (!resolved?.tmdbId || !cookie) {
    return { cachedCount: 0, rawCount: 0, streams: [], title: customTitle || rawId };
  }

  const nuvioType = mediaType === "series" ? "tv" : "movie";
  const { streams: rawStreams, mediaInfo } = await getShowboxStreams(
    resolved.tmdbId,
    nuvioType,
    season,
    episode,
    cookie,
    config.ossGroup || null,
    resolved
  );

  const cacheSubsetRaw = selectStreamsForCache(rawStreams || [], mediaType, {
    maxCacheGB,
    episodeOrgMaxGB,
  });

  const cachedStreams = cacheSubsetRaw.map((s) =>
    toStremioStream(s, config, true)
  );
  const displayTitle = mediaInfo?.title || resolved.title || rawId;
  const displayYear = mediaInfo?.year || resolved.year || "";

  if (cachedStreams.length > 0) {
    const ttlSec = ttlMinutes * 60;
    const expiresAt = Date.now() + ttlSec * 1000;
    const toCache = new Response(
      JSON.stringify({ streams: cachedStreams, expiresAt, title: displayTitle }),
      {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${ttlSec}`,
        },
      }
    );

    const indexWork = saveIndexEntry(env, cHash, {
      mediaType,
      rawId,
      title: displayTitle,
      year: displayYear,
      season,
      episode,
      expiresAt,
      cacheUrl: cacheKey.url,
    });

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(Promise.all([caches.default.put(cacheKey, toCache), indexWork]));
    } else {
      await Promise.all([caches.default.put(cacheKey, toCache), indexWork]);
    }
  }

  return {
    cachedCount: cachedStreams.length,
    rawCount: Array.isArray(rawStreams) ? rawStreams.length : 0,
    streams: cachedStreams,
    title: displayTitle,
    year: displayYear,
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
      parts[0] !== "search-title" &&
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

    if (rest[0] === "search-title") {
      const q = url.searchParams.get("q") || "";
      const type = url.searchParams.get("type") || "movie";
      const year = url.searchParams.get("year") || null;
      const items = await searchTmdbByTitle(q, type, year);
      return new Response(JSON.stringify({ results: items }), {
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

    if (rest[0] === "cache-status") {
      const items = await getActiveCachedEntries(env, cHash);
      return new Response(
        JSON.stringify({
          cookieHash: cHash,
          totalCachedTitles: items.length,
          items,
        }),
        {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          },
        }
      );
    }

    if (rest[0] === "warm" && rest.length >= 3) {
      const mediaType = rest[1];
      const rawId = decodeURIComponent(rest.slice(2).join("/").replace(/\.json$/i, ""));
      const customTitle = url.searchParams.get("title") || "";
      const customYear = url.searchParams.get("year") || null;
      const cacheKey = buildCacheKey({
        mediaType,
        rawId,
        cHash,
        maxCacheGB,
        episodeOrgMaxGB,
      });
      const result = await populateCacheForTitle({
        env,
        config,
        mediaType,
        rawId,
        customTitle,
        customYear,
        cacheKey,
        ctx,
      });
      return new Response(JSON.stringify(result), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    if (rest[0] === "stream" && rest.length >= 3) {
      const mediaType = rest[1];
      const rawId = decodeURIComponent(
        rest.slice(2).join("/").replace(/\.json$/i, "")
      );

      if (!cookie) {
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
        return new Response(JSON.stringify({ streams }), {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "X-CachedBox": "HIT",
          },
        });
      }

      const result = await populateCacheForTitle({
        env,
        config,
        mediaType,
        rawId,
        cacheKey,
        ctx,
      });
      const cachedOnlyStreams = result.streams || [];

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
