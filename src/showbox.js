import CryptoJS from "crypto-js";

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE_URL = "https://api.themoviedb.org/3";
const DEFAULT_API_BASE = "https://id-mapping-api-showbox-proxy.hf.space/api/media";

const WORKING_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
};

function resolveUiToken(rawInput = "") {
  const rawToken = String(rawInput || "").trim().replace(/^ui=/i, "");
  if (!rawToken) return "";

  if (rawToken.startsWith("eyJ")) {
    try {
      const normalized = rawToken.replace(/-/g, "+").replace(/_/g, "/");
      const parsedWords = CryptoJS.enc.Base64.parse(normalized);
      const decodedStr = parsedWords.toString(CryptoJS.enc.Utf8);
      const parsed = JSON.parse(decodedStr);
      if (parsed && parsed.encrypt_data) {
        const key = CryptoJS.enc.Utf8.parse("123d6cedf626dy54233aa1w6");
        const iv = CryptoJS.enc.Utf8.parse("wEiphTn!");
        const decrypted = CryptoJS.TripleDES.decrypt(parsed.encrypt_data, key, {
          iv,
          mode: CryptoJS.mode.CBC,
          padding: CryptoJS.pad.Pkcs7,
        });
        const decryptedText = decrypted.toString(CryptoJS.enc.Utf8);
        const decryptedJson = JSON.parse(decryptedText);
        if (decryptedJson && decryptedJson.uid) {
          return String(decryptedJson.uid);
        }
      }
    } catch {
      // Fall back to raw token
    }
  }

  return rawToken;
}

function mapTmdbItem(item, endpoint) {
  const title =
    endpoint === "tv"
      ? item.name || item.original_name
      : item.title || item.original_title;
  const dateStr = endpoint === "tv" ? item.first_air_date : item.release_date;
  const releaseYear = dateStr ? String(dateStr).slice(0, 4) : "";
  return {
    tmdbId: String(item.id),
    mediaType: endpoint === "tv" ? "series" : "movie",
    title: title || "Untitled",
    year: releaseYear,
    poster: item.poster_path
      ? `https://image.tmdb.org/t/p/w342${item.poster_path}`
      : "",
    backdrop: item.backdrop_path
      ? `https://image.tmdb.org/t/p/w780${item.backdrop_path}`
      : "",
    overview: item.overview || "",
    rating: item.vote_average ? Number(item.vote_average).toFixed(1) : "",
  };
}

export async function getTrendingTmdb(mediaType = "movie", limit = 25) {
  const endpoint = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const maxItems = Math.max(10, Math.min(Number(limit) || 25, 40));

  try {
    const [res1, res2] = await Promise.all([
      fetch(`${TMDB_BASE_URL}/trending/${endpoint}/day?api_key=${TMDB_API_KEY}&page=1`),
      fetch(`${TMDB_BASE_URL}/trending/${endpoint}/day?api_key=${TMDB_API_KEY}&page=2`),
    ]);

    const data1 = res1.ok ? await res1.json().catch(() => ({})) : {};
    const data2 = res2.ok ? await res2.json().catch(() => ({})) : {};
    const combined = [
      ...(Array.isArray(data1?.results) ? data1.results : []),
      ...(Array.isArray(data2?.results) ? data2.results : []),
    ];

    const seen = new Set();
    const out = [];
    for (const raw of combined) {
      if (!raw?.id || seen.has(raw.id)) continue;
      seen.add(raw.id);
      out.push(mapTmdbItem(raw, endpoint));
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    return [];
  }
}

export async function getTmdbTvSeasons(tmdbId) {
  const cleanId = String(tmdbId || "").replace(/^tmdb:/i, "").trim();
  if (!cleanId) return null;

  try {
    const res = await fetch(
      `${TMDB_BASE_URL}/tv/${encodeURIComponent(cleanId)}?api_key=${TMDB_API_KEY}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const rawSeasons = Array.isArray(data?.seasons) ? data.seasons : [];
    const regularSeasons = rawSeasons.filter((s) => Number(s.season_number) > 0);
    const chosen = regularSeasons.length > 0 ? regularSeasons : rawSeasons;

    return {
      tmdbId: String(data.id || cleanId),
      title: data.name || data.original_name || "Series",
      year: data.first_air_date ? String(data.first_air_date).slice(0, 4) : "",
      seasons: chosen.map((s) => ({
        seasonNumber: Number(s.season_number),
        name: s.name || `Season ${s.season_number}`,
        episodeCount: Number(s.episode_count) || 0,
      })),
    };
  } catch {
    return null;
  }
}

export async function getTmdbSeasonEpisodes(tmdbId, seasonNumber = 1) {
  const cleanId = String(tmdbId || "").replace(/^tmdb:/i, "").trim();
  const sNum = Number(seasonNumber) || 1;
  if (!cleanId) return [];

  try {
    const res = await fetch(
      `${TMDB_BASE_URL}/tv/${encodeURIComponent(cleanId)}/season/${sNum}?api_key=${TMDB_API_KEY}`
    );
    if (!res.ok) return [];
    const data = await res.json();
    const episodes = Array.isArray(data?.episodes) ? data.episodes : [];

    return episodes.map((ep) => ({
      seasonNumber: Number(ep.season_number ?? sNum),
      episodeNumber: Number(ep.episode_number),
      name: ep.name || `Episode ${ep.episode_number}`,
      airDate: ep.air_date || "",
      still: ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : "",
    }));
  } catch {
    return [];
  }
}

export async function searchTmdbByTitle(query, mediaType = "movie", year = null) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return [];

  const endpoint = mediaType === "series" || mediaType === "tv" ? "tv" : "movie";
  const params = new URLSearchParams({
    api_key: TMDB_API_KEY,
    query: cleanQuery,
    include_adult: "false",
  });
  if (year) {
    if (endpoint === "tv") params.set("first_air_date_year", String(year));
    else params.set("year", String(year));
  }

  try {
    const resp = await fetch(`${TMDB_BASE_URL}/search/${endpoint}?${params.toString()}`);
    if (!resp.ok) return [];
    const data = await resp.json();
    const results = Array.isArray(data?.results) ? data.results : [];
    return results.slice(0, 12).map((item) => mapTmdbItem(item, endpoint));
  } catch {
    return [];
  }
}

export async function resolveMediaByIdOrTitle({
  rawId = "",
  title = "",
  year = null,
  stremioType = "movie",
}) {
  const cleanTitle = String(title || "").trim();
  if (cleanTitle) {
    const hits = await searchTmdbByTitle(cleanTitle, stremioType, year);
    if (hits.length > 0) {
      return {
        tmdbId: hits[0].tmdbId,
        title: hits[0].title,
        year: hits[0].year ? parseInt(hits[0].year, 10) : null,
      };
    }
  }

  if (rawId && String(rawId).startsWith("tmdb:")) {
    const tmdbId = String(rawId).split(":")[1];
    const details = await getTMDBDetails(
      tmdbId,
      stremioType === "series" ? "tv" : "movie"
    );
    return { tmdbId, ...details };
  }

  if (rawId && String(rawId).startsWith("tt")) {
    const url = `${TMDB_BASE_URL}/find/${encodeURIComponent(
      rawId
    )}?api_key=${TMDB_API_KEY}&external_source=imdb_id`;
    try {
      const resp = await fetch(url);
      if (resp.ok) {
        const data = await resp.json();
        const endpoint = stremioType === "series" ? "tv" : "movie";
        const match =
          endpoint === "tv" ? data.tv_results?.[0] : data.movie_results?.[0];
        if (match) {
          const foundTitle = endpoint === "tv" ? match.name : match.title;
          const dateStr =
            endpoint === "tv" ? match.first_air_date : match.release_date;
          const foundYear = dateStr ? parseInt(dateStr.split("-")[0], 10) : null;
          if (foundTitle) {
            const byTitle = await searchTmdbByTitle(
              foundTitle,
              stremioType,
              foundYear
            );
            if (byTitle.length > 0) {
              return {
                tmdbId: byTitle[0].tmdbId,
                title: byTitle[0].title,
                year: byTitle[0].year ? parseInt(byTitle[0].year, 10) : foundYear,
              };
            }
          }
          return { tmdbId: String(match.id), title: foundTitle, year: foundYear };
        }
      }
    } catch {
      // Ignore
    }
  }

  return null;
}

function getQualityFromName(qualityStr) {
  if (!qualityStr) return "Unknown";
  const quality = String(qualityStr).toUpperCase();
  if (quality === "ORG" || quality === "ORIGINAL") return "Original";
  if (quality === "4K" || quality === "2160P") return "4K";
  if (quality === "1440P" || quality === "2K") return "1440p";
  if (quality === "1080P" || quality === "FHD") return "1080p";
  if (quality === "720P" || quality === "HD") return "720p";
  if (quality === "480P" || quality === "SD") return "480p";
  if (quality === "360P") return "360p";
  if (quality === "240P") return "240p";

  const match = String(qualityStr).match(/(\d{3,4})[pP]?/);
  if (match) {
    const resolution = parseInt(match[1], 10);
    if (resolution >= 2160) return "4K";
    if (resolution >= 1440) return "1440p";
    if (resolution >= 1080) return "1080p";
    if (resolution >= 720) return "720p";
    if (resolution >= 480) return "480p";
    if (resolution >= 360) return "360p";
    return "240p";
  }
  return "Unknown";
}

function formatFileSize(sizeStr) {
  if (!sizeStr) return "Unknown";
  if (
    typeof sizeStr === "string" &&
    (sizeStr.includes("GB") || sizeStr.includes("MB") || sizeStr.includes("KB"))
  ) {
    return sizeStr;
  }
  if (typeof sizeStr === "number") {
    const gb = sizeStr / (1024 * 1024 * 1024);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = sizeStr / (1024 * 1024);
    return `${mb.toFixed(2)} MB`;
  }
  return String(sizeStr);
}

async function getTMDBDetails(tmdbId, mediaType) {
  const endpoint = mediaType === "tv" ? "tv" : "movie";
  const url = `${TMDB_BASE_URL}/${endpoint}/${tmdbId}?api_key=${TMDB_API_KEY}`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const title = mediaType === "tv" ? data.name : data.title;
    const releaseDate =
      mediaType === "tv" ? data.first_air_date : data.release_date;
    const year = releaseDate ? parseInt(releaseDate.split("-")[0], 10) : null;
    return { title, year };
  } catch {
    return { title: `TMDB ID ${tmdbId}`, year: null };
  }
}

function parseQualityBlocksFromHtml(html = "") {
  const results = [];
  const parts = String(html).split(
    /<div[^>]*class=["'][^"']*file_quality[^"']*["']/i
  );
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i];
    const tagEnd = chunk.indexOf(">");
    if (tagEnd === -1) continue;
    const attrs = chunk.slice(0, tagEnd);
    const body = chunk.slice(tagEnd + 1);

    const urlMatch = attrs.match(/data-url=["']([^"']+)["']/i);
    const qualityMatch = attrs.match(/data-quality=["']([^"']+)["']/i);
    const sizeMatch = body.match(/class=["'][^"']*size[^"']*["'][^>]*>([^<]+)</i);

    const streamUrl = urlMatch ? urlMatch[1].trim() : "";
    const qualityLabel = qualityMatch ? qualityMatch[1].trim() : "";
    const sizeText = sizeMatch ? sizeMatch[1].trim() : "";

    if (streamUrl && streamUrl.startsWith("http")) {
      results.push({ streamUrl, qualityLabel, sizeText });
    }
  }
  return results;
}

async function extractFebBoxShare(
  showboxId,
  mediaType,
  seasonNum,
  episodeNum,
  uiToken
) {
  const streams = [];
  try {
    const boxType = mediaType === "tv" ? 2 : 1;
    const sharePageUrl = `https://www.febbox.com/mbp/to_share_page?box_type=${boxType}&mid=${showboxId}&json=1`;
    const shareRes = await fetch(sharePageUrl, {
      headers: WORKING_HEADERS,
    }).then((res) => res.json());
    if (!shareRes || shareRes.code !== 1 || !shareRes.data) return [];

    const shareLink = shareRes.data.share_link || shareRes.data.shareLink;
    if (!shareLink) return [];

    const shareKey = shareLink.split("/").pop();
    const listUrl = `https://www.febbox.com/file/file_share_list?share_key=${shareKey}`;
    const listRes = await fetch(listUrl, {
      headers: { ...WORKING_HEADERS, "Accept-Language": "en" },
    }).then((res) => res.json());

    if (!listRes || listRes.code !== 1 || !listRes.data?.file_list) return [];

    let fids = [];
    if (mediaType === "movie") {
      fids = listRes.data.file_list;
    } else {
      const seasonName = `season ${seasonNum}`;
      const seasonFolder = listRes.data.file_list.find(
        (f) => f.file_name && f.file_name.toLowerCase().trim() === seasonName
      );
      if (!seasonFolder) return [];

      const seasonListUrl = `https://www.febbox.com/file/file_share_list?share_key=${shareKey}&parent_id=${seasonFolder.fid}&page=1`;
      const seasonRes = await fetch(seasonListUrl, {
        headers: { ...WORKING_HEADERS, "Accept-Language": "en" },
      }).then((res) => res.json());

      if (!seasonRes || seasonRes.code !== 1 || !seasonRes.data?.file_list)
        return [];

      const seasonSlug = String(seasonNum).padStart(2, "0");
      const episodeSlug = String(episodeNum).padStart(2, "0");
      fids = seasonRes.data.file_list.filter(
        (f) =>
          f.file_name &&
          (f.file_name.toLowerCase().includes(`s${seasonSlug}e${episodeSlug}`) ||
            f.file_name.toLowerCase().includes(`s${seasonNum}e${episodeNum}`))
      );
    }

    const videoHeaders = {
      Referer: "https://www.febbox.com/",
      "User-Agent": WORKING_HEADERS["User-Agent"],
    };

    const formattedCookie = uiToken.startsWith("ui=") ? uiToken : `ui=${uiToken}`;

    for (const file of fids) {
      const qualityUrl = `https://www.febbox.com/console/video_quality_list?fid=${file.fid}&share_key=${shareKey}`;
      const qualityRes = await fetch(qualityUrl, {
        headers: {
          ...WORKING_HEADERS,
          Cookie: formattedCookie,
        },
      })
        .then((res) => res.json())
        .catch(() => null);

      if (!qualityRes || !qualityRes.html) continue;

      const parsedBlocks = parseQualityBlocksFromHtml(qualityRes.html);
      for (const block of parsedBlocks) {
        const normalizedQuality = getQualityFromName(block.qualityLabel);
        streams.push({
          name: `ShowBox FebBox [${normalizedQuality}]`,
          title: file.file_name,
          url: block.streamUrl,
          quality: normalizedQuality,
          size: block.sizeText || formatFileSize(file.file_size) || "Unknown",
          headers: videoHeaders,
          provider: "showbox",
        });
      }
    }
  } catch {
    // Ignore extraction error
  }
  return streams;
}

function processShowBoxResponse(
  data,
  mediaInfo,
  mediaType,
  seasonNum,
  episodeNum
) {
  const streams = [];
  try {
    if (!data || !data.success) return streams;
    if (!Array.isArray(data.versions) || data.versions.length === 0)
      return streams;

    let streamTitle = mediaInfo.title || "Unknown Title";
    if (mediaInfo.year) streamTitle += ` (${mediaInfo.year})`;
    if (mediaType === "tv" && seasonNum && episodeNum) {
      streamTitle = `${mediaInfo.title || "Unknown"} S${String(seasonNum).padStart(
        2,
        "0"
      )}E${String(episodeNum).padStart(2, "0")}`;
      if (mediaInfo.year) streamTitle += ` (${mediaInfo.year})`;
    }

    data.versions.forEach((version, versionIndex) => {
      const versionSize = version.size || "Unknown";
      if (Array.isArray(version.links)) {
        version.links.forEach((link) => {
          if (!link.url) return;
          const normalizedQuality = getQualityFromName(link.quality || "Unknown");
          const linkSize = link.size || versionSize;
          let streamName = "ShowBox";
          if (data.versions.length > 1) streamName += ` V${versionIndex + 1}`;
          streamName += ` ${normalizedQuality}`;
          streams.push({
            name: streamName,
            title: streamTitle,
            url: link.url,
            quality: normalizedQuality,
            size: formatFileSize(linkSize),
            provider: "showbox",
            speed: link.speed || null,
          });
        });
      }
    });
  } catch {
    // Ignore
  }
  return streams;
}

export async function getShowboxStreams(
  tmdbId,
  mediaType = "movie",
  seasonNum = null,
  episodeNum = null,
  rawUiCookie = "",
  ossGroup = null,
  knownMediaInfo = null
) {
  const uiToken = resolveUiToken(rawUiCookie);
  if (!uiToken || !tmdbId) return { streams: [], mediaInfo: knownMediaInfo };

  try {
    const mediaInfo =
      knownMediaInfo || (await getTMDBDetails(tmdbId, mediaType));
    let proxyUrl;
    if (mediaType === "tv" && seasonNum && episodeNum) {
      proxyUrl = ossGroup
        ? `${DEFAULT_API_BASE}/tv/${tmdbId}/oss=${ossGroup}/${seasonNum}/${episodeNum}?cookie=${encodeURIComponent(
            uiToken
          )}`
        : `${DEFAULT_API_BASE}/tv/${tmdbId}/${seasonNum}/${episodeNum}?cookie=${encodeURIComponent(
            uiToken
          )}`;
    } else {
      proxyUrl = `${DEFAULT_API_BASE}/movie/${tmdbId}?cookie=${encodeURIComponent(
        uiToken
      )}`;
    }

    let showboxId = null;
    let streams = [];

    try {
      const response = await fetch(proxyUrl, { headers: WORKING_HEADERS });
      if (response.ok) {
        const data = await response.json();
        streams = processShowBoxResponse(
          data,
          mediaInfo,
          mediaType,
          seasonNum,
          episodeNum
        );
        showboxId =
          data.id || data.mid || data.data?.id || data.data?.mid || null;
      }
    } catch {
      // Ignore proxy lookup error
    }

    if (showboxId) {
      const directStreams = await extractFebBoxShare(
        showboxId,
        mediaType,
        seasonNum,
        episodeNum,
        uiToken
      );
      if (directStreams.length > 0) {
        streams = streams.concat(directStreams);
      }
    }

    if (streams.length === 0) return { streams: [], mediaInfo };

    const qualityOrder = {
      Original: 6,
      "4K": 5,
      "1440p": 4,
      "1080p": 3,
      "720p": 2,
      "480p": 1,
      "360p": 0,
      "240p": -1,
      Unknown: -2,
    };
    streams.sort(
      (a, b) => (qualityOrder[b.quality] || -2) - (qualityOrder[a.quality] || -2)
    );

    return { streams, mediaInfo };
  } catch {
    return { streams: [], mediaInfo: knownMediaInfo };
  }
}

export async function checkFebboxCookieHealth(rawCookie) {
  const rawClean = String(rawCookie || "").trim().replace(/^ui=/i, "");
  const decryptedUid = resolveUiToken(rawClean);
  const candidates = [...new Set([rawClean, decryptedUid].filter(Boolean))];

  if (candidates.length === 0) {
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

  const toGB = (val) => {
    if (val === null || val === undefined) return null;
    if (typeof val === "string") {
      const m = val.match(/([\d.]+)\s*(TB|GB|MB|KB|B)?/i);
      if (!m) return null;
      const num = parseFloat(m[1]);
      const unit = (m[2] || "").toUpperCase();
      if (!Number.isFinite(num) || num < 0) return null;
      if (unit === "TB") return num * 1024;
      if (unit === "GB") return num;
      if (unit === "MB") return num / 1024;
      if (unit === "KB") return num / (1024 * 1024);
      if (unit === "B") return num / (1024 * 1024 * 1024);
      return num > 100 ? num / 1024 : num;
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n > 1024 * 1024 * 10) return n / (1024 * 1024 * 1024);
    if (n > 100) return n / 1024;
    return n;
  };

  const findQuotaInObject = (obj) => {
    if (!obj || typeof obj !== "object") return null;
    for (const [k, v] of Object.entries(obj)) {
      const key = k.toLowerCase();
      if (
        key.includes("left") ||
        key.includes("remain") ||
        key.includes("free") ||
        key.includes("flow") ||
        key.includes("traffic") ||
        key.includes("quota") ||
        key.includes("used")
      ) {
        const parsed = toGB(v);
        if (parsed !== null && parsed >= 0) {
          return { key, parsed };
        }
      }
      if (v && typeof v === "object") {
        const nested = findQuotaInObject(v);
        if (nested) return nested;
      }
    }
    return null;
  };

  try {
    const endpoints = [
      "https://www.febbox.com/console/user_cards",
      "https://www.febbox.com/console/user_info",
      "https://www.febbox.com/file/file_share_list?share_key=0gs7OIdo",
    ];

    for (const token of candidates) {
      const headers = {
        Cookie: `ui=${token}`,
        ...WORKING_HEADERS,
        Referer: "https://www.febbox.com/",
        Origin: "https://www.febbox.com",
      };

      for (const ep of endpoints) {
        const res = await fetch(ep, { headers });
        if (!res.ok) continue;
        const text = await res.text().catch(() => "");
        if (!text || text.includes("<!DOCTYPE html>")) continue;

        const json = JSON.parse(text);
        const data = json?.data ?? json?.user ?? json;
        const match = findQuotaInObject(data);

        if (match) {
          const limitGB = 10;
          const remainingGB = Number(
            Math.max(
              0,
              Math.min(
                limitGB,
                match.key.includes("used") ? limitGB - match.parsed : match.parsed
              )
            ).toFixed(2)
          );
          const usedGB = Number(Math.max(0, limitGB - remainingGB).toFixed(2));

          return {
            configured: true,
            healthy: remainingGB > 0.05,
            status: "ACTIVE",
            limitGB,
            usedGB,
            remainingGB,
            latencyMs: Date.now() - started,
          };
        }
      }
    }

    return {
      configured: true,
      healthy: true,
      status: "QUOTA_UNAVAILABLE",
      limitGB: 10,
      usedGB: 0,
      remainingGB: 0,
      latencyMs: Date.now() - started,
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
