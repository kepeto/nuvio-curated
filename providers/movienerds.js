// MovieNerds (movienerds.site) — Nuvio plugin scraper, ditulis 2026-12-30 dari probing feed EasyPlay.
// Pola: GET https://api.movienerds.online/api/stream?tmdbId=&type=movie|tv&lang=en[&season=&episode=]
//   header x-client-app: movienerds, x-app-key: <kunci publik di bundle JS situs>
//   -> { sources[] {name,url,rawUrl,type,quality,providerId,language,headers?} }
// Backend sama keluarga dengan cineruv (cinejoy nebula.bright67.online, erebus.cursed.st);
// url utama lewat proxy api.movienerds.online/api/stream/proxy.m3u8, rawUrl = CDN langsung.
//
// Bitrate (2026-12-31): API tidak membawa bitrate/ukuran/durasi, jadi label bitrate
// diambil dari BANDWIDTH varian master playlist HLS. Fetch playlist dibatasi source
// teratas, konkurensi terbatas, timeout singkat; gagal = label tanpa bitrate.
// Audit 2026-12-31: retry 5xx, parse 4K, timeout API 8 dtk, dedupe URL/ID file,
// urutan hasil kualitas+bitrate, timeout kompatibel sandbox tanpa AbortSignal.timeout.
const API = 'https://api.movienerds.online/api/stream';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
const API_TIMEOUT_MS = 8000;
const API_RETRY_DELAY_MS = 700;
const PLAYLIST_TIMEOUT_MS = 1800;
const PLAYLIST_FETCH_LIMIT = 8;
const PLAYLIST_CONCURRENCY = 4;
const PLAYLIST_DEADLINE_MS = 3000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// AbortSignal.timeout belum tentu ada di sandbox Nuvio/EasyPlay lama:
// pakai AbortController + setTimeout, dan tanpa keduanya fetch tetap jalan.
async function fetchWithTimeout(url, options, timeoutMs) {
  const opts = Object.assign({}, options || {});
  if (typeof AbortController === 'undefined') return fetch(url, opts);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  opts.signal = controller.signal;
  try {
    return await fetch(url, opts);
  } finally {
    clearTimeout(timer);
  }
}

function qualityHeight(quality) {
  const q = String(quality || '').trim().toLowerCase();
  if (!q) return 0;
  if (/(^|\D)4k(\D|$)|uhd|2160/.test(q)) return 2160;
  if (/(^|\D)2k(\D|$)|qhd|1440/.test(q)) return 1440;
  if (/fhd|full\s*hd|1080/.test(q)) return 1080;
  const m = q.match(/(\d{3,4})\s*p/);
  if (m) return parseInt(m[1], 10);
  if (/(^|\D)hd(\D|$)/.test(q)) return 720;
  const bare = q.match(/^(\d{3,4})$/);
  return bare ? parseInt(bare[1], 10) : 0;
}

function safeHeaders(headers) {
  const out = { 'User-Agent': UA };
  if (!headers || typeof headers !== 'object') return out;
  for (const key of Object.keys(headers)) {
    const value = headers[key];
    if (typeof value !== 'string' || !value) continue;
    // Header terlarang/berbahaya dari respons API tidak diteruskan ke player/fetch.
    if (/^(host|content-length|connection|transfer-encoding)$/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

// Kunci dedupe ID file: host+path sama, beda token/signature/expires = file sama.
function dedupeKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const keep = [];
    u.searchParams.forEach((value, key) => {
      if (/token|sign|signature|expires|expiry|auth|key|hash|policy|session/i.test(key)) return;
      keep.push(key + '=' + value);
    });
    keep.sort();
    return u.protocol + '//' + u.host.toLowerCase() + u.pathname + (keep.length ? '?' + keep.join('&') : '');
  } catch (e) {
    return String(rawUrl || '');
  }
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
  const byBitrate = (a, b) => b.bandwidth - a.bandwidth;
  if (!wantedHeight) return variants.slice().sort(byBitrate)[0];
  const exact = variants.filter((v) => v.height === wantedHeight);
  if (exact.length) return exact.sort(byBitrate)[0];
  // Crop umum: 802p/1008p untuk label 1080p. Ambil varian terdekat di bawah label;
  // bila semua di atas label, ambil yang paling rendah di atasnya, bukan tertinggi.
  const below = variants.filter((v) => v.height && v.height < wantedHeight);
  if (below.length) return below.sort((a, b) => b.height - a.height || byBitrate(a, b))[0];
  const above = variants.filter((v) => v.height && v.height > wantedHeight);
  if (above.length) return above.sort((a, b) => a.height - b.height || byBitrate(a, b))[0];
  return variants.slice().sort(byBitrate)[0];
}

async function estimateFromSegment(text, playlistUrl, headers) {
  // Media playlist tanpa BANDWIDTH: estimasi dari ukuran satu segmen / durasinya.
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('#EXTINF:') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
      segments.push({ duration: parseFloat(lines[i].slice(8)), url: lines[i + 1].trim() });
    }
  }
  if (!segments.length) return null;
  const seg = segments[Math.min(segments.length - 1, Math.floor(segments.length / 4))];
  if (!seg.duration) return null;
  const segUrl = new URL(seg.url, playlistUrl).href;
  try {
    const res = await fetchWithTimeout(segUrl, { method: 'HEAD', headers: safeHeaders(headers) }, PLAYLIST_TIMEOUT_MS);
    const length = parseInt(res.headers.get('content-length') || '', 10);
    if (res.ok && length) return Math.round((length * 8) / seg.duration);
  } catch (e) { /* lanjut ke Range di bawah */ }
  try {
    // Sebagian CDN menolak HEAD: minta 1 byte, ukuran total dari Content-Range.
    const res = await fetchWithTimeout(segUrl, {
      headers: Object.assign(safeHeaders(headers), { Range: 'bytes=0-0' }),
    }, PLAYLIST_TIMEOUT_MS);
    const range = res.headers.get('content-range') || '';
    const total = parseInt((range.match(/\/(\d+)\s*$/) || [])[1] || '', 10);
    if (total) return Math.round((total * 8) / seg.duration);
  } catch (e) { /* estimasi gagal, label tanpa bitrate */ }
  return null;
}

async function fetchPlaylistInfo(url, headers) {
  try {
    const res = await fetchWithTimeout(url, { headers: safeHeaders(headers) }, PLAYLIST_TIMEOUT_MS);
    if (!res.ok) return { variants: [], estimate: null };
    const text = await res.text();
    if (!text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) return { variants: [], estimate: null };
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

async function fetchApi(url) {
  // Backend intermiten 521: retry sekali untuk 5xx/error jaringan, jeda singkat.
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(API_RETRY_DELAY_MS);
    try {
      const res = await fetchWithTimeout(url, {
        headers: {
          'User-Agent': UA, Referer: 'https://movienerds.site/',
          'x-client-app': 'movienerds', 'x-app-key': 'mn_sec_2026_stream_auth',
        },
      }, API_TIMEOUT_MS);
      if (res.ok) return await res.json();
      if (res.status < 500) return null;
      lastError = new Error('API ' + res.status);
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) return null;
  return null;
}

async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    if (!tmdbId) return [];
    const type = mediaType === 'movie' ? 'movie' : 'tv';
    const q = new URLSearchParams({ tmdbId: String(tmdbId), type, lang: 'en' });
    if (type === 'tv') { q.set('season', String(season || 1)); q.set('episode', String(episode || 1)); }
    const data = await fetchApi(API + '?' + q);
    const rawSources = data && Array.isArray(data.sources) ? data.sources : [];

    // Saring <720p dan host lemah planetaryodyssey (±1 Mbps, uji 2026-12-30),
    // lalu dedupe ID file: simpan entri kualitas tertinggi per file.
    const byFile = new Map();
    for (const s of rawSources) {
      const url = s && (s.rawUrl || s.url);
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const height = qualityHeight(s.quality);
      if (height && height < 720) continue;
      if (url.includes('planetaryodyssey')) continue;
      const key = dedupeKey(url);
      const prev = byFile.get(key);
      if (!prev || height > qualityHeight(prev.quality)) byFile.set(key, s);
    }
    const sources = Array.from(byFile.values())
      .sort((a, b) => qualityHeight(b.quality) - qualityHeight(a.quality));

    // Fetch playlist hanya source teratas, URL unik, konkurensi terbatas.
    const playlistJobs = [];
    const seenPlaylist = new Set();
    for (const s of sources) {
      if (playlistJobs.length >= PLAYLIST_FETCH_LIMIT) break;
      const url = s.rawUrl || s.url;
      const isHls = String(s.type || '').toLowerCase().includes('hls') || /\.m3u8(\?|$)/i.test(url);
      if (!isHls || seenPlaylist.has(url)) continue;
      seenPlaylist.add(url);
      playlistJobs.push({ url, headers: s.headers });
    }
    const playlistCache = new Map();
    let nextJob = 0;
    async function worker() {
      while (nextJob < playlistJobs.length) {
        const job = playlistJobs[nextJob++];
        playlistCache.set(job.url, await fetchPlaylistInfo(job.url, job.headers));
      }
    }
    // Deadline fase playlist: label bitrate tidak boleh menahan scrape;
    // job yang belum selesai dianggap tanpa bitrate.
    await Promise.race([
      Promise.all(Array.from(
        { length: Math.min(PLAYLIST_CONCURRENCY, playlistJobs.length) },
        () => worker(),
      )),
      sleep(PLAYLIST_DEADLINE_MS),
    ]);

    const streams = sources.map((s) => {
      const url = s.rawUrl || s.url;
      const wanted = qualityHeight(s.quality);
      const info = playlistCache.get(url) || { variants: [], estimate: null };
      const variant = pickVariant(info.variants, wanted);
      const bandwidth = variant ? variant.bandwidth : info.estimate;
      // Tinggi varian sering crop (802p/1008p untuk label 1080p): tampilkan label
      // kualitas bila dekat, tinggi asli bila jauh di bawah label.
      const height = variant && variant.height && wanted && variant.height < wanted * 0.7
        ? variant.height
        : wanted || (variant && variant.height) || 0;
      const bitrateLabel = bandwidth
        ? (height ? height + 'p • ' : '') + (variant ? '' : '~') + formatMbps(bandwidth) + ' Mbps'
        : '';
      const title = ('MovieNerds ' + (s.name || s.providerId || '') + ' ' + (s.language || '')
        + (bitrateLabel ? ' • ' + bitrateLabel : '')).replace(/\s+/g, ' ').trim();
      return {
        name: 'MovieNerds',
        title,
        description: bitrateLabel || undefined,
        // rawUrl (CDN langsung) diutamakan: proxy api.movienerds.online 403 dari IP rumah.
        url,
        quality: s.quality || '',
        bitrate: bandwidth || undefined,
        headers: safeHeaders(s.headers),
        _height: height,
        _bitrate: bandwidth || 0,
      };
    });

    // Urut: kualitas tertinggi dulu, di dalamnya bitrate tertinggi;
    // tanpa bitrate terukur (playlist mati/tak ter-fetch) turun ke bawah tier-nya.
    streams.sort((a, b) => b._height - a._height || b._bitrate - a._bitrate);
    for (const stream of streams) { delete stream._height; delete stream._bitrate; }
    return streams;
  } catch (e) {
    return [];
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams };
if (typeof globalThis !== 'undefined') globalThis.getStreams = getStreams;
