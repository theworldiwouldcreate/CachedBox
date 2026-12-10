import { selectStreamsForCache } from "./cache-filter.js";
import { formatStream } from "./formatter.js";
import {
  checkFebboxCookieHealth,
  getShowboxStreams,
  getTmdbSeasonEpisodes,
  getTmdbTvSeasons,
  getTrendingTmdb,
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

function getTtlMinutesForType(config, mediaType, isSeasonBatch = false) {
  const baseTtl = Number(config.ttlMinutes) || 20;
  if (isSeasonBatch) {
    const seasonTtl = Number(config.seasonTtlMinutes ?? 1440);
    return Math.max(15, Math.min(Number.isFinite(seasonTtl) && seasonTtl > 0 ? seasonTtl : 1440, 10080));
  }
  if (mediaType === "series") {
    const epTtl = Number(config.episodeTtlMinutes ?? baseTtl);
    return Math.max(5, Math.min(Number.isFinite(epTtl) && epTtl > 0 ? epTtl : baseTtl, 360));
  }
  const movTtl = Number(config.movieTtlMinutes ?? Math.max(baseTtl, 60));
  return Math.max(5, Math.min(Number.isFinite(movTtl) && movTtl > 0 ? movTtl : 60, 360));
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

function toStremioStream(raw, config, fromCache = false, usedBackup = false) {
  const label = String(config.addonName || config.n || "").trim();
  const formatted = formatStream(
    raw,
    "Stream",
    label,
    config.formatter || config.f || "pawplay"
  );
  const tag = fromCache
    ? "⚡ CACHED"
    : usedBackup
    ? "🛡️ BACKUP"
    : "🎬 SHOWBOX";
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
  const movTtl = getTtlMinutesForType(config, "movie", false);
  const epTtl = getTtlMinutesForType(config, "series", false);
  const capGB = Math.min(Number(config.maxCacheGB) || 5, 10);
  const customName = String(config.addonName || config.n || "").trim();
  const displayName = customName ? `CachedBox (${customName})` : "CachedBox";
  const safeId = customName
    ? customName.toLowerCase().replace(/[^a-z0-9]/g, "")
    : "default";

  return {
    id: `org.theworldiwouldcreate.cachedbox.${safeId}`,
    version: "2.4.1",
    name: displayName,
    description: `Movie ${movTtl}m / Ep ${epTtl}m cache (≤${capGB}GB cap).`,
    logo: LOGO_URL,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt", "tmdb"],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

async function fetchWithFailover({
  tmdbId,
  nuvioType,
  season,
  episode,
  primaryCookie,
  backupCookie,
  ossGroup,
  resolved,
}) {
  if (primaryCookie) {
    const primaryRes = await getShowboxStreams(
      tmdbId,
      nuvioType,
      season,
      episode,
      primaryCookie,
      ossGroup,
      resolved
    );
    if (Array.isArray(primaryRes.streams) && primaryRes.streams.length > 0) {
      return { ...primaryRes, usedBackup: false };
    }
  }

  if (backupCookie && backupCookie !== primaryCookie) {
    const backupRes = await getShowboxStreams(
      tmdbId,
      nuvioType,
      season,
      episode,
      backupCookie,
      ossGroup,
      resolved
    );
    if (Array.isArray(backupRes.streams) && backupRes.streams.length > 0) {
      return { ...backupRes, usedBackup: true };
    }
  }

  return { streams: [], mediaInfo: resolved || {}, usedBackup: false };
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
      expirationTtl: Math.max(86400, ttlSec),
    });
  } catch {
    // Ignore KV write error
  }
}

async function extendCachedEntry(env, cHash, canonicalSlug, addMinutes) {
  const clampedMins = Math.max(2, Math.min(Number(addMinutes) || 5, 30));
  const addMs = clampedMins * 60 * 1000;
  const now = Date.now();
  const keyInfo = await buildMediaCacheKey(cHash, canonicalSlug);
  const dedupKey = `${cHash}:${canonicalSlug}`;

  let payloadObj = null;
  const edgeHit = await caches.default.match(keyInfo.request);
  if (edgeHit) {
    payloadObj = await edgeHit.clone().json().catch(() => null);
  }
  if (!payloadObj && env?.CACHE_INDEX && typeof env.CACHE_INDEX.get === "function") {
    payloadObj = await env.CACHE_INDEX.get(keyInfo.kvDataKey, { type: "json" }).catch(
      () => null
    );
  }

  let list = [];
  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.get === "function") {
    const rawList = await env.CACHE_INDEX.get(`idx:${cHash}`, { type: "json" }).catch(
      () => null
    );
    if (Array.isArray(rawList)) list = rawList;
  }

  const localMeta = localFallbackIndex.get(dedupKey);
  const idxMeta = list.find((x) => x && x.canonicalSlug === canonicalSlug);
  const currentMeta = idxMeta || localMeta || null;

  if (!payloadObj && !currentMeta) return null;

  const baseExpiry = Math.max(
    now,
    Number(payloadObj?.expiresAt) || 0,
    Number(currentMeta?.expiresAt) || 0
  );
  const newExpiresAt = baseExpiry + addMs;
  const newRemainingSec = Math.max(60, Math.floor((newExpiresAt - now) / 1000));

  const updatedPayload = {
    streams: Array.isArray(payloadObj?.streams) ? payloadObj.streams : [],
    expiresAt: newExpiresAt,
    title: payloadObj?.title || currentMeta?.title || canonicalSlug,
  };

  if (updatedPayload.streams.length > 0) {
    await caches.default.put(
      keyInfo.request,
      new Response(JSON.stringify(updatedPayload), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${newRemainingSec}`,
        },
      })
    );
  }

  const updatedMeta = {
    ...(currentMeta || { canonicalSlug }),
    canonicalSlug,
    expiresAt: newExpiresAt,
    kMedia: keyInfo.kMedia,
  };
  localFallbackIndex.set(dedupKey, { ...updatedMeta, cHash });

  if (env?.CACHE_INDEX && typeof env.CACHE_INDEX.put === "function") {
    if (updatedPayload.streams.length > 0) {
      await env.CACHE_INDEX.put(
        keyInfo.kvDataKey,
        JSON.stringify(updatedPayload),
        { expirationTtl: newRemainingSec }
      );
    }
    const nextList = list
      .filter((x) => x && x.canonicalSlug && Number(x.expiresAt) > now)
      .map((x) =>
        x.canonicalSlug === canonicalSlug ? { ...x, expiresAt: newExpiresAt } : x
      );
    if (!nextList.some((x) => x.canonicalSlug === canonicalSlug)) {
      nextList.push(updatedMeta);
    }
    await env.CACHE_INDEX.put(`idx:${cHash}`, JSON.stringify(nextList), {
      expirationTtl: Math.max(86400, newRemainingSec),
    });
  }

  return {
    canonicalSlug,
    addedMinutes: clampedMins,
    expiresAt: newExpiresAt,
    remainingSec: Math.max(1, Math.floor((newExpiresAt - now) / 1000)),
  };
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

function parseSizeToMB(sizeStr = "") {
  const s = String(sizeStr || "").trim();
  const m = s.match(/([\d.]+)\s*(GB|MB|KB)/i);
  if (!m) return null;
  const num = parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2].toUpperCase();
  if (unit === "GB") return num * 1024;
  if (unit === "MB") return num;
  if (unit === "KB") return num / 1024;
  return null;
}

function isOriginalQuality(st) {
  const q = String(st?.quality || "").toUpperCase();
  const n = String(st?.name || "").toUpperCase();
  return q === "ORIGINAL" || q === "ORG" || n.includes("[ORIGINAL]") || n.includes(" ORG");
}

function pickSeasonBatchStreams(rawStreams = [], maxCacheGB = 5, episodeOrgMaxGB = 3) {
  const baseFiltered = selectStreamsForCache(rawStreams || [], "series", {
    maxCacheGB,
    episodeOrgMaxGB,
  });
  const initialPool = baseFiltered.length > 0 ? baseFiltered : rawStreams || [];
  if (initialPool.length === 0) return [];

  // Prefer non-ORG transcoded streams (720p/1080p/480p) so multi-hour season caches don't hit short ORG token expiry
  const nonOrgPool = initialPool.filter((st) => !isOriginalQuality(st));
  const pool = nonOrgPool.length > 0 ? nonOrgPool : initialPool;

  const compactMatches = pool.filter((st) => {
    const mb = parseSizeToMB(st.size);
    const label = `${st.name || ""} ${st.title || ""}`.toLowerCase();
    const isOtt = label.includes("web-dl") || label.includes("webrip") || label.includes("ott");
    const capMB = isOtt ? 600 : 500;
    return mb !== null && mb <= capMB;
  });

  if (compactMatches.length > 0) {
    compactMatches.sort((a, b) => (parseSizeToMB(a.size) || 99999) - (parseSizeToMB(b.size) || 99999));
    return compactMatches.slice(0, 2);
  }

  const hd720Matches = pool.filter((st) => st.quality === "720p");
  if (hd720Matches.length > 0) {
    hd720Matches.sort((a, b) => (parseSizeToMB(a.size) || 99999) - (parseSizeToMB(b.size) || 99999));
    return hd720Matches.slice(0, 2);
  }

  const sortedBySize = [...pool].sort(
    (a, b) => (parseSizeToMB(a.size) || 99999) - (parseSizeToMB(b.size) || 99999)
  );
  return sortedBySize.slice(0, 1);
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
  isSeasonBatch = false,
}) {
  const ttlMinutes = getTtlMinutesForType(config, mediaType, isSeasonBatch);
  const maxCacheGB = Math.min(Number(config.maxCacheGB) || 5, 10);
  const episodeOrgMaxGB = Math.min(
    Number(config.episodeOrgMaxGB) || 3,
    maxCacheGB
  );

  const cacheSubsetRaw = isSeasonBatch
    ? pickSeasonBatchStreams(rawStreams || [], maxCacheGB, episodeOrgMaxGB)
    : selectStreamsForCache(rawStreams || [], mediaType, {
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
      "cookie-health",
      "search-title",
      "trending",
      "tv-seasons",
      "tv-episodes",
      "warm",
      "cache-next",
      "extend",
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

    if (rest[0] === "trending") {
      const type = url.searchParams.get("type") || "movie";
      const limit = Number(url.searchParams.get("limit")) || 25;
      const items = await getTrendingTmdb(type, limit);
      return new Response(JSON.stringify({ results: items }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=1800",
        },
      });
    }

    if (rest[0] === "tv-seasons") {
      const tmdbId = url.searchParams.get("tmdbId") || "";
      const info = await getTmdbTvSeasons(tmdbId);
      return new Response(JSON.stringify(info || { seasons: [] }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    if (rest[0] === "tv-episodes") {
      const tmdbId = url.searchParams.get("tmdbId") || "";
      const season = Number(url.searchParams.get("season")) || 1;
      const episodes = await getTmdbSeasonEpisodes(tmdbId, season);
      return new Response(JSON.stringify({ episodes }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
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

    const primaryCookie = String(config.uiCookie || config.t || "").trim();
    const backupCookie = String(config.backupCookie || config.b || "").trim();
    const effectiveCookie = primaryCookie || backupCookie;
    const cHash = await sha256Hex(effectiveCookie, 16);

    if (rest[0] === "cookie-health") {
      const qPrimary = url.searchParams.get("primary") ?? primaryCookie;
      const qBackup = url.searchParams.get("backup") ?? backupCookie;
      const [primaryHealth, backupHealth] = await Promise.all([
        checkFebboxCookieHealth(qPrimary),
        checkFebboxCookieHealth(qBackup),
      ]);
      return new Response(
        JSON.stringify({
          primary: primaryHealth,
          backup: backupHealth,
          checkedAt: Date.now(),
        }),
        {
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }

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

    if (rest[0] === "extend") {
      const slug = decodeURIComponent(url.searchParams.get("slug") || "").trim();
      const mins = Number(url.searchParams.get("minutes") || 5);
      if (!effectiveCookie || !slug) {
        return new Response(JSON.stringify({ ok: false }), {
          status: 400,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }
      const result = await extendCachedEntry(env, cHash, slug, mins);
      return new Response(
        JSON.stringify({ ok: Boolean(result), ...(result || {}) }),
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
      if (effectiveCookie && slug) {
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
      if (effectiveCookie) {
        await evictAllEntries(env, cHash);
      }
      return new Response(JSON.stringify({ ok: true, clearedAll: true }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    if (rest[0] === "cache-next" && rest.length >= 2) {
      const rawNextId = decodeURIComponent(
        rest.slice(1).join("/").replace(/\.json$/i, "")
      );
      const { baseId, season, episode } = parseMediaParams(rawNextId);

      if (effectiveCookie && baseId && season && episode) {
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

          const { streams: rawStreams, mediaInfo } = await fetchWithFailover({
            tmdbId: resolved.tmdbId,
            nuvioType: "tv",
            season,
            episode,
            primaryCookie,
            backupCookie,
            ossGroup: config.ossGroup || null,
            resolved,
          });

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
      const isSeasonBatch = url.searchParams.get("seasonBatch") === "1";
      const { baseId, season, episode } = parseMediaParams(rawId);

      const resolved = await resolveTmdbForRequest(
        baseId,
        mediaType,
        customTitle,
        customYear
      );
      if (!resolved?.tmdbId || !effectiveCookie) {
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
      const { streams: rawStreams, mediaInfo, usedBackup } = await fetchWithFailover({
        tmdbId: resolved.tmdbId,
        nuvioType,
        season,
        episode,
        primaryCookie,
        backupCookie,
        ossGroup: config.ossGroup || null,
        resolved,
      });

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
        isSeasonBatch,
      });

      const formatted = (rawStreams || []).map((s) =>
        toStremioStream(s, config, false, usedBackup)
      );
      return new Response(
        JSON.stringify({
          cachedCount,
          rawCount: formatted.length,
          streams: formatted,
          title: displayTitle,
          year: displayYear,
          usedBackup,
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

      if (!effectiveCookie) {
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

      if (config.autoDropPrev && mediaType === "series" && season && episode && Number(episode) > 1) {
        const prevEp = Number(episode) - 1;
        const prevSlug = buildCanonicalSlug("series", resolved.tmdbId, season, prevEp);
        const prevKey = await buildMediaCacheKey(cHash, prevSlug);
        const prevCached = await readCanonicalCache(env, prevKey);
        if (prevCached && ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(evictSingleEntry(env, cHash, prevSlug));
        }
      }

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
      const { streams: rawStreams, mediaInfo, usedBackup } = await fetchWithFailover({
        tmdbId: resolved.tmdbId,
        nuvioType,
        season,
        episode,
        primaryCookie,
        backupCookie,
        ossGroup: config.ossGroup || null,
        resolved,
      });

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
        toStremioStream(s, config, false, usedBackup)
      );

      const outStreams =
        nextEpCard && normalShowboxStreams.length > 0
          ? [nextEpCard, ...normalShowboxStreams]
          : normalShowboxStreams;

      return new Response(JSON.stringify({ streams: outStreams }), {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "X-CachedBox": usedBackup ? "MISS_BACKUP" : "MISS_SHOWBOX",
        },
      });
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },
};
