// MovieNerds (movienerds.site) — Nuvio plugin scraper, ditulis 2026-12-30 dari probing feed EasyPlay.
// Pola: GET https://api.movienerds.online/api/stream?tmdbId=&type=movie|tv&lang=en[&season=&episode=]
//   header x-client-app: movienerds, x-app-key: <kunci publik di bundle JS situs>
//   -> { sources[] {name,url,rawUrl,type,quality,providerId,language,headers?} }
// Backend sama keluarga dengan cineruv (cinejoy nebula.bright67.online, erebus.cursed.st);
// url utama lewat proxy api.movienerds.online/api/stream/proxy.m3u8, rawUrl = CDN langsung.
//
// Bitrate (2026-12-31): API tidak membawa bitrate/ukuran/durasi, jadi label bitrate
// diambil dari BANDWIDTH varian master playlist HLS. Playlist unik di-fetch paralel
// dengan timeout singkat; gagal/timeout/bukan master playlist = label tanpa bitrate,
// stream tetap dikembalikan.
const API = 'https://api.movienerds.online/api/stream';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const PLAYLIST_TIMEOUT_MS = 2500;

function qualityHeight(quality) {
  const m = String(quality || '').match(/(\d{3,4})\s*p/i);
  return m ? parseInt(m[1], 10) : 0;
}

function parseVariants(text) {
  const variants = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const bw = line.match(/BANDWIDTH=(\d+)/i);
    if (!bw) continue;
    const res = line.match(/RESOLUTION=\d+x(\d+)/i);
    variants.push({ bandwidth: parseInt(bw[1], 10), height: res ? parseInt(res[1], 10) : 0 });
  }
  return variants;
}

function pickVariant(variants, wantedHeight) {
  if (!variants.length) return null;
  if (wantedHeight) {
    const exact = variants.filter((v) => v.height === wantedHeight);
    if (exact.length) return exact.sort((a, b) => b.bandwidth - a.bandwidth)[0];
    const below = variants.filter((v) => v.height && v.height < wantedHeight);
    if (below.length) return below.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
  }
  return variants.slice().sort((a, b) => b.bandwidth - a.bandwidth)[0];
}

async function estimateFromSegment(text, playlistUrl, headers) {
  // Media playlist tanpa BANDWIDTH: estimasi dari ukuran satu segmen (HEAD) / durasinya.
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXTINF:') && lines[i + 1]) {
      segments.push({ duration: parseFloat(lines[i].slice(8)), url: lines[i + 1].trim() });
    }
  }
  if (!segments.length) return null;
  const seg = segments[Math.min(segments.length - 1, Math.floor(segments.length / 4))];
  if (!seg.duration) return null;
  try {
    const res = await fetch(new URL(seg.url, playlistUrl).href, {
      method: 'HEAD',
      headers: Object.assign({ 'User-Agent': UA }, headers || {}),
      signal: AbortSignal.timeout(PLAYLIST_TIMEOUT_MS),
    });
    const length = parseInt(res.headers.get('content-length') || '', 10);
    if (!res.ok || !length) return null;
    return Math.round((length * 8) / seg.duration);
  } catch (e) {
    return null;
  }
}

async function fetchPlaylistInfo(url, headers) {
  try {
    const res = await fetch(url, {
      headers: Object.assign({ 'User-Agent': UA }, headers || {}),
      signal: AbortSignal.timeout(PLAYLIST_TIMEOUT_MS),
    });
    if (!res.ok) return { variants: [], estimate: null };
    const text = await res.text();
    if (!text.startsWith('#EXTM3U')) return { variants: [], estimate: null };
    const variants = parseVariants(text);
    if (variants.length) return { variants, estimate: null };
    return { variants, estimate: await estimateFromSegment(text, url, headers) };
  } catch (e) {
    return { variants: [], estimate: null };
  }
}

function formatMbps(bandwidth) {
  return (bandwidth / 1000000).toFixed(1).replace('.', ',');
}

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
  const sources = (data.sources || []).filter((s) => {
    if (!s.url && !s.rawUrl) return false;
    const q = parseInt(String(s.quality || '').replace(/\D/g, ''), 10);
    if (q && q < 720) return false;
    if (String(s.rawUrl || s.url).includes('planetaryodyssey')) return false;
    return true;
  });

  // Satu fetch per URL playlist unik (banyak source berbagi master yang sama), paralel.
  const playlistCache = new Map();
  await Promise.all(sources.map(async (s) => {
    const url = s.rawUrl || s.url;
    const isHls = String(s.type || '').toLowerCase().includes('hls') || /\.m3u8(\?|$)/i.test(url);
    if (!isHls || playlistCache.has(url)) return;
    playlistCache.set(url, fetchPlaylistInfo(url, s.headers));
  }));
  for (const [url, promise] of playlistCache) playlistCache.set(url, await promise);

  return sources.map((s) => {
    const url = s.rawUrl || s.url;
    const wanted = qualityHeight(s.quality);
    const info = playlistCache.get(url) || { variants: [], estimate: null };
    const variant = pickVariant(info.variants, wanted);
    const bandwidth = variant ? variant.bandwidth : info.estimate;
    // Tinggi varian sering crop (802p/1008p untuk label 1080p): tampilkan label kualitas
    // bila dekat, tinggi asli bila jauh di bawah label (label upstream tidak terbukti).
    const height = variant && variant.height && wanted && variant.height < wanted * 0.7
      ? variant.height
      : wanted || (variant && variant.height) || 0;
    const bitrateLabel = bandwidth
      ? `${height ? `${height}p • ` : ''}${variant ? '' : '~'}${formatMbps(bandwidth)} Mbps`
      : '';
    const title = `MovieNerds ${s.name || s.providerId || ''} ${s.language || ''}${bitrateLabel ? ` • ${bitrateLabel}` : ''}`.trim();
    return {
      name: 'MovieNerds',
      title,
      description: bitrateLabel || undefined,
      // rawUrl (CDN langsung) diutamakan: proxy api.movienerds.online 403 dari IP rumah (uji 2026-12-30).
      url,
      quality: s.quality || '',
      bitrate: bandwidth || undefined,
      headers: Object.assign({ 'User-Agent': UA }, s.headers || {}),
    };
  });
}

if (typeof module !== 'undefined') module.exports = { getStreams };
global.getStreams = getStreams;
