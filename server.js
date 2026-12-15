import express from 'express';
import cookieSession from 'cookie-session';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

import { hasCredentials, setupCredentials, verifyCredentials } from './src/auth.js';
import { searchTorrents, resolveMagnet, listProviders, getProviderStatus } from './src/search.js';
import { addTorrent, listTorrents, removeTorrent, streamFile, KINDS } from './src/download.js';
import { listMovies, resolveMovie } from './src/movies.js';
import { searchSubtitles, downloadSubtitle, subtitleLanguages, getSubtitleProviderStatus } from './src/subtitles.js';
import { jellyfinStatus } from './src/jellyfin.js';
import {
  listJobs, getJob, createJob, confirmJob, cancelJob, dismissJob, agentStatus,
  runnerNext, runnerLog, runnerFinished, handleMcp,
} from './src/agent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS_DIR = path.join(__dirname, 'views');
const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
// Shared secret of our Jellyfin fork (TORRENT_AGENT_TOKEN there); empty = token access off.
const AGENT_TOKEN = process.env.AGENT_TOKEN || '';

const app = express();
app.disable('x-powered-by');
// may run behind nginx on the same host (e.g. example.com/torrent/)
app.set('trust proxy', 'loopback');
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    originAgentCluster: false,
    strictTransportSecurity: false,
  })
);
app.use(express.json());
app.use(
  cookieSession({
    name: 'torrent-app.sid',
    keys: [SESSION_SECRET],
    maxAge: 1000 * 60 * 60 * 12,
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
  })
);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
});

// Jellyfin (TorrentSearchController) calls the API with "Authorization: Bearer <AGENT_TOKEN>" instead of a session.
function hasAgentToken(req) {
  if (!AGENT_TOKEN) return false;
  const given = Buffer.from((req.get('authorization') || '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(AGENT_TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function requireAuth(req, res, next) {
  if (req.session?.authenticated || hasAgentToken(req)) return next();
  return res.status(401).json({ error: 'unauthenticated' });
}

// ---- auth / setup pages ----
// Redirects and asset URLs are relative so the app works both at / and under /torrent/.

app.get('/setup.html', async (req, res) => {
  if (await hasCredentials()) return res.redirect('login.html');
  res.sendFile(path.join(VIEWS_DIR, 'setup.html'));
});

app.get('/login.html', async (req, res) => {
  if (!(await hasCredentials())) return res.redirect('setup.html');
  if (req.session?.authenticated) return res.redirect('./');
  res.sendFile(path.join(VIEWS_DIR, 'login.html'));
});

app.get('/', async (req, res) => {
  if (!(await hasCredentials())) return res.redirect('setup.html');
  if (!req.session?.authenticated) return res.redirect('login.html');
  res.sendFile(path.join(VIEWS_DIR, 'index.html'));
});

app.use('/assets', express.static(path.join(__dirname, 'public', 'assets')));

// ---- auth API ----

app.get('/api/setup-status', async (req, res) => {
  res.json({ needsSetup: !(await hasCredentials()) });
});

app.post('/api/setup', authLimiter, async (req, res) => {
  if (await hasCredentials()) return res.status(409).json({ error: 'already configured' });
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    return res.status(400).json({ error: 'username and password required' });
  }
  await setupCredentials(username.trim(), password);
  req.session.authenticated = true;
  req.session.username = username.trim();
  res.json({ ok: true });
});

app.post('/api/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  const ok = typeof username === 'string' && typeof password === 'string' && (await verifyCredentials(username, password));
  if (!ok) return res.status(401).json({ error: 'invalid credentials' });
  req.session.authenticated = true;
  req.session.username = username;
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  req.session = null;
  res.json({ ok: true });
});

// ---- protected API ----

app.get('/api/providers', requireAuth, (req, res) => {
  res.json(listProviders());
});

app.get('/api/providers/status', requireAuth, async (req, res) => {
  res.json(await getProviderStatus(req.query.refresh === '1'));
});

app.get('/api/search', requireAuth, async (req, res) => {
  const { query, providers, limit, kind } = req.query;
  if (!query || typeof query !== 'string') return res.status(400).json({ error: 'query required' });
  try {
    const results = await searchTorrents(query, providers, Math.min(Number(limit) || 20, 50), KINDS.includes(kind) ? kind : null);
    res.json(results);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/magnet/:id', requireAuth, async (req, res) => {
  try {
    const magnet = await resolveMagnet(req.params.id);
    res.json({ magnet });
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

app.post('/api/downloads', requireAuth, async (req, res) => {
  const { magnet, kind = 'movie' } = req.body || {};
  if (!magnet || typeof magnet !== 'string') return res.status(400).json({ error: 'magnet required' });
  if (!KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of: ${KINDS.join(', ')}` });
  try {
    const info = await addTorrent(magnet, kind);
    res.json(info);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/downloads', requireAuth, (req, res) => {
  res.json(listTorrents());
});

app.delete('/api/downloads/:infoHash', requireAuth, async (req, res) => {
  try {
    await removeTorrent(req.params.infoHash, req.query.deleteFiles === 'true');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/downloads/:infoHash/files/:index', requireAuth, (req, res) => {
  streamFile(req, res, req.params.infoHash, Number(req.params.index));
});

// ---- movies on disk & subtitles ----

app.get('/api/movies', requireAuth, async (req, res) => {
  try {
    res.json(await listMovies());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/subtitles/languages', requireAuth, (req, res) => {
  res.json(subtitleLanguages());
});

app.get('/api/subtitles/status', requireAuth, (req, res) => {
  res.json(getSubtitleProviderStatus());
});

app.get('/api/jellyfin/status', requireAuth, (req, res) => {
  res.json(jellyfinStatus());
});

app.post('/api/movies/:id/subtitles/search', requireAuth, async (req, res) => {
  try {
    const movie = await resolveMovie(req.params.id);
    const { title, year, langs } = req.body || {};
    res.json(await searchSubtitles(movie, { title, year, langs: Array.isArray(langs) ? langs : [] }));
  } catch (e) {
    res.status(e.message === 'movie not found' ? 404 : 500).json({ error: e.message });
  }
});

app.post('/api/movies/:id/subtitles', requireAuth, async (req, res) => {
  try {
    const movie = await resolveMovie(req.params.id);
    const { resultId, fps, overwrite } = req.body || {};
    res.json(await downloadSubtitle(movie, { resultId, fps, overwrite: overwrite === true }));
  } catch (e) {
    res.status(e.status || (e.message === 'movie not found' ? 404 : 500)).json({ error: e.message, file: e.file });
  }
});

// ---- Claude agent jobs (see src/agent.js) ----

function jobError(res, e) {
  res.status(e.status || 500).json({ error: e.message });
}

app.get('/api/agent/status', requireAuth, (req, res) => {
  res.json(agentStatus());
});

app.get('/api/agent/jobs', requireAuth, (req, res) => {
  res.json(listJobs());
});

app.post('/api/agent/jobs', requireAuth, (req, res) => {
  try {
    res.json(createJob(req.body?.query, req.body?.kind));
  } catch (e) {
    jobError(res, e);
  }
});

app.get('/api/agent/jobs/:id', requireAuth, (req, res) => {
  const job = getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Nie ma takiego zadania.' });
  res.json(job);
});

app.post('/api/agent/jobs/:id/confirm', requireAuth, (req, res) => {
  try {
    res.json(confirmJob(req.params.id, req.body?.candidateId));
  } catch (e) {
    jobError(res, e);
  }
});

app.post('/api/agent/jobs/:id/cancel', requireAuth, async (req, res) => {
  try {
    res.json(await cancelJob(req.params.id));
  } catch (e) {
    jobError(res, e);
  }
});

app.post('/api/agent/jobs/:id/dismiss', requireAuth, (req, res) => {
  try {
    res.json(dismissJob(req.params.id));
  } catch (e) {
    jobError(res, e);
  }
});

// agent-runner.py on the host; AGENT_TOKEN only (no browser sessions)
function requireAgentToken(req, res, next) {
  if (hasAgentToken(req)) return next();
  return res.status(401).json({ error: 'unauthenticated' });
}

app.get('/api/agent/runner/next', requireAgentToken, runnerNext);

app.post('/api/agent/runner/jobs/:id/log', requireAgentToken, (req, res) => {
  res.json(runnerLog(req.params.id, req.body?.lines));
});

app.post('/api/agent/runner/jobs/:id/finished', requireAgentToken, (req, res) => {
  runnerFinished(req.params.id, req.body || {});
  res.json({ ok: true });
});

// MCP server the agent talks to; each job has its own token (handleMcp checks it)
app.all('/mcp/:jobId', handleMcp);

app.listen(PORT, () => {
  console.log(`torrent-app listening on http://localhost:${PORT}`);
});
