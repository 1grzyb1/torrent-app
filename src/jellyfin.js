import path from 'path';

import { DOWNLOAD_DIR } from './download.js';

// ---- configuration (env, see docker-compose.yml) ----

const JELLYFIN_URL = (process.env.JELLYFIN_URL || 'http://127.0.0.1:8096').replace(/\/+$/, '');
const JELLYFIN_API_KEY = process.env.JELLYFIN_API_KEY || '';
// Where Jellyfin sees our downloads folder (the mount on its side), e.g. /data/movies.
const JELLYFIN_MEDIA_PATH = (process.env.JELLYFIN_MEDIA_PATH || '').replace(/\/+$/, '');
const REQUEST_TIMEOUT_MS = 10000;

const disabledReason =
  (!JELLYFIN_API_KEY && 'brak klucza API (JELLYFIN_API_KEY)') ||
  (!JELLYFIN_MEDIA_PATH && 'brak ścieżki biblioteki (JELLYFIN_MEDIA_PATH)') ||
  null;

let last = null;

async function api(method, endpoint) {
  const res = await fetch(`${JELLYFIN_URL}${endpoint}`, {
    method,
    headers: { Authorization: `MediaBrowser Token="${JELLYFIN_API_KEY}"`, Accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.status === 204 ? null : res.json().catch(() => null);
}

// Our /downloads/... path as Jellyfin sees it.
function toJellyfinPath(fullPath) {
  const rel = path.relative(path.resolve(DOWNLOAD_DIR), fullPath);
  if (!rel || rel.startsWith('..')) return null;
  return [JELLYFIN_MEDIA_PATH, ...rel.split(path.sep)].join('/');
}

async function findItemByPath(jellyfinPath) {
  // API keys act without a user; item queries need one, any administrator will do
  const users = (await api('GET', '/Users')) || [];
  const admin = users.find((u) => u.Policy?.IsAdministrator) || users[0];
  if (!admin) throw new Error('no Jellyfin user');
  const query = new URLSearchParams({
    userId: admin.Id,
    recursive: 'true',
    includeItemTypes: 'Movie,Video,Episode',
    fields: 'Path',
    enableImages: 'false',
  });
  const { Items = [] } = (await api('GET', `/Items?${query}`)) || {};
  return Items.find((i) => i.Path === jellyfinPath) || null;
}

function record(state, message) {
  last = { state, message, at: new Date().toISOString() };
  (state === 'error' ? console.warn : console.log)(`jellyfin: ${message}`);
}

// A new subtitle file next to an existing video: refresh just that item, which re-reads
// external subtitles right away (POST /Library/Media/Updated would wait LibraryMonitorDelay).
// Falls back to a library scan when Jellyfin doesn't know the video yet.
export async function notifySubtitleAdded(videoPath) {
  if (disabledReason) return 'disabled';
  try {
    const target = toJellyfinPath(videoPath);
    const item = target && (await findItemByPath(target));
    if (!item) {
      await api('POST', '/Library/Refresh');
      record('ok', `skan biblioteki (nie znaleziono ${path.basename(videoPath)})`);
      return 'scan';
    }
    const params = new URLSearchParams({
      metadataRefreshMode: 'Default',
      imageRefreshMode: 'Default',
      replaceAllMetadata: 'false',
      replaceAllImages: 'false',
    });
    await api('POST', `/Items/${item.Id}/Refresh?${params}`);
    record('ok', `odświeżono „${item.Name}”`);
    return 'refreshed';
  } catch (e) {
    record('error', `odświeżenie nie powiodło się: ${e.message}`);
    return 'error';
  }
}

// A finished download: scan the library so the new movie shows up without waiting.
export async function notifyMediaAdded(name) {
  if (disabledReason) return 'disabled';
  try {
    await api('POST', '/Library/Refresh');
    record('ok', `skan biblioteki po pobraniu „${name}”`);
    return 'scan';
  } catch (e) {
    record('error', `skan biblioteki nie powiódł się: ${e.message}`);
    return 'error';
  }
}

export function jellyfinStatus() {
  const base = { name: 'Jellyfin', url: JELLYFIN_URL };
  if (disabledReason) return { ...base, state: 'disabled', error: disabledReason };
  if (!last) return { ...base, state: 'unknown' };
  return { ...base, state: last.state, message: last.message, error: last.state === 'error' ? last.message : null, checkedAt: last.at };
}
