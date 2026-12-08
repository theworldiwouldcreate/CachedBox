export function parseSizeGB(stream) {
  const hay = [
    stream?.size,
    stream?.title,
    stream?.name,
    stream?.behaviorHints?.bingeGroup,
  ]
    .filter(Boolean)
    .join(" ");

  const gbMatch = hay.match(/(\d+(?:\.\d+)?)\s*GB/i);
  if (gbMatch) return parseFloat(gbMatch[1]);

  const mbMatch = hay.match(/(\d+(?:\.\d+)?)\s*MB/i);
  if (mbMatch) return parseFloat(mbMatch[1]) / 1024;

  const kbMatch = hay.match(/(\d+(?:\.\d+)?)\s*KB/i);
  if (kbMatch) return parseFloat(kbMatch[1]) / (1024 * 1024);

  return null;
}

export function getQualityLabel(stream) {
  const hay = [
    stream?.quality,
    stream?.name,
    stream?.title,
    stream?.url,
  ]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();

  if (/\b(ORG|ORIGINAL)\b/.test(hay)) return "ORG";
  if (/\b(4K|2160P|UHD)\b/.test(hay)) return "4K";
  if (/\b(1440P|2K|QHD)\b/.test(hay)) return "1440P";
  if (/\b(1080P|FHD)\b/.test(hay)) return "1080P";
  if (/\b(720P|HD)\b/.test(hay)) return "720P";
  if (/\b480P\b/.test(hay)) return "480P";
  if (/\b360P\b/.test(hay)) return "360P";
  return "OTHER";
}

function isHlsStream(stream) {
  const hay = [stream?.url, stream?.title, stream?.name]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  return hay.includes(".M3U8") || hay.includes("HLS");
}

function hasHdr(stream) {
  const hay = [stream?.title, stream?.name]
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  return /\b(HDR|HDR10|DOVI|DOLBY VISION|DV)\b/.test(hay);
}

function withinCap(stream, capGB) {
  const gb = parseSizeGB(stream);
  if (gb === null) return true;
  return gb <= Math.min(capGB, 10);
}

export function selectStreamsForCache(allStreams, mediaType = "movie", opts = {}) {
  if (!Array.isArray(allStreams) || allStreams.length === 0) return [];

  const maxCapGB = Math.min(Number(opts.maxCacheGB) || 5, 10);
  const episodeOrgMaxGB = Math.min(
    opts.episodeOrgMaxGB !== undefined ? Number(opts.episodeOrgMaxGB) : 3,
    maxCapGB
  );

  const valid = allStreams.filter((s) => s && s.url);
  if (valid.length === 0) return [];

  if (mediaType === "series") {
    const labels = new Set(valid.map(getQualityLabel));
    const allLowOnly =
      valid.length === 1 ||
      labels.size === 1 ||
      valid.every((s) => {
        const q = getQualityLabel(s);
        return q === "360P" || q === "480P";
      });

    if (allLowOnly) {
      return valid.filter((s) => withinCap(s, maxCapGB)).slice(0, 2);
    }

    const bySizeAsc = (a, b) => (parseSizeGB(a) ?? 999) - (parseSizeGB(b) ?? 999);

    const hls1080 = valid.find(
      (s) => getQualityLabel(s) === "1080P" && isHlsStream(s) && withinCap(s, maxCapGB)
    );
    const p1080 =
      hls1080 ||
      valid
        .filter((s) => getQualityLabel(s) === "1080P" && withinCap(s, maxCapGB))
        .sort(bySizeAsc)[0];

    const hls720 = valid.find(
      (s) => getQualityLabel(s) === "720P" && isHlsStream(s) && withinCap(s, maxCapGB)
    );
    const p720 =
      hls720 ||
      valid
        .filter((s) => getQualityLabel(s) === "720P" && withinCap(s, maxCapGB))
        .sort(bySizeAsc)[0];

    const size1080 = p1080 ? parseSizeGB(p1080) : null;

    const qualifyingOrg =
      episodeOrgMaxGB > 0
        ? valid
            .filter((s) => {
              if (getQualityLabel(s) !== "ORG") return false;
              if (!withinCap(s, episodeOrgMaxGB)) return false;
              const orgGB = parseSizeGB(s);
              if (orgGB === null) return false;
              if (size1080 !== null && orgGB > size1080) return false;
              return true;
            })
            .sort(bySizeAsc)[0]
        : null;

    // 1. If ORG <= 1080p size (and within cap), cache ONLY that ORG link
    if (qualifyingOrg) {
      return [qualifyingOrg];
    }

    // 2. Otherwise drop ORG and 360p; cache 720p and 1080p
    const picks = [];
    if (p720) picks.push(p720);
    if (p1080 && !picks.some((x) => x.url === p1080.url)) picks.push(p1080);

    if (picks.length === 0) {
      const fallback = valid.filter((s) => withinCap(s, maxCapGB)).sort(bySizeAsc)[0];
      if (fallback) picks.push(fallback);
    }

    return picks;
  }

  // Movie cache subset: under maxCapGB (default 5GB, max 10GB), no 360p
  const eligible = valid.filter(
    (s) => getQualityLabel(s) !== "360P" && withinCap(s, maxCapGB)
  );

  const scoreVisual = (a, b) => {
    const hdrDiff = Number(hasHdr(b)) - Number(hasHdr(a));
    if (hdrDiff !== 0) return hdrDiff;
    const rank = { "1440P": 4, "1080P": 3, ORG: 2, "720P": 1, "480P": 0, OTHER: 0 };
    const qDiff = (rank[getQualityLabel(b)] || 0) - (rank[getQualityLabel(a)] || 0);
    if (qDiff !== 0) return qDiff;
    return (parseSizeGB(a) ?? 999) - (parseSizeGB(b) ?? 999);
  };

  const picks = [];
  const addUnique = (s) => {
    if (s && !picks.some((existing) => existing.url === s.url)) {
      picks.push(s);
    }
  };

  const compactOrgOrRji = eligible
    .filter((s) => /\b(ORG|ORIGINAL|RJI)\b/i.test(`${s.title || ""} ${s.name || ""}`))
    .sort((a, b) => (parseSizeGB(a) ?? 999) - (parseSizeGB(b) ?? 999))[0];
  addUnique(compactOrgOrRji);

  const bestHighRes = eligible
    .filter((s) => ["1440P", "1080P"].includes(getQualityLabel(s)))
    .sort(scoreVisual)[0];
  addUnique(bestHighRes);

  const cleanHls = eligible
    .filter((s) => isHlsStream(s) && ["1080P", "720P"].includes(getQualityLabel(s)))
    .sort(scoreVisual)[0];
  addUnique(cleanHls);

  if (picks.length < 3) {
    const fallback720 = eligible.find((s) => getQualityLabel(s) === "720P");
    addUnique(fallback720);
  }

  return picks.slice(0, 4);
}
