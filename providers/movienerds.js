// MovieNerds (movienerds.site) — Nuvio plugin scraper, ditulis 2026-12-30 dari probing feed EasyPlay.
// Pola: GET https://api.movienerds.online/api/stream?tmdbId=&type=movie|tv&lang=en[&season=&episode=]
//   header x-client-app: movienerds, x-app-key: <kunci publik di bundle JS situs>
//   -> { sources[] {name,url,rawUrl,type,quality,providerId,language,headers?} }
// Backend sama keluarga dengan cineruv (cinejoy nebula.bright67.online, erebus.cursed.st);
// url utama lewat proxy api.movienerds.online/api/stream/proxy.m3u8, rawUrl = CDN langsung.
const API = 'https://api.movienerds.online/api/stream';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

async function getStreams(tmdbId, mediaType, season, episode) {
  const type = mediaType === 'movie' ? 'movie' : 'tv';
  const q = new URLSearchParams({ tmdbId: String(tmdbId), type, lang: 'en' });
  if (type === 'tv') { q.set('season', String(season || 1)); q.set('episode', String(episode || 1)); }
  const res = await fetch(`${API}?${q}`, {
    headers: {
      'User-Agent': UA, Referer: 'https://movienerds.site/',
      'x-client-app': 'movienerds', 'x-app-key': 'mn_sec_2026_stream_auth',
    },
    signal: AbortSignal.timeout(28000),
  });
  if (!res.ok) return [];
  const data = await res.json();
  // Saring <720p dan host lemah planetaryodyssey (±1 Mbps, uji 2026-12-30).
  return (data.sources || []).filter((s) => {
    if (!s.url && !s.rawUrl) return false;
    const q = parseInt(String(s.quality || '').replace(/\D/g, ''), 10);
    if (q && q < 720) return false;
    if (String(s.rawUrl || s.url).includes('planetaryodyssey')) return false;
    return true;
  }).map((s) => ({
    name: 'MovieNerds',
    title: `MovieNerds ${s.name || s.providerId || ''} ${s.language || ''}`.trim(),
    // rawUrl (CDN langsung) diutamakan: proxy api.movienerds.online 403 dari IP rumah (uji 2026-12-30).
    url: s.rawUrl || s.url,
    quality: s.quality || '',
    headers: Object.assign({ 'User-Agent': UA }, s.headers || {}),
  }));
}

if (typeof module !== 'undefined') module.exports = { getStreams };
global.getStreams = getStreams;
