import { selectStreamsForCache } from "./cache-filter.js";

const LOGO_URL = "https://raw.githubusercontent.com/theworldiwouldcreate/CachedBox/main/logo.png";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function decodeConfig(encoded) {
  try {
    if (!encoded || encoded === "default") return {};
    const json = atob(decodeURIComponent(encoded));
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function hashCookie(cookie = "") {
  const data = new TextEncoder().encode(cookie.trim());
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Replace this body with your Showbox.js scraper logic
async function scrapeShowbox({ type, id, cookie }) {
  // Expected to return an array of Stremio stream objects: { name, title, url, behaviorHints }
  return [];
}

function buildManifest(config) {
  const ttl = Number(config.ttlMinutes) || 20;
  const capGB = Math.min(Number(config.maxCacheGB) || 5, 10);
  return {
    id: "org.theworldiwouldcreate.cachedbox",
    version: "1.0.0",
    name: config.addonName || "CachedBox",
    description: `Edge-cached Showbox streams (${ttl}m TTL, ≤${capGB}GB cache cap).`,
    logo: LOGO_URL,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt"],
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

    // Serve config page from ./public/index.html
    if (parts.length === 0 || (parts.length === 1 && parts[0] === "configure")) {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), request));
    }

    let configSegment = "default";
    let rest = parts;
    if (parts[0] !== "manifest.json" && parts[0] !== "stream") {
      configSegment = parts[0];
      rest = parts.slice(1);
    }

    if (rest[0] === "configure" || rest[1] === "configure") {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), request));
    }

    const config = decodeConfig(configSegment);

    if (rest[0] === "manifest.json") {
      return new Response(JSON.stringify(buildManifest(config)), {
        headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
      });
    }

    if (rest[0] === "stream" && rest.length >= 3) {
      const mediaType = rest[1]; // "movie" or "series"
      const rawId = decodeURIComponent(rest.slice(2).join("/").replace(/\.json$/i, ""));
      const ttlMinutes = Math.max(5, Math.min(Number(config.ttlMinutes) || 20, 120));
      const maxCacheGB = Math.min(Number(config.maxCacheGB) || 5, 10);
      const episodeOrgMaxGB = Math.min(Number(config.episodeOrgMaxGB) || 3, maxCacheGB);
      const cookie = (config.uiCookie || "").trim();
      const cHash = await hashCookie(cookie);

      // Shared cache key across clients (Stremio / Nuvio) with identical content, cookie, and cache rules
      const cacheKey = new Request(
        `https://cache.cachedbox.internal/v1/streams?type=${encodeURIComponent(mediaType)}&id=${encodeURIComponent(rawId)}&c=${cHash}&cap=${maxCacheGB}&eorg=${episodeOrgMaxGB}`
      );

      const cache = caches.default;
      const cachedRes = await cache.match(cacheKey);
      if (cachedRes) {
        const hitHeaders = new Headers(cachedRes.headers);
        hitHeaders.set("X-CachedBox", "HIT");
        Object.entries(CORS_HEADERS).forEach(([k, v]) => hitHeaders.set(k, v));
        return new Response(cachedRes.body, { status: 200, headers: hitHeaders });
      }

      const allStreams = await scrapeShowbox({ type: mediaType, id: rawId, cookie });
      const subset = selectStreamsForCache(allStreams, mediaType, {
        maxCacheGB,
        episodeOrgMaxGB,
      });

      if (subset.length > 0) {
        const ttlSec = ttlMinutes * 60;
        const toCache = new Response(JSON.stringify({ streams: subset }), {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": `public, max-age=${ttlSec}`,
          },
        });
        ctx.waitUntil(cache.put(cacheKey, toCache));
      }

      return new Response(JSON.stringify({ streams: allStreams }), {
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
