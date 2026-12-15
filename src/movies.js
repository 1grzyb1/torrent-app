import fs from 'fs/promises';
import path from 'path';

import { DOWNLOAD_DIR } from './download.js';

const ROOT = path.resolve(DOWNLOAD_DIR);
const VIDEO_EXT = new Set(['.mkv', '.mp4', '.avi', '.m4v', '.mov', '.wmv', '.ts']);
const SUB_EXT = new Set(['.srt', '.ass', '.ssa', '.sub', '.vtt']);
// featurettes, trailers and samples are small; real movies are well above this
const MIN_VIDEO_BYTES = 200 * 1024 * 1024;
const SKIP_DIRS = /^(samples?|featurettes|extras|trailers?|behind the scenes|deleted scenes|other)$/i;
const MAX_DEPTH = 4;

const LANG_HINTS = [
  ['pl', /(^|[._\-\s])(pol|pl|polish|polski)([._\-\s]|$)/i],
  ['en', /(^|[._\-\s])(eng|en|english)([._\-\s]|$)/i],
  ['de', /(^|[._\-\s])(ger|deu|de|german)([._\-\s]|$)/i],
  ['fr', /(^|[._\-\s])(fre|fra|fr|french)([._\-\s]|$)/i],
  ['es', /(^|[._\-\s])(spa|es|spanish)([._\-\s]|$)/i],
];

function toId(relPath) {
  return Buffer.from(relPath).toString('base64url');
}

function guessLang(fileName) {
  const stem = fileName.replace(/\.[^.]+$/, '');
  return LANG_HINTS.find(([, re]) => re.test(stem))?.[0] || null;
}

// "Good.Time.2017.repack.BluRay.1080p..." -> { title: 'Good Time', year: '2017' }
export function parseTitle(name) {
  const clean = name
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/[._]/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const yearMatch = clean.match(/^(.+?)[\s(]+((?:19|20)\d{2})(?:\)|\s|$)/);
  if (yearMatch) return { title: yearMatch[1].replace(/[\s(-]+$/, '').trim(), year: yearMatch[2] };
  const title = clean.split(/\s(?:2160p|1080p|720p|480p|bluray|brrip|bdrip|web|webrip|hdrip|dvdrip|x264|x265|hevc)\b/i)[0];
  return { title: title.replace(/[\s(-]+$/, '').trim(), year: '' };
}

async function subtitlesNear(dir, videoBase) {
  const found = [];
  const scan = async (d, prefix) => {
    let entries = [];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isFile() && SUB_EXT.has(path.extname(e.name).toLowerCase())) {
        const rest = e.name.startsWith(videoBase) ? e.name.slice(videoBase.length) : e.name;
        found.push({ file: prefix + e.name, lang: guessLang(rest) });
      } else if (e.isDirectory() && /^subs?$/i.test(e.name) && !prefix) {
        await scan(path.join(d, e.name), `${e.name}/`);
      }
    }
  };
  await scan(dir, '');
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

async function walk(dir, depth, out) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < MAX_DEPTH && !SKIP_DIRS.test(e.name)) await walk(full, depth + 1, out);
    } else if (e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
      const stat = await fs.stat(full).catch(() => null);
      if (stat && stat.size >= MIN_VIDEO_BYTES) out.push({ full, stat });
    }
  }
}

export async function listMovies() {
  const videos = [];
  await walk(ROOT, 0, videos);
  const movies = await Promise.all(
    videos.map(async ({ full, stat }) => {
      const rel = path.relative(ROOT, full);
      const topDir = rel.includes(path.sep) ? rel.split(path.sep)[0] : null;
      const file = path.basename(full);
      const videoBase = file.replace(/\.[^.]+$/, '');
      const fromFile = parseTitle(file);
      const fromDir = topDir ? parseTitle(topDir) : fromFile;
      return {
        id: toId(rel),
        name: topDir || videoBase,
        file: rel,
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        subtitles: await subtitlesNear(path.dirname(full), videoBase),
        // the file name usually carries the year even when the folder doesn't ("deathatafuneral")
        query: fromFile.year || !fromDir.year ? fromFile : fromDir,
      };
    })
  );
  return movies.sort((a, b) => b.mtime.localeCompare(a.mtime));
}

// Resolves a movie id back to its video file, refusing anything outside the downloads dir.
export async function resolveMovie(id) {
  const rel = Buffer.from(String(id), 'base64url').toString();
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT + path.sep) || !VIDEO_EXT.has(path.extname(full).toLowerCase())) {
    throw new Error('movie not found');
  }
  const stat = await fs.stat(full).catch(() => null);
  if (!stat?.isFile()) throw new Error('movie not found');
  const file = path.basename(full);
  return { full, dir: path.dirname(full), file, base: file.replace(/\.[^.]+$/, ''), size: stat.size };
}
