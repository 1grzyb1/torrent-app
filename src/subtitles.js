import fs from 'fs/promises';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';

import { notifySubtitleAdded } from './jellyfin.js';

// ---- configuration (env, see docker-compose.yml) ----

const DEFAULT_LANGS = (process.env.SUBTITLE_LANGUAGES || 'pl,en').split(',').map((s) => s.trim()).filter(Boolean);
const YTS_SUBS_URL = (process.env.SUBS_URL_YTSSUBS || 'https://yts-subs.com').replace(/\/+$/, '');
const NAPIPROJEKT_URL = process.env.SUBS_URL_NAPIPROJEKT || 'https://napiprojekt.pl/api/api-napiprojekt3.php';
const OPENSUBTITLES_URL = (process.env.SUBS_URL_OPENSUBTITLES || 'https://api.opensubtitles.com/api/v1').replace(/\/+$/, '');
const OPENSUBTITLES_API_KEY = process.env.OPENSUBTITLES_API_KEY || '';
const OPENSUBTITLES_USERNAME = process.env.OPENSUBTITLES_USERNAME || '';
const OPENSUBTITLES_PASSWORD = process.env.OPENSUBTITLES_PASSWORD || '';
const SUBDL_URL = (process.env.SUBS_URL_SUBDL || 'https://api.subdl.com/api/v1').replace(/\/+$/, '');
const SUBDL_DL_URL = (process.env.SUBS_URL_SUBDL_DOWNLOAD || 'https://dl.subdl.com').replace(/\/+$/, '');
const SUBDL_API_KEY = process.env.SUBDL_API_KEY || '';
const REQUEST_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS) || 15000;
const DEFAULT_FPS = 23.976;

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36';
const APP_USER_AGENT = 'torrent-app v1.0';

// code -> ISO 639-2 (file suffix Jellyfin understands), English name, legacy codepage
export const LANGUAGES = {
  pl: { iso3: 'pol', name: 'Polish', label: 'polski', codepage: 'windows-1250' },
  en: { iso3: 'eng', name: 'English', label: 'angielski', codepage: 'windows-1252' },
  de: { iso3: 'ger', name: 'German', label: 'niemiecki', codepage: 'windows-1252' },
  fr: { iso3: 'fre', name: 'French', label: 'francuski', codepage: 'windows-1252' },
  es: { iso3: 'spa', name: 'Spanish', label: 'hiszpański', codepage: 'windows-1252' },
  it: { iso3: 'ita', name: 'Italian', label: 'włoski', codepage: 'windows-1252' },
  cs: { iso3: 'cze', name: 'Czech', label: 'czeski', codepage: 'windows-1250' },
  ru: { iso3: 'rus', name: 'Russian', label: 'rosyjski', codepage: 'windows-1251' },
  uk: { iso3: 'ukr', name: 'Ukrainian', label: 'ukraiński', codepage: 'windows-1251' },
};

function langByName(name) {
  const n = String(name || '').trim().toLowerCase();
  return Object.keys(LANGUAGES).find((code) => code === n || LANGUAGES[code].name.toLowerCase() === n) || null;
}

async function http(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'User-Agent': USER_AGENT, ...(options.headers || {}) },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const cloudflare = /Just a moment|challenges\.cloudflare\.com/.test(body) ? ' (blokada Cloudflare)' : '';
    throw new Error(`HTTP ${res.status}${cloudflare}`);
  }
  return res;
}

// ---- file hashes ----

async function readRange(file, start, length) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

// Napiprojekt identifies a release by the MD5 of its first 10 MB.
async function napiprojektHash(file) {
  return crypto.createHash('md5').update(await readRange(file, 0, 10 * 1024 * 1024)).digest('hex');
}

// OpenSubtitles "moviehash": size + 64-bit sums of the first and last 64 KB.
async function openSubtitlesHash(file, size) {
  const chunk = 64 * 1024;
  let hash = BigInt(size);
  for (const buf of [await readRange(file, 0, chunk), await readRange(file, Math.max(0, size - chunk), chunk)]) {
    for (let i = 0; i + 8 <= buf.length; i += 8) hash = (hash + buf.readBigUInt64LE(i)) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

// Frame rate is only needed for frame-based (MicroDVD) subtitles. Matroska stores it as
// DefaultDuration (element 0x23E383) of the video track near the start of the file.
async function detectFps(file) {
  if (path.extname(file).toLowerCase() !== '.mkv') return null;
  const buf = await readRange(file, 0, 4 * 1024 * 1024);
  const common = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
  for (let i = buf.indexOf(Buffer.from([0x23, 0xe3, 0x83])); i !== -1; i = buf.indexOf(Buffer.from([0x23, 0xe3, 0x83]), i + 3)) {
    const sizeByte = buf[i + 3];
    if (!sizeByte) continue;
    const width = Math.clz32(sizeByte) - 23;
    if (width < 1 || width > 8) continue;
    let len = sizeByte & (0xff >> width);
    for (let k = 1; k < width; k++) len = len * 256 + buf[i + 3 + k];
    if (len < 1 || len > 8) continue;
    let ns = 0;
    for (let k = 0; k < len; k++) ns = ns * 256 + buf[i + 3 + width + k];
    const fps = 1e9 / ns;
    const match = common.find((c) => Math.abs(c - fps) < 0.01);
    if (match) return match;
  }
  return null;
}

// ---- archives, encodings, formats ----

// Minimal zip reader (stored + deflate), enough for subtitle archives.
function unzip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd === -1) throw new Error('broken zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count && buf.readUInt32LE(p) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString();
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (!name.endsWith('/') && (method === 0 || method === 8)) {
      files.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : raw });
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function pickSubtitleFile(files) {
  const rank = (name) => ['.srt', '.ass', '.ssa', '.vtt', '.sub', '.txt'].indexOf(path.extname(name).toLowerCase());
  const candidates = files.filter((f) => rank(f.name) !== -1 && !/__MACOSX/.test(f.name));
  if (!candidates.length) throw new Error('no subtitle file in archive');
  return candidates.sort((a, b) => rank(a.name) - rank(b.name) || b.data.length - a.data.length)[0];
}

function decodeText(buf, lang) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder(LANGUAGES[lang]?.codepage || 'windows-1252').decode(buf);
  }
}

function detectFormat(text) {
  const head = text.slice(0, 4000);
  if (/^\s*\[Script Info\]/m.test(head)) return 'ass';
  if (/^\s*WEBVTT/.test(head)) return 'vtt';
  if (/^\s*\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/m.test(head)) return 'srt';
  if (/^\{\d+\}\{\d*\}/m.test(head)) return 'microdvd';
  if (/^\[\d+\]\[\d*\]/m.test(head)) return 'mpl2';
  if (/^\d{1,2}:\d{2}:\d{2}[:=]/m.test(head)) return 'tmplayer';
  return 'unknown';
}

function srtTime(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

function cuesToSrt(cues) {
  return cues
    .filter((c) => c.text.trim() && !/www\.napiprojekt\.pl/i.test(c.text))
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text.trim()}\n`)
    .join('\n');
}

// Polish releases often come as MicroDVD / MPL2 / TMPlayer; players handle SRT best.
function toSrt(text, format, fps) {
  const lines = text.split(/\r?\n/);
  // "|" separates lines; "{y:i}" style tags and a leading "/" (italics) are dropped
  const pipeText = (t) =>
    t
      .replace(/\{[^}]*\}/g, '')
      .split('|')
      .map((l) => l.replace(/^\//, ''))
      .join('\n');
  const cues = [];
  if (format === 'microdvd') {
    let rate = fps;
    for (const line of lines) {
      const m = line.match(/^\{(\d+)\}\{(\d*)\}(.*)$/);
      if (!m) continue;
      if (m[1] === '1' && m[2] === '1' && /^\d+(\.\d+)?$/.test(m[3].trim())) {
        rate = Number(m[3].trim());
        continue;
      }
      const start = Number(m[1]) / rate;
      cues.push({ start, end: m[2] ? Number(m[2]) / rate : start + 3, text: pipeText(m[3]) });
    }
  } else if (format === 'mpl2') {
    for (const line of lines) {
      const m = line.match(/^\[(\d+)\]\[(\d*)\](.*)$/);
      if (!m) continue;
      const start = Number(m[1]) / 10;
      cues.push({ start, end: m[2] ? Number(m[2]) / 10 : start + 3, text: pipeText(m[3]) });
    }
  } else if (format === 'tmplayer') {
    const parsed = lines
      .map((line) => line.match(/^(\d{1,2}):(\d{2}):(\d{2})[:=](.*)$/))
      .filter(Boolean)
      .map((m) => ({ start: Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]), text: pipeText(m[4]) }));
    parsed.forEach((c, i) => {
      const next = parsed[i + 1]?.start ?? c.start + 4;
      cues.push({ ...c, end: Math.min(next - 0.1, c.start + 5) });
    });
  }
  if (!cues.length) throw new Error(`could not parse ${format} subtitles`);
  return cuesToSrt(cues);
}

// ---- providers ----

const PROVIDERS = {
  Napiprojekt: {
    url: NAPIPROJEKT_URL,
    langs: ['pl', 'en'],
    async search({ movie, langs }) {
      const hash = await napiprojektHash(movie.full);
      const results = [];
      for (const lang of langs.filter((l) => this.langs.includes(l))) {
        const res = await http(NAPIPROJEKT_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            mode: '1',
            client: 'NapiProjektPython',
            client_ver: '0.1',
            downloaded_subtitles_id: hash,
            downloaded_subtitles_txt: '1',
            downloaded_subtitles_lang: lang === 'pl' ? 'PL' : 'ENG',
          }),
        });
        const xml = await res.text();
        const content = xml.match(/<content><!\[CDATA\[([\s\S]*?)\]\]><\/content>/)?.[1];
        if (!xml.includes('<status>success</status>') || !content) continue;
        const tag = (name) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] || '';
        results.push({
          lang,
          release: movie.file,
          uploader: tag('uploader'),
          date: tag('upload_date'),
          hashMatch: true,
          ref: { data: Buffer.from(content, 'base64') },
        });
      }
      return results;
    },
    async download(ref) {
      return ref.data;
    },
  },

  YifySubtitles: {
    url: YTS_SUBS_URL,
    async search({ title, year, langs }) {
      if (!title) return [];
      const res = await http(`${YTS_SUBS_URL}/search/ajax/${encodeURIComponent(title)}`, { headers: { Accept: 'application/json' } });
      const found = await res.json().catch(() => []);
      if (!Array.isArray(found) || !found.length) return [];
      // The site search is fuzzy: for short titles ("F/X") it returns only unrelated movies, so never fall back
      // to the first hit - subtitles of another movie are worse than none. Release years often differ by one.
      const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
      const sameTitle = found.filter((m) => norm(m.mov_title) === norm(title));
      const best = year
        ? sameTitle.find((m) => m.mov_year === String(year)) ||
          sameTitle.find((m) => Math.abs(Number(m.mov_year) - Number(year)) === 1)
        : sameTitle[0];
      if (!best) return [];
      const page = await (await http(`${YTS_SUBS_URL}/movie-imdb/${best.mov_imdb_code}`)).text();
      const wanted = new Set(langs.map((l) => LANGUAGES[l]?.name));
      const results = [];
      for (const [row] of page.matchAll(/<tr data-id=[\s\S]*?<\/tr>/g)) {
        const name = row.match(/class="sub-lang">([^<]*)</)?.[1]?.trim();
        if (!wanted.has(name)) continue;
        const slug = row.match(/href="\/subtitles\/([^"]+)"/)?.[1];
        if (!slug) continue;
        results.push({
          lang: langByName(name),
          release: (row.match(/subtitle<\/span>\s*([^<]*)<\/a>/)?.[1] || '').trim() || best.titleWithYear,
          uploader: row.match(/class="uploader-cell">([^<]*)</)?.[1]?.trim() || '',
          rating: Number(row.match(/class="label[^"]*">(-?\d+)</)?.[1]) || 0,
          hearingImpaired: /hearing impaired|\bHI\b/i.test(row),
          movie: best.titleWithYear,
          ref: { slug },
        });
      }
      // popular movies have hundreds of English uploads; keep the best rated per language
      const perLang = {};
      return results
        .sort((a, b) => b.rating - a.rating)
        .filter((r) => (perLang[r.lang] = (perLang[r.lang] || 0) + 1) <= 25);
    },
    async download(ref) {
      // the subtitle page carries the archive URL base64-encoded in data-link
      const page = await (await http(`${YTS_SUBS_URL}/subtitles/${ref.slug}`)).text();
      const encoded = page.match(/id="btn-download-subtitle"[^>]*data-link="([^"]+)"/)?.[1];
      if (!encoded) throw new Error('download link not found');
      return Buffer.from(await (await http(Buffer.from(encoded, 'base64').toString())).arrayBuffer());
    },
  },

  OpenSubtitles: {
    url: OPENSUBTITLES_URL,
    disabled: !OPENSUBTITLES_API_KEY && 'brak klucza API (OPENSUBTITLES_API_KEY)',
    headers() {
      return { 'Api-Key': OPENSUBTITLES_API_KEY, 'User-Agent': APP_USER_AGENT, Accept: 'application/json' };
    },
    async search({ movie, title, year, langs }) {
      const params = new URLSearchParams({ languages: langs.join(','), type: 'movie', order_by: 'download_count' });
      if (title) params.set('query', title);
      if (year) params.set('year', year);
      params.set('moviehash', await openSubtitlesHash(movie.full, movie.size));
      const res = await http(`${OPENSUBTITLES_URL}/subtitles?${params}`, { headers: this.headers() });
      const { data } = await res.json();
      return (data || [])
        .map(({ attributes: a }) => ({
          lang: LANGUAGES[a.language] ? a.language : null,
          release: a.release || a.files?.[0]?.file_name || '',
          uploader: a.uploader?.name || '',
          downloads: a.download_count,
          rating: a.ratings,
          hearingImpaired: a.hearing_impaired,
          hashMatch: a.moviehash_match,
          ref: { fileId: a.files?.[0]?.file_id },
        }))
        .filter((r) => r.lang && r.ref.fileId);
    },
    token: null,
    async login() {
      if (!OPENSUBTITLES_USERNAME || !OPENSUBTITLES_PASSWORD) return null;
      if (!this.token) {
        const res = await http(`${OPENSUBTITLES_URL}/login`, {
          method: 'POST',
          headers: { ...this.headers(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: OPENSUBTITLES_USERNAME, password: OPENSUBTITLES_PASSWORD }),
        });
        this.token = (await res.json()).token;
      }
      return this.token;
    },
    async download(ref) {
      const token = await this.login();
      const res = await http(`${OPENSUBTITLES_URL}/download`, {
        method: 'POST',
        headers: { ...this.headers(), 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ file_id: ref.fileId }),
      });
      const { link, message } = await res.json();
      if (!link) throw new Error(message || 'download refused');
      return Buffer.from(await (await http(link)).arrayBuffer());
    },
  },

  SubDL: {
    url: SUBDL_URL,
    disabled: !SUBDL_API_KEY && 'brak klucza API (SUBDL_API_KEY)',
    async search({ title, year, langs }) {
      if (!title) return [];
      const params = new URLSearchParams({
        api_key: SUBDL_API_KEY,
        film_name: title,
        type: 'movie',
        languages: langs.map((l) => l.toUpperCase()).join(','),
        subs_per_page: '30',
      });
      if (year) params.set('year', year);
      const body = await (await http(`${SUBDL_URL}/subtitles?${params}`)).json();
      if (body.status === false) throw new Error(body.error || 'search failed');
      return (body.subtitles || [])
        .map((s) => ({
          lang: langByName(s.language) || langByName(s.lang),
          release: s.release_name || s.name || '',
          uploader: s.author || '',
          hearingImpaired: Boolean(s.hi),
          ref: { url: s.url },
        }))
        .filter((r) => r.lang && r.ref.url);
    },
    async download(ref) {
      return Buffer.from(await (await http(`${SUBDL_DL_URL}${ref.url}`)).arrayBuffer());
    },
  },
};

// ---- public API ----

const results = new Map();
const RESULT_TTL_MS = 30 * 60 * 1000;
const status = new Map();

function sweep() {
  const now = Date.now();
  for (const [id, entry] of results) if (entry.expires < now) results.delete(id);
}

export function subtitleLanguages() {
  return {
    defaults: DEFAULT_LANGS,
    all: Object.entries(LANGUAGES).map(([code, l]) => ({ code, label: l.label })),
  };
}

export function getSubtitleProviderStatus() {
  return Object.entries(PROVIDERS).map(
    ([name, p]) =>
      (p.disabled && { name, url: p.url, state: 'disabled', error: p.disabled }) ||
      status.get(name) || { name, url: p.url, state: 'unknown' }
  );
}

export async function searchSubtitles(movie, { title, year, langs }) {
  sweep();
  const wanted = (langs?.length ? langs : DEFAULT_LANGS).filter((l) => LANGUAGES[l]);
  const query = { movie, title: String(title || '').trim(), year: String(year || '').trim(), langs: wanted };

  const perProvider = await Promise.all(
    Object.entries(PROVIDERS).map(async ([name, provider]) => {
      if (provider.disabled) return [];
      const started = Date.now();
      try {
        const found = await provider.search(query);
        status.set(name, { name, url: provider.url, state: found.length ? 'ok' : 'empty', count: found.length, ms: Date.now() - started, checkedAt: new Date().toISOString() });
        return found.map((r) => ({ ...r, provider: name }));
      } catch (e) {
        console.warn(`subtitle provider ${name} failed:`, e.message);
        status.set(name, { name, url: provider.url, state: 'error', error: e.message, ms: Date.now() - started, checkedAt: new Date().toISOString() });
        return [];
      }
    })
  );

  const fps = await detectFps(movie.full).catch(() => null);
  const list = perProvider.flat().map(({ ref, ...r }) => {
    const id = crypto.randomUUID();
    results.set(id, { provider: r.provider, lang: r.lang, ref, expires: Date.now() + RESULT_TTL_MS });
    return { id, ...r };
  });
  // matched-by-hash first, then preferred language order, then popularity
  list.sort(
    (a, b) =>
      Number(Boolean(b.hashMatch)) - Number(Boolean(a.hashMatch)) ||
      wanted.indexOf(a.lang) - wanted.indexOf(b.lang) ||
      (b.downloads || 0) - (a.downloads || 0) ||
      (b.rating || 0) - (a.rating || 0)
  );
  return { results: list, providers: getSubtitleProviderStatus(), detectedFps: fps, defaultFps: fps || DEFAULT_FPS };
}

export async function downloadSubtitle(movie, { resultId, fps, overwrite }) {
  const entry = results.get(resultId);
  if (!entry) throw Object.assign(new Error('wynik wygasł, wyszukaj ponownie'), { status: 404 });
  let data = await PROVIDERS[entry.provider].download(entry.ref);
  let sourceName = '';
  if (data[0] === 0x50 && data[1] === 0x4b) {
    const picked = pickSubtitleFile(unzip(data));
    data = picked.data;
    sourceName = picked.name;
  }

  let text = decodeText(data, entry.lang);
  let format = detectFormat(text);
  if (format === 'unknown') throw new Error(`nieznany format napisów${sourceName ? ` (${sourceName})` : ''}`);
  if (!['srt', 'ass', 'vtt'].includes(format)) {
    text = toSrt(text, format, Number(fps) || (await detectFps(movie.full)) || DEFAULT_FPS);
    format = 'srt';
  }

  const target = path.join(movie.dir, `${movie.base}.${LANGUAGES[entry.lang]?.iso3 || entry.lang}.${format}`);
  const exists = await fs.stat(target).then(() => true, () => false);
  if (exists && !overwrite) {
    throw Object.assign(new Error(`plik ${path.basename(target)} już istnieje`), { status: 409, file: path.basename(target) });
  }
  await fs.writeFile(target, text.replace(/\r?\n/g, '\n'), 'utf8');
  const jellyfin = await notifySubtitleAdded(movie.full);
  return { file: path.basename(target), provider: entry.provider, lang: entry.lang, format, jellyfin };
}
