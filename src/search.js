import { createRequire } from 'module';
import { randomUUID } from 'crypto';

const require = createRequire(import.meta.url);

const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
  Accept: 'application/json,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

// ---- configuration (env, see docker-compose.yml) ----

const DEFAULT_PROVIDERS = 'ThePirateBay,TorrentsCsv,Yts,1337x,Eztv,TorrentProject,LimeTorrents';

// Base URLs of providers we query directly. Scraper providers (torrent-search-api)
// keep their built-in baseUrl unless PROVIDER_URL_<NAME> is set.
const DEFAULT_URLS = {
  ThePirateBay: 'https://apibay.org',
  TorrentsCsv: 'https://torrents-csv.com',
  Yts: 'https://movies-api.accel.li/api/v2',
};

const PROVIDERS = (process.env.PROVIDERS || DEFAULT_PROVIDERS)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const REQUEST_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS) || 15000;
const STATUS_PROBE_QUERY = process.env.STATUS_PROBE_QUERY || 'matrix';
const STATUS_TTL_MS = 5 * 60 * 1000;

function urlOverride(name) {
  return process.env[`PROVIDER_URL_${name.toUpperCase()}`] || null;
}

function providerUrl(name) {
  return (urlOverride(name) || DEFAULT_URLS[name] || '').replace(/\/+$/, '');
}

const cache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

let httpRequest;
let torrentSearchApi;

function withHeaders(options) {
  if (typeof options === 'string') options = { url: options };
  return {
    ...options,
    headers: { ...DEFAULT_HEADERS, ...(options.headers || {}) },
    gzip: options.gzip ?? true,
    timeout: options.timeout ?? REQUEST_TIMEOUT_MS,
  };
}

function patchRequestHeaders() {
  const requestPath = require.resolve('request');
  const original = require(requestPath);
  require.cache[requestPath].exports = Object.assign(
    (options, callback) => original(withHeaders(options), callback),
    original
  );
}

function getHttpRequest() {
  if (!httpRequest) {
    patchRequestHeaders();
    httpRequest = require('util').promisify(require('request'));
  }
  return httpRequest;
}

function getTorrentSearchApi() {
  if (!torrentSearchApi) {
    getHttpRequest();
    torrentSearchApi = require('torrent-search-api');
    configureApiProviders(torrentSearchApi);
  }
  return torrentSearchApi;
}

function configureApiProviders(api) {
  api.disableAllProviders();
  for (const name of PROVIDERS.filter((n) => !FETCH_PROVIDERS[n])) {
    try {
      api.enableProvider(name);
      const url = urlOverride(name);
      if (url) api.overrideConfig(name, { baseUrl: url.replace(/\/+$/, '') });
    } catch {
      console.warn(`unknown provider in PROVIDERS: ${name}`);
    }
  }
}

async function getJson(url) {
  const response = await getHttpRequest()({ url, json: true });
  if (response?.statusCode >= 400) throw new Error(`HTTP ${response.statusCode}`);
  if (typeof response?.body !== 'object') throw new Error('response is not JSON');
  return response.body;
}

function humanizeSize(bytes) {
  const n = Number(bytes);
  if (!n || n < 1000) return `${n || 0} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let value = n;
  let u = -1;
  do {
    value /= 1000;
    u += 1;
  } while (value >= 1000 && u < units.length - 1);
  return `${value.toFixed(1)} ${units[u]}`;
}

function formatMagnet(infoHash, name) {
  const trackers = [
    'udp://tracker.opentrackr.org:1337',
    'udp://tracker.openbittorrent.com:6969/announce',
    'udp://open.stealth.si:80/announce',
  ];
  const tr = trackers.map((t) => `tr=${encodeURIComponent(t)}`).join('&');
  return `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(name)}&${tr}`;
}

async function searchThePirateBay(query, limit) {
  const body = await getJson(`${providerUrl('ThePirateBay')}/q.php?q=${encodeURIComponent(query)}&cat=`);
  if (!Array.isArray(body) || (body.length === 1 && body[0]?.id === '0')) return [];
  return body.slice(0, limit).map((r) => ({
    provider: 'ThePirateBay',
    id: r.id,
    title: r.name,
    time: new Date(Number(r.added) * 1000).toUTCString(),
    seeds: Number(r.seeders) || 0,
    peers: Number(r.leechers) || 0,
    size: humanizeSize(r.size),
    magnet: formatMagnet(r.info_hash, r.name),
  }));
}

async function searchYts(query, limit) {
  const data = await getJson(
    `${providerUrl('Yts')}/list_movies.json?query_term=${encodeURIComponent(query)}&sort=seeds&order=desc&limit=${limit}`
  );
  if (data?.status_message?.includes('NOTICE')) console.warn(`Yts: ${data.status_message}`);
  const movies = data?.data?.movies;
  if (!movies?.length) return [];
  const results = [];
  for (const movie of movies) {
    for (const t of movie.torrents || []) {
      results.push({
        provider: 'Yts',
        title: `${movie.title} ${t.quality}`,
        time: t.date_uploaded,
        seeds: Number(t.seeds) || 0,
        peers: Number(t.peers) || 0,
        size: t.size,
        link: t.url,
        desc: movie.url,
        magnet: t.hash ? formatMagnet(t.hash, `${movie.title_long || movie.title} [${t.quality}]`) : undefined,
      });
    }
  }
  return results.slice(0, limit);
}

async function searchTorrentsCsv(query, limit) {
  const body = await getJson(`${providerUrl('TorrentsCsv')}/service/search?q=${encodeURIComponent(query)}&size=${limit}`);
  const torrents = body?.torrents;
  if (!Array.isArray(torrents)) return [];
  return torrents.slice(0, limit).map((r) => ({
    provider: 'TorrentsCsv',
    id: r.id,
    title: r.name,
    time: new Date(Number(r.created_unix) * 1000).toUTCString(),
    seeds: Number(r.seeders) || 0,
    peers: Number(r.leechers) || 0,
    size: humanizeSize(r.size_bytes),
    magnet: formatMagnet(r.infohash, r.name),
  }));
}

const FETCH_PROVIDERS = {
  ThePirateBay: searchThePirateBay,
  TorrentsCsv: searchTorrentsCsv,
  Yts: searchYts,
};

async function searchProvider(name, query, limit) {
  if (FETCH_PROVIDERS[name]) return FETCH_PROVIDERS[name](query, limit);
  const api = getTorrentSearchApi();
  if (!api.isProviderActive(name)) throw new Error('unknown provider');
  return (await api.search([name], query, 'All', limit)) || [];
}

// ---- provider status ----

const status = new Map();
let probeInFlight = null;
let lastProbeAt = 0;

function displayUrl(name) {
  if (FETCH_PROVIDERS[name]) return providerUrl(name);
  try {
    return getTorrentSearchApi().getProvider(name, false)?.baseUrl || '';
  } catch {
    return '';
  }
}

function recordStatus(name, { count, ms, error }) {
  status.set(name, {
    name,
    url: displayUrl(name),
    state: error ? 'error' : count ? 'ok' : 'empty',
    count: count || 0,
    ms,
    error: error || null,
    checkedAt: new Date().toISOString(),
  });
}

// Scraper errors carry the whole response page ("403 - <html>..."), keep it readable.
function shortError(e) {
  const message = e?.message || String(e);
  const cloudflare = /Just a moment|challenges\.cloudflare\.com/.test(message) ? ' (blokada Cloudflare)' : '';
  const code = message.match(/^(?:HTTP )?(\d{3})\b/);
  if (code) return `HTTP ${code[1]}${cloudflare}`;
  return message.length > 160 ? `${message.slice(0, 160)}…` : message;
}

// Runs a search against the provider, records how it went, never throws.
async function timedSearch(name, query, limit) {
  const started = Date.now();
  try {
    const results = await searchProvider(name, query, limit);
    recordStatus(name, { count: results.length, ms: Date.now() - started });
    return results;
  } catch (e) {
    const error = shortError(e);
    console.warn(`search provider ${name} failed:`, error);
    recordStatus(name, { ms: Date.now() - started, error });
    return [];
  }
}

export async function getProviderStatus(force = false) {
  const stale = Date.now() - lastProbeAt > STATUS_TTL_MS;
  if ((force || stale) && !probeInFlight) {
    probeInFlight = Promise.all(PROVIDERS.map((name) => timedSearch(name, STATUS_PROBE_QUERY, 5))).finally(() => {
      lastProbeAt = Date.now();
      probeInFlight = null;
    });
  }
  if (probeInFlight && (force || status.size === 0)) await probeInFlight;
  return PROVIDERS.map((name) => status.get(name) || { name, url: displayUrl(name), state: 'unknown' });
}

// ---- search ----

function sweepCache() {
  const now = Date.now();
  for (const [id, entry] of cache) {
    if (entry.expires < now) cache.delete(id);
  }
}

function toClientResult(torrent) {
  const id = randomUUID();
  cache.set(id, { torrent, expires: Date.now() + CACHE_TTL_MS });
  return {
    id,
    title: torrent.title,
    provider: torrent.provider,
    size: torrent.size,
    seeds: torrent.seeds,
    peers: torrent.peers,
    time: torrent.time,
    desc: torrent.desc,
  };
}

export function listProviders() {
  return PROVIDERS;
}

// Sources that only carry one kind; skipped when searching for the other one.
const KIND_ONLY = { Yts: 'movie', Eztv: 'series' };

export async function searchTorrents(query, providersCsv, limit, kind = null) {
  const limitN = Math.min(Number(limit) || 20, 50);
  const requested = (
    providersCsv ? providersCsv.split(',').map((s) => s.trim()).filter((name) => PROVIDERS.includes(name)) : PROVIDERS
  ).filter((name) => !kind || !KIND_ONLY[name] || KIND_ONLY[name] === kind);

  sweepCache();

  const results = (await Promise.all(requested.map((name) => timedSearch(name, query, limitN)))).flat();

  return results
    .sort((a, b) => (Number(b.seeds) || 0) - (Number(a.seeds) || 0))
    .slice(0, limitN)
    .map(toClientResult);
}

// Keeps a result alive longer (an agent proposed it and the user may confirm much later).
// Returns the result as the client saw it, or null when the id is unknown or expired.
export function pinResult(id, ttlMs = 24 * 60 * 60 * 1000) {
  const entry = cache.get(id);
  if (!entry || entry.expires < Date.now()) return null;
  entry.expires = Math.max(entry.expires, Date.now() + ttlMs);
  const { title, provider, size, seeds, peers } = entry.torrent;
  return { id, title, provider, size, seeds, peers };
}

export async function resolveMagnet(id) {
  const entry = cache.get(id);
  if (!entry) throw new Error('result expired, search again');
  if (entry.torrent.magnet) return entry.torrent.magnet;
  return getTorrentSearchApi().getMagnet(entry.torrent);
}
