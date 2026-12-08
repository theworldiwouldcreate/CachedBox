const SHOWBOX_BASE = "https://www.showbox.media";
const FEBBOX_BASE = "https://www.febbox.com";

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
};

function buildCookieHeader(uiCookie = "") {
  const clean = String(uiCookie || "").trim().replace(/^ui=/i, "");
  return clean ? `ui=${clean}` : "";
}

async function fetchJson(url, cookie = "") {
  const headers = { ...DEFAULT_HEADERS };
  const cookieHeader = buildCookieHeader(cookie);
  if (cookieHeader) headers.Cookie = cookieHeader;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.json();
}

async function fetchText(url, cookie = "") {
  const headers = { ...DEFAULT_HEADERS, Accept: "text/html,*/*" };
  const cookieHeader = buildCookieHeader(cookie);
  if (cookieHeader) headers.Cookie = cookieHeader;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.text();
}

function parseMetaId(id = "") {
  const parts = String(id).split(":");
  return {
    imdbId: parts[0] || "",
    season: parts[1] ? Number(parts[1]) : null,
    episode: parts[2] ? Number(parts[2]) : null,
  };
}

function extractStreamsFromPayload(data, titleLabel = "CachedBox") {
  const streams = [];
  const seen = new Set();

  const pushStream = (url, quality = "HD", size = "", extraTag = "") => {
    if (!url || typeof url !== "string" || !url.startsWith("http")) return;
    if (seen.has(url)) return;
    seen.add(url);

    const sizePart = size ? ` • ${size}` : "";
    const tagPart = extraTag ? ` • ${extraTag}` : "";
    streams.push({
      name: `CachedBox\n${quality}`,
      title: `${titleLabel}\n${quality}${sizePart}${tagPart}`,
      url,
      behaviorHints: {
        bingeGroup: `cachedbox-${quality.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      },
    });
  };

  if (Array.isArray(data?.data?.list)) {
    for (const item of data.data.list) {
      const url = item?.link || item?.url || item?.stream || item?.file;
      const quality = item?.quality || item?.resolution || item?.label || "HD";
      const size = item?.size || item?.file_size || "";
      const tag = item?.is_org || item?.org ? "ORG" : "";
      pushStream(url, quality, size, tag);
    }
  }

  if (Array.isArray(data?.streams)) {
    for (const s of data.streams) {
      pushStream(s?.url, s?.name || "HD", "", "");
    }
  }

  return streams;
}

export async function fetchShowboxStreams({ type, id, cookie = "" }) {
  const { imdbId, season, episode } = parseMetaId(id);
  if (!imdbId) return [];

  try {
    // Query Showbox / FebBox API endpoints matching the Showbox scraper flow
    const queryParams = new URLSearchParams({
      imdb_id: imdbId,
      type: type === "series" ? "tv" : "movie",
    });
    if (type === "series" && season && episode) {
      queryParams.set("season", String(season));
      queryParams.set("episode", String(episode));
    }

    const searchUrl = `${SHOWBOX_BASE}/api/v1/stream?${queryParams.toString()}`;
    const data = await fetchJson(searchUrl, cookie);
    const label =
      type === "series" && season && episode
        ? `${imdbId} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`
        : imdbId;

    const streams = extractStreamsFromPayload(data, label);
    if (streams.length > 0) return streams;

    // Fallback check on FebBox share/player endpoint if primary response is empty
    const fbUrl = `${FEBBOX_BASE}/api/v1/stream?${queryParams.toString()}`;
    const fbData = await fetchJson(fbUrl, cookie);
    return extractStreamsFromPayload(fbData, label);
  } catch (err) {
    // Avoid throwing unhandled errors so cache/addon stays resilient
    try {
      const fallbackHtmlUrl = `${SHOWBOX_BASE}/index/index/search?wd=${encodeURIComponent(imdbId)}`;
      await fetchText(fallbackHtmlUrl, cookie);
    } catch {
      // Ignore secondary fallback failure
    }
    return [];
  }
}
