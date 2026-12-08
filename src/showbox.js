import CryptoJS from "crypto-js";

const TMDB_API_KEY = "84384439224136190975077308016866";
const TMDB_BASE = "https://api.themoviedb.org/3";
const TMDB_IMG = "https://image.tmdb.org/t/p/w342";
const PROXY_BASE = "https://febapi.nuvioapp.space/api/media";
const FEBBOX_BASE = "https://www.febbox.com";

const DECRYPT_KEY = "8238423942384239";
const DECRYPT_IV = "1234567890123456";

export function normalizeUiCookie(rawCookie) {
  let val = String(rawCookie || "").trim();
  if (!val) return "";
  if (val.toLowerCase().startsWith("ui=")) {
    val = val.slice(3).trim();
  }
  if (val.startsWith("eyJ")) {
    try {
      const key = CryptoJS.enc.Utf8.parse(DECRYPT_KEY);
      const iv = CryptoJS.enc.Utf8.parse(DECRYPT_IV);
      const decrypted = CryptoJS.AES.decrypt(val, key, {
        iv,
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7,
      }).toString(CryptoJS.enc.Utf8);
      if (decrypted && decrypted.trim().length > 4) {
        return decrypted.trim();
      }
    } catch {
      // Keep original if decryption fails
    }
  }
  return val;
}

function bytesToGB(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n / (1024 * 1024 * 1024);
}

export async function checkFebboxCookieHealth(rawCookie) {
  const cookie = normalizeUiCookie(rawCookie);
  if (!cookie) {
    return {
      configured: false,
      healthy: false,
      status: "EMPTY",
      limitGB: 10,
      usedGB: 0,
      remainingGB: 0,
      latencyMs: 0,
    };
  }

  const started = Date.now();
  const headers = {
    Cookie: `ui=${cookie}`,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    Referer: `${FEBBOX_BASE}/`,
  };

  try {
    // Query FebBox user/flow status endpoint
    const endpoints = [
      `${FEBBOX_BASE}/console/user_cards`,
      `${FEBBOX_BASE}/console/user_info`,
    ];

    let data = null;
    for (const ep of endpoints) {
      const res = await fetch(ep, { headers });
      if (!res.ok) continue;
      const json = await res.json().catch(() => null);
      if (json && (json.data || json.code === 1 || json.user)) {
        data = json.data || json.user || json;
        break;
      }
    }

    const latencyMs = Date.now() - started;

    if (!data) {
      return {
        configured: true,
        healthy: false,
        status: "INVALID_OR_EXPIRED",
        limitGB: 10,
        usedGB: 0,
        remainingGB: 0,
        latencyMs,
      };
    }

    // Parse flow fields across FebBox payload variants
    const flowObj = data.flow || data.traffic || data;
    const rawLimit =
      flowObj.traffic_limit ??
      flowObj.flow_limit ??
      flowObj.max_flow ??
      flowObj.limit ??
      null;
    const rawUsed =
      flowObj.traffic_used ??
      flowObj.flow_used ??
      flowObj.used_flow ??
      flowObj.used ??
      0;
    const rawLeft =
      flowObj.traffic_left ??
      flowObj.flow_left ??
      flowObj.left_flow ??
      flowObj.remain ??
      null;

    // FebBox reports flow in bytes (or occasionally MB/GB if small)
    const parseUnitsToGB = (val) => {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0) return null;
      if (n > 1024 * 1024 * 10) return bytesToGB(n); // Bytes
      if (n > 100) return n / 1024; // MB
      return n; // Already GB
    };

    const parsedLimit = parseUnitsToGB(rawLimit);
    const limitGB = parsedLimit && parsedLimit > 0 ? Number(parsedLimit.toFixed(2)) : 10;
    const parsedUsed = parseUnitsToGB(rawUsed);
    const parsedLeft = parseUnitsToGB(rawLeft);

    let remainingGB =
      parsedLeft !== null
        ? parsedLeft
        : parsedUsed !== null
        ? Math.max(0, limitGB - parsedUsed)
        : limitGB;
    let usedGB =
      parsedUsed !== null
        ? parsedUsed
        : Math.max(0, limitGB - remainingGB);

    remainingGB = Number(Math.max(0, Math.min(limitGB, remainingGB)).toFixed(2));
    usedGB = Number(Math.max(0, Math.min(limitGB, usedGB)).toFixed(2));

    return {
      configured: true,
      healthy: remainingGB > 0.05,
      status: remainingGB > 0.05 ? "ACTIVE" : "QUOTA_EXHAUSTED",
      limitGB,
      usedGB,
      remainingGB,
      latencyMs,
    };
  } catch {
    return {
      configured: true,
      healthy: false,
      status: "UNREACHABLE",
      limitGB: 10,
      usedGB: 0,
      remainingGB: 0,
      latencyMs: Date.now() - started,
    };
  }
}

export async function searchTmdbByTitle(query, mediaType = "movie", year = null) {
  const q = String(query || "").trim();
  if (!q) return [];
  const tmdbType = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const params = new URLSearchParams({
    api_key: TMDB_API_KEY,
    query: q,
    include_adult: "false",
  });
  if (year) {
    params.set(tmdbType === "tv" ? "first_air_date_year" : "year", String(year));
  }

  const res = await fetch(`${TMDB_BASE}/search/${tmdbType}?${params.toString()}`);
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  const results = Array.isArray(data.results) ? data.results : [];

  return results.slice(0, 12).map((item) => {
    const rawDate = item.release_date || item.first_air_date || "";
    return {
      tmdbId: String(item.id),
      title: item.title || item.name || "Untitled",
      year: rawDate ? rawDate.slice(0, 4) : "",
      rating: item.vote_average ? Number(item.vote_average).toFixed(1) : "",
      poster: item.poster_path ? `${TMDB_IMG}${item.poster_path}` : "",
    };
  });
}

export async function resolveMediaByIdOrTitle({
  rawId,
  title = "",
  year = null,
  stremioType = "movie",
}) {
  const cleanId = String(rawId || "").trim();
  const tmdbType = stremioType === "series" || stremioType === "tv" ? "tv" : "movie";

  if (cleanId.startsWith("tmdb:")) {
    const tmdbId = cleanId.split(":")[1];
    const res = await fetch(
      `${TMDB_BASE}/${tmdbType}/${encodeURIComponent(tmdbId)}?api_key=${TMDB_API_KEY}`
    );
    if (!res.ok) {
      return { tmdbId, title: title || `TMDB ${tmdbId}`, year: year || null };
    }
    const info = await res.json().catch(() => ({}));
    const rawDate = info.release_date || info.first_air_date || "";
    return {
      tmdbId: String(tmdbId),
      title: info.title || info.name || title || `TMDB ${tmdbId}`,
      year: rawDate ? rawDate.slice(0, 4) : year || null,
    };
  }

  if (cleanId.startsWith("tt")) {
    const res = await fetch(
      `${TMDB_BASE}/find/${encodeURIComponent(cleanId)}?api_key=${TMDB_API_KEY}&external_source=imdb_id`
    );
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const list = tmdbType === "tv" ? data.tv_results : data.movie_results;
      const first = Array.isArray(list) ? list[0] : null;
      if (first?.id) {
        const rawDate = first.release_date || first.first_air_date || "";
        return {
          tmdbId: String(first.id),
          title: first.title || first.name || title || cleanId,
          year: rawDate ? rawDate.slice(0, 4) : year || null,
        };
      }
    }
  }

  if (title) {
    const matches = await searchTmdbByTitle(title, stremioType, year);
    if (matches[0]) return matches[0];
  }

  return null;
}

function parseQuality(name = "") {
  const upper = String(name).toUpperCase();
  if (upper.includes("2160") || upper.includes("4K")) return "4K";
  if (upper.includes("1080")) return "1080p";
  if (upper.includes("720")) return "720p";
  if (upper.includes("480")) return "480p";
  return "ORG";
}

function parseSizeBytes(sizeStr = "") {
  const m = String(sizeStr).match(/([\d.]+)\s*(TB|GB|MB|KB)/i);
  if (!m) return 0;
  const num = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === "TB") return num * 1024 ** 4;
  if (unit === "GB") return num * 1024 ** 3;
  if (unit === "MB") return num * 1024 ** 2;
  return num * 1024;
}

export async function getShowboxStreams(
  tmdbId,
  nuvioType = "movie",
  season = null,
  episode = null,
  rawCookie = "",
  ossGroup = null,
  resolvedMeta = {}
) {
  const cookie = normalizeUiCookie(rawCookie);
  if (!tmdbId || !cookie) {
    return { streams: [], mediaInfo: resolvedMeta || {} };
  }

  const endpoint =
    nuvioType === "tv" && season && episode
      ? `${PROXY_BASE}/tv/${encodeURIComponent(tmdbId)}/${season}/${episode}`
      : `${PROXY_BASE}/movie/${encodeURIComponent(tmdbId)}`;

  const params = new URLSearchParams({ ui: cookie });
  if (ossGroup) params.set("oss", ossGroup);

  const res = await fetch(`${endpoint}?${params.toString()}`, {
    headers: {
      Accept: "application/json",
      "User-Agent": "CachedBox/2.0",
    },
  });

  if (!res.ok) {
    return { streams: [], mediaInfo: resolvedMeta || {} };
  }

  const data = await res.json().catch(() => ({}));
  const rawList = Array.isArray(data.streams)
    ? data.streams
    : Array.isArray(data.links)
    ? data.links
    : Array.isArray(data)
    ? data
    : [];

  const streams = rawList
    .filter((item) => item && (item.url || item.link))
    .map((item) => {
      const fileName = item.filename || item.name || item.title || "Stream";
      const sizeStr = item.size || item.fileSize || "";
      return {
        url: item.url || item.link,
        filename: fileName,
        quality: item.quality || parseQuality(fileName),
        size: sizeStr,
        sizeBytes: Number(item.sizeBytes) || parseSizeBytes(sizeStr),
        headers: item.headers || null,
      };
    });

  return {
    streams,
    mediaInfo: {
      title: data.title || resolvedMeta?.title || "",
      year: data.year || resolvedMeta?.year || "",
    },
  };
}
