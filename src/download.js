import WebTorrent from 'webtorrent';
import path from 'path';
import fs from 'fs';
import { EventEmitter } from 'events';

import { notifyMediaAdded } from './jellyfin.js';

export const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || path.join(process.cwd(), 'data', 'downloads');
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
// Series get their own folder, so Jellyfin keeps them in a separate TV library ("Seriale").
export const SERIES_DIR = process.env.SERIES_DOWNLOAD_DIR || path.join(process.cwd(), 'data', 'series');
fs.mkdirSync(SERIES_DIR, { recursive: true });
export const KINDS = ['movie', 'series'];

// 'done' (info) and 'error' (infoHash, message) - used by agent jobs (agent.js)
export const downloadEvents = new EventEmitter();

const client = new WebTorrent({ utp: false });
client.on('error', (err) => console.error('webtorrent client error:', err.message));

// Finished torrents are removed from the client (no seeding); we keep their metadata here
// so they still show up in the list and their files can be served from disk.
const finished = new Map();

function toInfo(torrent) {
  const error = torrent._appError || null;
  let status = 'downloading';
  if (error) status = 'error';
  else if (torrent.done) status = 'done';
  else if (!torrent.ready) status = 'metadata';

  return {
    infoHash: torrent.infoHash,
    name: torrent.name || torrent.infoHash,
    progress: torrent.progress,
    downloaded: torrent.downloaded,
    length: torrent.length,
    downloadSpeed: torrent.downloadSpeed,
    uploadSpeed: torrent.uploadSpeed,
    numPeers: torrent.numPeers,
    kind: torrent._appKind || 'movie',
    done: torrent.done,
    status,
    error,
    files: (torrent.files || []).map((f, i) => ({ index: i, name: f.name, length: f.length })),
  };
}

function watchTorrent(torrent) {
  torrent.on('error', (err) => {
    torrent._appError = err.message;
    console.error(`torrent error [${torrent.infoHash}]:`, err.message);
    downloadEvents.emit('error', torrent.infoHash, err.message);
  });
  torrent.on('warning', (err) => {
    console.warn(`torrent warning [${torrent.infoHash}]:`, err.message);
  });
  torrent.on('done', () => {
    console.log(`torrent done [${torrent.infoHash}]:`, torrent.name);
    const name = torrent.name;
    const info = stopSeeding(torrent);
    notifyMediaAdded(name);
    downloadEvents.emit('done', info);
  });
}

function stopSeeding(torrent) {
  const info = toInfo(torrent);
  info.downloadSpeed = 0;
  info.uploadSpeed = 0;
  info.numPeers = 0;
  info.status = 'done';
  info.done = true;
  info.progress = 1;
  info.downloaded = info.length;
  const filePaths = torrent.files.map((f) => path.join(torrent.path, f.path));
  finished.set(torrent.infoHash, { info, filePaths });
  torrent.destroy({ destroyStore: false }, (err) => {
    if (err) console.error(`failed to stop seeding [${torrent.infoHash}]:`, err.message);
    else console.log(`stopped seeding [${torrent.infoHash}]`);
  });
  return info;
}

export async function addTorrent(torrentId, kind = 'movie') {
  const existing = await client.get(torrentId);
  if (existing) return toInfo(existing);
  for (const { info } of finished.values()) {
    if (typeof torrentId === 'string' && torrentId.toLowerCase().includes(info.infoHash)) return info;
  }

  return new Promise((resolve, reject) => {
    try {
      const torrent = client.add(torrentId, { path: kind === 'series' ? SERIES_DIR : DOWNLOAD_DIR });
      torrent._appKind = kind;
      watchTorrent(torrent);
      torrent.once('error', (err) => {
        torrent._appError = err.message;
        console.error('torrent add error:', err.message);
      });
      resolve(toInfo(torrent));
    } catch (err) {
      reject(err);
    }
  });
}

export function listTorrents() {
  const active = client.torrents.filter((t) => !finished.has(t.infoHash)).map(toInfo);
  return [...active, ...[...finished.values()].map((f) => f.info)];
}

export function getTorrent(infoHash) {
  return client.torrents.find((t) => t.infoHash === infoHash);
}

export async function removeTorrent(infoHash, deleteFiles) {
  const done = finished.get(infoHash);
  if (done) {
    finished.delete(infoHash);
    if (deleteFiles) {
      await Promise.all(done.filePaths.map((p) => fs.promises.rm(p, { force: true })));
    }
    return;
  }
  const torrent = getTorrent(infoHash);
  if (!torrent) return Promise.resolve();
  return new Promise((resolve, reject) => {
    torrent.destroy({ destroyStore: !!deleteFiles }, (err) => (err ? reject(err) : resolve()));
  });
}

export function streamFile(req, res, infoHash, index) {
  const done = finished.get(infoHash);
  if (done) {
    const file = done.info.files[index];
    const filePath = done.filePaths[index];
    if (!file || !filePath) return res.status(404).end('file not found');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.name)}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', file.length);
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.end());
    return stream.pipe(res);
  }

  const torrent = getTorrent(infoHash);
  if (!torrent) return res.status(404).end('torrent not found');
  const file = torrent.files[index];
  if (!file) return res.status(404).end('file not found');

  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.name)}"`);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', file.length);
  const stream = file.createReadStream();
  stream.on('error', () => res.end());
  stream.pipe(res);
}
