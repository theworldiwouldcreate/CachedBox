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
  "Access-Control-Allow-Methods": "GET, POST, DELETE, HEAD, OPTIONS",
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

async function sha256Hex(input = "", len = 16) {
  const data = new TextEncoder().encode(String(input));
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)]
    .slice(0, Math.ceil(len / 2))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, len);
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

function buildCanonicalSlug(mediaType, tmdbId, season, episode) {
  if (mediaType === "series" && season && episode) {
    return `series:tmdb:${tmdbId}:${season}:${episode}`;
  }
  return `movie:tmdb:${tmdbId}`;
}

async function buildMediaCacheKey(cHash, canonicalSlug) {
  const kMedia = await sha256Hex(`${cHash}:${canonicalSlug}`, 16);
  return {
    kMedia,
    request: new Request(`https://cache.cachedbox.internal/v12/entry/${kMedia}`),
    kvDataKey: `entry:${kMedia}`,
  };
}

function toStremioStream(raw, config, fromCache = false) {
  const label = String(config.addonName || config.n || "").trim();
  const formatted = formatStream(
    raw,
    "Stream",
    label,
    config.formatter || config.f || "pawplay"
  );
  const tag = fromCache ? "⚡ CACHED" : "🎬 SHOWBOX";
  return {
    name: `${formatted.name} • ${tag}`,
    title: `${formatted.title}\n${tag}`,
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
    version: "1.9.0",
    name: displayName,
    description: `Cache-first ShowBox streams (${ttl}m TTL, ≤${capGB}GB cap).`,
    logo: LOGO_URL,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb"],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

async function readCanonicalCache(env, keyInfo) {
  const now = Date.now();

  const edgeHit = await caches.default.match(keyInfo.request);
  if (edgeHit) {
    const parsed = await edgeHit.clone().json().catch(() => null);
    if (
      parsed &&
      Array.isArray(parsed.streams) &&
      parsed.streams.length > 0 &&
      Number(parsed.expiresAt) > now
    ) {
      return {
        streams: parsed.streams,
        expiresAt: Number(parsed.expiresAt),
        title: parsed.title || "",
        source: "EDGE_HIT",
      };
    }
  }

  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.get === "function") {
    try {
      const kvData = await env.CACHE_INDEX.get(keyInfo.kvDataKey, {
        type: "json",
      });
      if (
        kvData &&
        Array.isArray(kvData.streams) &&
        kvData.streams.length > 0 &&
        Number(kvData.expiresAt) > now
      ) {
        const remainingSec = Math.max(
          1,
          Math.floor((Number(kvData.expiresAt) - now) / 1000)
        );
        await caches.default.put(
          keyInfo.request,
          new Response(JSON.stringify(kvData), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": `public, max-age=${remainingSec}`,
            },
          })
        );
        return {
          streams: kvData.streams,
          expiresAt: Number(kvData.expiresAt),
          title: kvData.title || "",
          source: "KV_HIT",
        };
      }
    } catch {
      // Ignore KV read error
    }
  }

  return null;
}

async function writeCanonicalCache(env, cHash, keyInfo, metaEntry, payloadObj, ttlSec) {
  const dedupKey = `${cHash}:${metaEntry.canonicalSlug}`;
  localFallbackIndex.set(dedupKey, { ...metaEntry, cHash });

  if (!env?.CACHE_INDEX || typeof env.CACHE_INDEX.put !== "function") return;

  try {
    await env.CACHE_INDEX.put(keyInfo.kvDataKey, JSON.stringify(payloadObj), {
      expirationTtl: Math.max(60, ttlSec),
    });

    const kvIndexKey = `idx:${cHash}`;
    const rawList = await env.CACHE_INDEX.get(kvIndexKey, { type: "json" });
    const list = Array.isArray(rawList) ? rawList : [];
    const now = Date.now();

    const mapBySlug = new Map();
    for (const item of list) {
      if (!item || !item.canonicalSlug || Number(item.expiresAt) <= now) continue;
      const prev = mapBySlug.get(item.canonicalSlug);
      if (!prev || Number(item.expiresAt) > Number(prev.expiresAt)) {
        mapBySlug.set(item.canonicalSlug, item);
      }
    }
    mapBySlug.set(metaEntry.canonicalSlug, metaEntry);

    const cleanList = [...mapBySlug.values()]
      .sort((a, b) => Number(a.expiresAt) - Number(b.expiresAt))
      .slice(0, 50);

    await env.CACHE_INDEX.put(kvIndexKey, JSON.stringify(cleanList), {
      expirationTtl: 86400,
    });
  } catch {
    // Ignore KV write error
  }
}

async function evictSingleEntry(env, cHash, canonicalSlug) {
  const keyInfo = await buildMediaCacheKey(cHash, canonicalSlug);
  localFallbackIndex.delete(`${cHash}:${canonicalSlug}`);

  await caches.default.delete(keyInfo.request).catch(() => false);

  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.delete === "function") {
    try {
      await env.CACHE_INDEX.delete(keyInfo.kvDataKey);
      const kvIndexKey = `idx:${cHash}`;
      const rawList = await env.CACHE_INDEX.get(kvIndexKey, { type: "json" });
      const list = Array.isArray(rawList) ? rawList : [];
      const now = Date.now();
      const updated = list.filter(
        (item) =>
          item &&
          item.canonicalSlug &&
          item.canonicalSlug !== canonicalSlug &&
          Number(item.expiresAt) > now
      );
      await env.CACHE_INDEX.put(kvIndexKey, JSON.stringify(updated), {
        expirationTtl: 86400,
      });
    } catch {
      // Ignore KV delete error
    }
  }
}

async function evictAllEntries(env, cHash) {
  for (const [k, meta] of localFallbackIndex.entries()) {
    if (meta.cHash === cHash) {
      localFallbackIndex.delete(k);
    }
  }

  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.get === "function") {
    try {
      const kvIndexKey = `idx:${cHash}`;
      const rawList = await env.CACHE_INDEX.get(kvIndexKey, { type: "json" });
      const list = Array.isArray(rawList) ? rawList : [];
      await Promise.all(
        list.map(async (item) => {
          if (!item?.canonicalSlug) return;
          const keyInfo = await buildMediaCacheKey(cHash, item.canonicalSlug);
          await Promise.all([
            caches.default.delete(keyInfo.request).catch(() => false),
            env.CACHE_INDEX.delete(keyInfo.kvDataKey).catch(() => false),
          ]);
        })
      );
      await env.CACHE_INDEX.delete(kvIndexKey);
    } catch {
      // Ignore KV bulk clear error
    }
  }
}

function extractTmdbIdFromMeta(meta) {
  if (meta?.tmdbId) return String(meta.tmdbId);
  const parts = String(meta?.canonicalSlug || "").split(":");
  return parts[2] || "";
}

async function getActiveCachedEntries(env, cHash) {
  const now = Date.now();
  let rawCandidates = [];

  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.get === "function") {
    try {
      const kvList = await env.CACHE_INDEX.get(`idx:${cHash}`, { type: "json" });
      if (Array.isArray(kvList)) rawCandidates = kvList;
    } catch {
      // Fallback to local map
    }
  }

  if (rawCandidates.length === 0) {
    for (const meta of localFallbackIndex.values()) {
      if (meta.cHash === cHash) rawCandidates.push(meta);
    }
  }

  const uniqueMap = new Map();
  for (const meta of rawCandidates) {
    if (!meta || !meta.canonicalSlug) continue;
    const remainingMs = Number(meta.expiresAt) - now;
    if (remainingMs <= 0) continue;

    const existing = uniqueMap.get(meta.canonicalSlug);
    if (!existing || Number(meta.expiresAt) > Number(existing.expiresAt)) {
      uniqueMap.set(meta.canonicalSlug, {
        mediaType: meta.mediaType,
        id: meta.canonicalSlug,
        canonicalSlug: meta.canonicalSlug,
        tmdbId: extractTmdbIdFromMeta(meta),
        title: meta.title || meta.canonicalSlug,
        year: meta.year || "",
        season: meta.season ? Number(meta.season) : null,
        episode: meta.episode ? Number(meta.episode) : null,
        streamCount: Number(meta.streamCount) || 1,
        expiresAt: Number(meta.expiresAt),
        remainingSec: Math.max(1, Math.floor(remainingMs / 1000)),
      });
    }
  }

  return [...uniqueMap.values()].sort((a, b) => a.remainingSec - b.remainingSec);
}

async function resolveTmdbForRequest(baseId, mediaType, customTitle = "", customYear = null) {
  if (baseId && String(baseId).startsWith("tmdb:")) {
    const tmdbId = String(baseId).split(":")[1];
    const details = await resolveMediaByIdOrTitle({
      rawId: `tmdb:${tmdbId}`,
      title: customTitle,
      year: customYear,
      stremioType: mediaType,
    });
    return (
      details || {
        tmdbId,
        title: customTitle || `TMDB ${tmdbId}`,
        year: customYear || null,
      }
    );
  }

  return resolveMediaByIdOrTitle({
    rawId: baseId,
    title: customTitle,
    year: customYear,
    stremioType: mediaType,
  });
}

function scheduleBackgroundCacheWrite({
  env,
  config,
  mediaType,
  tmdbId,
  season,
  episode,
  rawStreams,
  displayTitle,
  displayYear,
  cHash,
  keyInfo,
  canonicalSlug,
  ctx,
}) {
  const ttlMinutes = Math.max(5, Math.min(Number(config.ttlMinutes) || 20, 120));
  const maxCacheGB = Math.min(Number(config.maxCacheGB) || 5, 10);
  const episodeOrgMaxGB = Math.min(
    Number(config.episodeOrgMaxGB) || 3,
    maxCacheGB
  );

  const cacheSubsetRaw = selectStreamsForCache(rawStreams || [], mediaType, {
    maxCacheGB,
    episodeOrgMaxGB,
  });

  const cachedStreams = cacheSubsetRaw.map((s) => toStremioStream(s, config, true));
  if (cachedStreams.length === 0) return 0;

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

  const metaEntry = {
    canonicalSlug,
    tmdbId: String(tmdbId),
    mediaType,
    title: displayTitle,
    year: displayYear,
    season: season ? Number(season) : null,
    episode: episode ? Number(episode) : null,
    streamCount: cachedStreams.length,
    expiresAt,
    kMedia: keyInfo.kMedia,
  };

  const work = Promise.all([
    caches.default.put(keyInfo.request, toCache),
    writeCanonicalCache(env, cHash, keyInfo, metaEntry, payloadObj, ttlSec),
  ]);

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(work);
  }

  return cachedStreams.length;
}

// Builds the top action card in series stream lists to pre-cache the next episode on tap
async function buildNextEpisodeActionCard({
  env,
  origin,
  configSegment,
  cHash,
  tmdbId,
  season,
  episode,
}) {
  const nextEp = Number(episode) + 1;
  const sPad = String(season).padStart(2, "0");
  const ePad = String(nextEp).padStart(2, "0");
  const nextCanonicalSlug = buildCanonicalSlug("series", tmdbId, season, nextEp);
  const nextKeyInfo = await buildMediaCacheKey(cHash, nextCanonicalSlug);
  const nextHit = await readCanonicalCache(env, nextKeyInfo);

  const triggerUrl = `${origin}/${encodeURIComponent(
    configSegment
  )}/cache-next/tmdb:${encodeURIComponent(tmdbId)}:${season}:${nextEp}`;

  if (nextHit) {
    return {
      name: `✅ S${sPad}E${ePad} Ready`,
      title: `Next episode (S${sPad}E${ePad}) is already cached (${nextHit.streams.length} link(s) ready).`,
      url: triggerUrl,
    };
  }

  return {
    name: `⏭️ Cache S${sPad}E${ePad}`,
    title: `Want to cache next episode (S${sPad}E${ePad}) as well? Click this card so your next episode link is ready.`,
    url: triggerUrl,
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

    const reservedRoutes = new Set([
      "manifest.json",
      "stream",
      "cache-status",
      "search-title",
      "warm",
      "cache-next",
      "evict",
      "evict-all",
    ]);

    let configSegment = "default";
    let rest = parts;
    if (!reservedRoutes.has(parts[0])) {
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

    const cookie = String(config.uiCookie || config.t || "").trim();
    const cHash = await sha256Hex(cookie, 16);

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

    if (rest[0] === "evict") {
      const slug = decodeURIComponent(
        url.searchParams.get("slug") || rest.slice(1).join("/")
      ).trim();
      if (cookie && slug) {
        await evictSingleEntry(env, cHash, slug);
      }
      return new Response(JSON.stringify({ ok: true, evicted: slug }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    if (rest[0] === "evict-all") {
      if (cookie) {
        await evictAllEntries(env, cHash);
      }
      return new Response(JSON.stringify({ ok: true, clearedAll: true }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    // Triggered when user taps the "Cache Next Episode" card inside Stremio / Nuvio
    if (rest[0] === "cache-next" && rest.length >= 2) {
      const rawNextId = decodeURIComponent(
        rest.slice(1).join("/").replace(/\.json$/i, "")
      );
      const { baseId, season, episode } = parseMediaParams(rawNextId);

      if (cookie && baseId && season && episode) {
        const bgJob = (async () => {
          const resolved = await resolveTmdbForRequest(baseId, "series");
          if (!resolved?.tmdbId) return;

          const canonicalSlug = buildCanonicalSlug(
            "series",
            resolved.tmdbId,
            season,
            episode
          );
          const keyInfo = await buildMediaCacheKey(cHash, canonicalSlug);
          const already = await readCanonicalCache(env, keyInfo);
          if (already) return;

          const { streams: rawStreams, mediaInfo } = await getShowboxStreams(
            resolved.tmdbId,
            "tv",
            season,
            episode,
            cookie,
            config.ossGroup || null,
            resolved
          );

          const displayTitle = mediaInfo?.title || resolved.title || canonicalSlug;
          const displayYear = mediaInfo?.year || resolved.year || "";

          scheduleBackgroundCacheWrite({
            env,
            config,
            mediaType: "series",
            tmdbId: resolved.tmdbId,
            season,
            episode,
            rawStreams,
            displayTitle,
            displayYear,
            cHash,
            keyInfo,
            canonicalSlug,
            ctx,
          });
        })();

        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(bgJob);
        } else {
          await bgJob;
        }
      }

      // Return 204 No Content so video players exit immediately without opening a playback error screen
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS_HEADERS,
          "Cache-Control": "no-store",
        },
      });
    }

    if (rest[0] === "warm" && rest.length >= 3) {
      const mediaType = rest[1];
      const rawId = decodeURIComponent(rest.slice(2).join("/").replace(/\.json$/i, ""));
      const customTitle = url.searchParams.get("title") || "";
      const customYear = url.searchParams.get("year") || null;
      const { baseId, season, episode } = parseMediaParams(rawId);

      const resolved = await resolveTmdbForRequest(
        baseId,
        mediaType,
        customTitle,
        customYear
      );
      if (!resolved?.tmdbId || !cookie) {
        return new Response(JSON.stringify({ cachedCount: 0, streams: [] }), {
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }

      const canonicalSlug = buildCanonicalSlug(mediaType, resolved.tmdbId, season, episode);
      const keyInfo = await buildMediaCacheKey(cHash, canonicalSlug);

      const existing = await readCanonicalCache(env, keyInfo);
      if (existing) {
        return new Response(
          JSON.stringify({
            cachedCount: existing.streams.length,
            streams: existing.streams,
            title: existing.title,
            alreadyCached: true,
          }),
          {
            headers: {
              ...CORS_HEADERS,
              "Content-Type": "application/json; charset=utf-8",
              "X-CachedBox": existing.source,
            },
          }
        );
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

      const displayTitle = mediaInfo?.title || resolved.title || canonicalSlug;
      const displayYear = mediaInfo?.year || resolved.year || "";
      const cachedCount = scheduleBackgroundCacheWrite({
        env,
        config,
        mediaType,
        tmdbId: resolved.tmdbId,
        season,
        episode,
        rawStreams,
        displayTitle,
        displayYear,
        cHash,
        keyInfo,
        canonicalSlug,
        ctx,
      });

      const formatted = (rawStreams || []).map((s) => toStremioStream(s, config, false));
      return new Response(
        JSON.stringify({
          cachedCount,
          rawCount: formatted.length,
          streams: formatted,
          title: displayTitle,
          year: displayYear,
        }),
        {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          },
        }
      );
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

      const resolved = await resolveTmdbForRequest(baseId, mediaType);
      if (!resolved?.tmdbId) {
        return new Response(JSON.stringify({ streams: [] }), {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "X-CachedBox": "MISS",
          },
        });
      }

      const canonicalSlug = buildCanonicalSlug(mediaType, resolved.tmdbId, season, episode);
      const keyInfo = await buildMediaCacheKey(cHash, canonicalSlug);

      const nextEpCard =
        mediaType === "series" && season && episode
          ? await buildNextEpisodeActionCard({
              env,
              origin: url.origin,
              configSegment,
              cHash,
              tmdbId: resolved.tmdbId,
              season,
              episode,
            })
          : null;

      const cachedHit = await readCanonicalCache(env, keyInfo);
      if (cachedHit) {
        const outStreams = nextEpCard
          ? [nextEpCard, ...cachedHit.streams]
          : cachedHit.streams;
        return new Response(JSON.stringify({ streams: outStreams }), {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "X-CachedBox": cachedHit.source,
          },
        });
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

      const displayTitle = mediaInfo?.title || resolved.title || canonicalSlug;
      const displayYear = mediaInfo?.year || resolved.year || "";

      scheduleBackgroundCacheWrite({
        env,
        config,
        mediaType,
        tmdbId: resolved.tmdbId,
        season,
        episode,
        rawStreams,
        displayTitle,
        displayYear,
        cHash,
        keyInfo,
        canonicalSlug,
        ctx,
      });

      const normalShowboxStreams = (rawStreams || []).map((s) =>
        toStremioStream(s, config, false)
      );

      const outStreams =
        nextEpCard && normalShowboxStreams.length > 0
          ? [nextEpCard, ...normalShowboxStreams]
          : normalShowboxStreams;

      return new Response(JSON.stringify({ streams: outStreams }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "X-CachedBox": "MISS_SHOWBOX",
        },
      });
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },
};
