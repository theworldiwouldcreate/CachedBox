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
  const clean = decodeURIComponent(String(rawId || "")).trim();
  const idParts = clean.split(":");
  const baseId = clean.startsWith("tmdb:")
    ? `${idParts[0]}:${idParts[1]}`
    : idParts[0];
  const season = clean.startsWith("tmdb:") ? idParts[2] : idParts[1];
  const episode = clean.startsWith("tmdb:") ? idParts[3] : idParts[2];
  return {
    baseId,
    season: season ? Number(season) : null,
    episode: episode ? Number(episode) : null,
  };
}

// Canonical ID so tt0460649:1:6 (Stremio) and tmdb:1100:1:6 (Nuvio) share the EXACT same cache key
function buildCanonicalId(tmdbId, mediaType, season, episode) {
  if (mediaType === "series" && season && episode) {
    return `tmdb:${tmdbId}:${season}:${episode}`;
  }
  return `tmdb:${tmdbId}`;
}

function buildCacheKey({ mediaType, canonicalId, cHash, maxCacheGB, episodeOrgMaxGB }) {
  return new Request(
    `https://cache.cachedbox.internal/v9/streams?type=${encodeURIComponent(
      mediaType
    )}&id=${encodeURIComponent(
      canonicalId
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
    version: "1.4.0",
    name: displayName,
    description: `Cross-app cached ShowBox streams (${ttl}m TTL, ≤${capGB}GB cap).`,
    logo: LOGO_URL,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb"],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

async function readSharedCache(env, cacheKey) {
  // 1. Fast edge PoP cache
  const edgeHit = await caches.default.match(cacheKey);
  if (edgeHit) {
    const parsed = await edgeHit.clone().json().catch(() => null);
    if (parsed && Array.isArray(parsed.streams) && parsed.streams.length > 0) {
      if (!parsed.expiresAt || Number(parsed.expiresAt) > Date.now()) {
        return { streams: parsed.streams, source: "EDGE_HIT" };
      }
    }
  }

  // 2. Cross-PoP KV fallback (so Stremio PoP -> Nuvio PoP still hits in ~20ms)
  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.get === "function") {
    try {
      const kvData = await env.CACHE_INDEX.get(`data:${cacheKey.url}`, { type: "json" });
      if (kvData && Array.isArray(kvData.streams) && kvData.streams.length > 0) {
        const remainingSec = Math.floor((Number(kvData.expiresAt) - Date.now()) / 1000);
        if (remainingSec > 0) {
          // Hydrate local edge PoP cache too
          await caches.default.put(
            cacheKey,
            new Response(JSON.stringify(kvData), {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": `public, max-age=${remainingSec}`,
              },
            })
          );
          return { streams: kvData.streams, source: "KV_HIT" };
        }
      }
    } catch {
      // Ignore KV read error
    }
  }

  return null;
}

async function saveIndexEntry(env, cHash, entry, payloadObj, ttlSec) {
  localFallbackIndex.set(entry.cacheUrl, { ...entry, cHash });
  if (!env?.CACHE_INDEX || typeof env.CACHE_INDEX.get !== "function") return;
  try {
    // Store the actual cached streams payload for cross-app / cross-PoP instant hits
    await env.CACHE_INDEX.put(`data:${entry.cacheUrl}`, JSON.stringify(payloadObj), {
      expirationTtl: Math.max(60, ttlSec),
    });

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

    active.push({
      mediaType: meta.mediaType,
      id: meta.rawId,
      title: meta.title || meta.rawId,
      year: meta.year || "",
      season: meta.season || null,
      episode: meta.episode || null,
      streamCount: meta.streamCount || 1,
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
  resolvedPre = null,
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

  const resolved =
    resolvedPre ||
    (await resolveMediaByIdOrTitle({
      rawId: baseId,
      title: customTitle,
      year: customYear,
      stremioType: mediaType,
    }));

  if (!resolved?.tmdbId || !cookie) {
    return { cachedCount: 0, rawCount: 0, streams: [], title: customTitle || rawId };
  }

  const canonicalId = buildCanonicalId(resolved.tmdbId, mediaType, season, episode);
  const finalCacheKey =
    cacheKey ||
    buildCacheKey({
      mediaType,
      canonicalId,
      cHash,
      maxCacheGB,
      episodeOrgMaxGB,
    });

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
    const payloadObj = {
      streams: cachedStreams,
      expiresAt,
      title: displayTitle,
    };

    const toCache = new Response(JSON.stringify(payloadObj), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${ttlSec}`,
      },
    });

    const indexWork = saveIndexEntry(
      env,
      cHash,
      {
        mediaType,
        rawId: canonicalId,
        title: displayTitle,
        year: displayYear,
        season,
        episode,
        streamCount: cachedStreams.length,
        expiresAt,
        cacheUrl: finalCacheKey.url,
      },
      payloadObj,
      ttlSec
    );

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(Promise.all([caches.default.put(finalCacheKey, toCache), indexWork]));
    } else {
      await Promise.all([caches.default.put(finalCacheKey, toCache), indexWork]);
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
      const result = await populateCacheForTitle({
        env,
        config,
        mediaType,
        rawId,
        customTitle,
        customYear,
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

      const { baseId, season, episode } = parseMediaParams(rawId);

      // Fast path if client already sent tmdb:ID
      if (baseId.startsWith("tmdb:")) {
        const directTmdb = baseId.split(":")[1];
        const directCanonical = buildCanonicalId(directTmdb, mediaType, season, episode);
        const directKey = buildCacheKey({
          mediaType,
          canonicalId: directCanonical,
          cHash,
          maxCacheGB,
          episodeOrgMaxGB,
        });
        const directHit = await readSharedCache(env, directKey);
        if (directHit) {
          return new Response(JSON.stringify({ streams: directHit.streams }), {
            headers: {
              ...CORS_HEADERS,
              "Content-Type": "application/json; charset=utf-8",
              "X-CachedBox": directHit.source,
            },
          });
        }
      }

      // Resolve tt... -> tmdbId so Stremio and Nuvio hit the exact same canonical cache key
      const resolved = await resolveMediaByIdOrTitle({
        rawId: baseId,
        stremioType: mediaType,
      });

      if (!resolved?.tmdbId) {
        return new Response(JSON.stringify({ streams: [] }), {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "X-CachedBox": "MISS",
          },
        });
      }

      const canonicalId = buildCanonicalId(resolved.tmdbId, mediaType, season, episode);
      const cacheKey = buildCacheKey({
        mediaType,
        canonicalId,
        cHash,
        maxCacheGB,
        episodeOrgMaxGB,
      });

      const sharedHit = await readSharedCache(env, cacheKey);
      if (sharedHit) {
        return new Response(JSON.stringify({ streams: sharedHit.streams }), {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "X-CachedBox": sharedHit.source,
          },
        });
      }

      const result = await populateCacheForTitle({
        env,
        config,
        mediaType,
        rawId,
        resolvedPre: resolved,
        cacheKey,
        ctx,
      });

      return new Response(JSON.stringify({ streams: result.streams || [] }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "X-CachedBox": (result.streams || []).length > 0 ? "CACHED" : "MISS",
        },
      });
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },
};
