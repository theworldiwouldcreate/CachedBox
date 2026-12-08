const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";

export async function resolveTmdbId(rawId, stremioType) {
  if (!rawId) return null;
  if (rawId.startsWith("tmdb:")) return rawId.split(":")[1];
  const url = `https://api.themoviedb.org/3/find/${encodeURIComponent(
    rawId
  )}?api_key=${TMDB_API_KEY}&external_source=imdb_id`;
  const resp = await fetch(url);
  if (!resp.ok) return null;
  const data = await resp.json();
  if (stremioType === "movie" && data.movie_results?.length) {
    return String(data.movie_results[0].id);
  }
  if (stremioType === "series" && data.tv_results?.length) {
    return String(data.tv_results[0].id);
  }
  return null;
}

// Paste your Showbox.js getStreams logic here, using `uiCookie` instead of global state
export async function getShowboxStreams(
  tmdbId,
  nuvioType,
  season = null,
  episode = null,
  uiCookie = ""
) {
  const cleanCookie = String(uiCookie || "").trim().replace(/^ui=/i, "");
  if (!tmdbId || !cleanCookie) return [];

  // Replace this placeholder with your Showbox.js getStreams(tmdbId, nuvioType, season, episode) body
  // using `cleanCookie` as the `ui` cookie header.
  void nuvioType;
  void season;
  void episode;
  return [];
}
