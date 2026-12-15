// Agent jobs: "find and download this film" handled by Claude Code on the home PC.
//
//   UI (Jellyfin fork) --REST--> torrent-app (this file) <--long poll-- agent-runner.py (host) --spawns--> claude -p
//                                       ^                                                                   |
//                                       +--------------------- MCP over HTTP (/mcp/:jobId) -----------------+
//
// A job goes through three Claude runs (phases), each a resumed session of the same conversation:
//   search    -> agent searches with the "pobieranie" skill and proposes candidates (tool `zaproponuj`)
//   (the user confirms one in the UI)
//   download  -> agent starts the download (tool `pobieranie_rozpoczete`)
//   (torrent-app waits for the torrent, then for Jellyfin to index it)
//   subtitles -> agent fetches English and Polish subtitles, synced to the file (tool `zakoncz`)
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { pinResult } from './search.js';
import { listTorrents, removeTorrent, downloadEvents, KINDS } from './download.js';

const DATA_FILE = path.join(process.cwd(), 'data', 'agent-jobs.json');
const MAX_JOBS = 30;
const MAX_LOG = 60;
const RUNNER_ONLINE_MS = 90 * 1000;
// the runner kills claude after 15 min; this only cleans up after a runner that died mid-job
const PHASE_TIMEOUT_MS = 25 * 60 * 1000;
// after the torrent finishes Jellyfin needs a moment to index the file (pobierz.py napisy asks Jellyfin)
const SUBTITLE_DELAY_MS = Number(process.env.AGENT_SUBTITLE_DELAY_MS) || 90 * 1000;
const MODEL = process.env.AGENT_MODEL || '';

const ACTIVE = ['queued', 'searching', 'awaiting', 'starting', 'downloading', 'subtitles'];

const jobs = new Map();
const waiters = [];
let runnerSeenAt = 0;
let saveTimer = null;

// ---- persistence ----

function load() {
  try {
    const list = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const job of list) {
      // claude runs and torrents do not survive a restart; a proposal waiting for the user does
      if (job.running || ['queued', 'searching', 'starting', 'downloading', 'subtitles'].includes(job.status)) {
        Object.assign(job, { status: 'error', error: 'Przerwane: torrent-app został zrestartowany.', running: false, phase: null });
      }
      jobs.set(job.id, job);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('agent jobs: cannot read', DATA_FILE, e.message);
  }
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdir(path.dirname(DATA_FILE), { recursive: true }, () => {
      fs.writeFile(DATA_FILE, JSON.stringify([...jobs.values()], null, 1), { mode: 0o600 }, (err) => {
        if (err) console.error('agent jobs: cannot save', err.message);
      });
    });
  }, 500);
}

function touch(job, changes) {
  Object.assign(job, changes, { updatedAt: Date.now() });
  save();
}

function log(job, text) {
  const line = String(text).trim();
  if (!line) return;
  job.log.push({ t: Date.now(), text: line.slice(0, 500) });
  if (job.log.length > MAX_LOG) job.log.splice(0, job.log.length - MAX_LOG);
  touch(job, {});
}

function prune() {
  const old = [...jobs.values()].filter((j) => !ACTIVE.includes(j.status)).sort((a, b) => a.updatedAt - b.updatedAt);
  while (jobs.size > MAX_JOBS && old.length) jobs.delete(old.shift().id);
}

// ---- view for the UI ----

function publicJob(job) {
  const { mcpToken, sessionId, running, runAfter, startedAt, phase, runPhase, ...rest } = job;
  const view = { ...rest, working: !!running };
  if (job.infoHash) {
    const d = listTorrents().find((t) => t.infoHash === job.infoHash);
    if (d) {
      view.download = {
        status: d.status,
        progress: d.progress,
        downloadSpeed: d.downloadSpeed,
        numPeers: d.numPeers,
        length: d.length,
        error: d.error,
      };
    }
  }
  return view;
}

export function listJobs() {
  return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map(publicJob);
}

export function getJob(id) {
  const job = jobs.get(id);
  return job ? publicJob(job) : null;
}

export function agentStatus() {
  const online = Date.now() - runnerSeenAt < RUNNER_ONLINE_MS;
  return { online, lastSeen: runnerSeenAt || null };
}

// ---- UI actions ----

class JobError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// kind is decided by Claude per candidate; the UI no longer asks (an explicit kind is still honoured)
export function createJob(query, kind = null) {
  query = typeof query === 'string' ? query.trim() : '';
  if (!query) throw new JobError(400, 'Wpisz tytuł.');
  if (query.length > 200) throw new JobError(400, 'Za długi tytuł.');
  if (!KINDS.includes(kind)) kind = null;
  const job = {
    id: crypto.randomBytes(6).toString('hex'),
    query,
    kind,
    status: 'queued',
    message: agentStatus().online ? 'Uruchamiam Claude…' : 'Czekam na agenta na PC (agent-runner nie odpowiada)…',
    log: [],
    candidates: [],
    recommended: null,
    comment: null,
    chosen: null,
    infoHash: null,
    downloadName: null,
    summary: null,
    subtitles: [],
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    // internal
    mcpToken: crypto.randomBytes(24).toString('hex'),
    sessionId: null,
    phase: 'search',
    runPhase: null,
    running: false,
    runAfter: 0,
    startedAt: null,
  };
  jobs.set(job.id, job);
  prune();
  save();
  wakeRunner();
  return publicJob(job);
}

function requireJob(id) {
  const job = jobs.get(id);
  if (!job) throw new JobError(404, 'Nie ma takiego zadania.');
  return job;
}

export function confirmJob(id, candidateId) {
  const job = requireJob(id);
  if (job.status !== 'awaiting') throw new JobError(409, 'To zadanie nie czeka na potwierdzenie.');
  const chosen = job.candidates.find((c) => c.id === candidateId);
  if (!chosen) throw new JobError(400, 'Wybierz jedną z propozycji.');
  touch(job, { status: 'starting', chosen, kind: chosen.kind || job.kind || 'movie', phase: 'download', runAfter: 0, message: 'Potwierdzone, agent zaczyna pobierać…' });
  wakeRunner();
  return publicJob(job);
}

export async function cancelJob(id) {
  const job = requireJob(id);
  if (!ACTIVE.includes(job.status)) throw new JobError(409, 'To zadanie już się zakończyło.');
  const torrent = job.infoHash && listTorrents().find((t) => t.infoHash === job.infoHash);
  if (torrent && torrent.status !== 'done') {
    await removeTorrent(job.infoHash, true).catch((e) => console.error('agent job cancel:', e.message));
  }
  touch(job, { status: 'cancelled', phase: null, message: 'Anulowane.' });
  return publicJob(job);
}

// removes a finished job from the list (the UI's "x" on a finished card)
export function dismissJob(id) {
  const job = requireJob(id);
  if (ACTIVE.includes(job.status)) throw new JobError(409, 'Zadanie jeszcze trwa - najpierw je anuluj.');
  jobs.delete(id);
  save();
  return { ok: true };
}

// ---- runner API (agent-runner.py on the host) ----

function prompts(job) {
  const what = job.kind === 'series' ? 'serial' : job.kind === 'movie' ? 'film' : 'film albo serial';
  const serial = job.kind === 'series' ? ' --serial' : '';
  const intro =
    `Zadanie ${job.id} z wyszukiwarki w Jellyfinie. Użyj skilla \`pobieranie\` (sekcja „Tryb UI”). ` +
    `Z użytkownikiem rozmawiasz tylko przez narzędzia MCP serwera \`ui\`; tekst, który piszesz, widzi on jedynie jako log. ` +
    `Jesteś na PC w katalogu projektu: uruchamiaj \`./deploy/pc/pobierz.py ...\` wprost (bez ssh, cd, nawiasów, || i przekierowań), ` +
    `inne polecenia są zablokowane.\n\n`;
  if (job.phase === 'search') {
    return (
      intro +
      `Użytkownik szuka: ${what} „${job.query}”.\n` +
      (job.kind
        ? `1. Szukaj: \`./deploy/pc/pobierz.py szukaj "<tytuł i rok>" --json${serial}\` (możesz kilka razy, z różną pisownią).\n`
        : `1. Sam ustal, czy to film, czy serial (sezon/odcinek w zapytaniu, znany tytuł serialu → serial; gdy nie wiesz, sprawdź oba). ` +
          `Szukaj: \`./deploy/pc/pobierz.py szukaj "<tytuł i rok>" --json\`, dla seriali z \`--serial\` i np. "S01" ` +
          `(możesz kilka razy, z różną pisownią).\n`) +
      `2. Wybierz 1–5 najlepszych kandydatów według zasad skilla i wywołaj \`zaproponuj\` (id z --json, najlepszy jako \`polecany\`, ` +
      `\`rodzaj\` film albo serial, krótkie uwagi po polsku: jakość, rozmiar, dlaczego). Gdy tytuł jest niejednoznaczny (remake, kilka filmów), ` +
      `pokaż po jednym kandydacie z każdego i napisz to w komentarzu.\n` +
      `3. Gdy nic nie pasuje: \`nie_znaleziono\`.\n` +
      `Niczego teraz nie pobieraj — użytkownik potwierdza w UI, potem wrócisz w tej samej rozmowie. Po wywołaniu narzędzia zakończ.`
    );
  }
  if (job.phase === 'download') {
    const c = job.chosen;
    return (
      intro +
      `Użytkownik potwierdził w UI: „${c.title}” (${c.size || '?'}, ${c.provider}), id ${c.id}, szukany ${what} „${job.query}”.\n` +
      `1. \`./deploy/pc/pobierz.py pobierz ${c.id}${serial}\`. Jeśli id wygasło (HTTP 404), wyszukaj ponownie (--json) ` +
      `i pobierz wynik o tym samym tytule; jeśli go nie ma, wywołaj \`blad\`.\n` +
      `2. Wywołaj \`pobieranie_rozpoczete\` z infoHash z wyjścia skryptu i zakończ. Nie czekaj na koniec pobierania — ` +
      `wrócisz w tej rozmowie, gdy plik się pobierze.`
    );
  }
  return (
    intro +
    `Pobieranie skończone: „${job.downloadName}” (${what} „${job.query}”), Jellyfin już go zaindeksował albo zaraz to zrobi.\n` +
    `Dograj napisy angielskie i polskie dopasowane do pliku (skill, sekcja „Napisy”), po kolei:\n` +
    `1. \`./deploy/pc/pobierz.py napisy "${job.downloadName}" --jezyk eng\`\n` +
    `2. \`./deploy/pc/pobierz.py napisy "${job.downloadName}" --jezyk pol\` (synchronizuje się do angielskiej ścieżki albo .eng.srt z kroku 1)\n` +
    `Jeśli Jellyfin jeszcze nie zna pliku, poczekaj (\`sleep 60\`) i spróbuj ponownie, najwyżej 3 razy. ` +
    `Postęp zgłaszaj narzędziem \`postep\`. Na koniec wywołaj \`zakoncz\` z wynikiem dla obu języków ` +
    `(napisy, które nie pasują do pliku, to nie sukces — napisz to wprost).`
  );
}

function takeTask() {
  const now = Date.now();
  const job = [...jobs.values()]
    .filter((j) => j.phase && !j.running && j.runAfter <= now && ACTIVE.includes(j.status))
    .sort((a, b) => a.updatedAt - b.updatedAt)[0];
  if (!job) return null;
  const status = { search: 'searching', download: 'starting', subtitles: 'subtitles' }[job.phase];
  const message = { search: 'Claude szuka…', download: 'Claude uruchamia pobieranie…', subtitles: 'Claude dobiera napisy…' }[job.phase];
  touch(job, { running: true, runPhase: job.phase, startedAt: now, status, message });
  return {
    jobId: job.id,
    phase: job.phase,
    prompt: prompts(job),
    resume: job.sessionId,
    mcpToken: job.mcpToken,
    model: MODEL || null,
  };
}

function wakeRunner() {
  while (waiters.length) {
    const task = takeTask();
    if (!task) return;
    const w = waiters.shift();
    clearTimeout(w.timer);
    w.res.json(task);
  }
}

// GET /api/agent/runner/next?wait=25 - long poll; 204 when there is nothing to do
export function runnerNext(req, res) {
  runnerSeenAt = Date.now();
  const task = takeTask();
  if (task) return res.json(task);
  const wait = Math.min(Math.max(Number(req.query.wait) || 0, 0), 50) * 1000;
  if (!wait) return res.status(204).end();
  const w = { res };
  w.timer = setTimeout(() => {
    const i = waiters.indexOf(w);
    if (i >= 0) waiters.splice(i, 1);
    res.status(204).end();
  }, wait);
  req.on('close', () => {
    const i = waiters.indexOf(w);
    if (i >= 0) {
      waiters.splice(i, 1);
      clearTimeout(w.timer);
    }
  });
  waiters.push(w);
}

// POST /api/agent/runner/jobs/:id/log {lines: [..]} - also the heartbeat; answers whether to stop claude
export function runnerLog(id, lines) {
  runnerSeenAt = Date.now();
  const job = jobs.get(id);
  if (!job) return { cancel: true };
  for (const line of Array.isArray(lines) ? lines.slice(0, 50) : []) log(job, line);
  return { cancel: !job.running || !ACTIVE.includes(job.status) };
}

// POST /api/agent/runner/jobs/:id/finished {sessionId, ok, result, error}
export function runnerFinished(id, report) {
  runnerSeenAt = Date.now();
  finishPhase(id, report || {});
  // a confirmation may have arrived while the search was still running
  wakeRunner();
}

function finishPhase(id, { sessionId, ok, result, error }) {
  const job = jobs.get(id);
  if (!job) return;
  // the phase claude ran; job.phase may already be the next one (confirmed while the search was running)
  const phase = job.runPhase || job.phase;
  const changes = { running: false, runPhase: null, startedAt: null };
  if (typeof sessionId === 'string' && sessionId) changes.sessionId = sessionId;
  const text = typeof result === 'string' ? result.trim().slice(0, 2000) : '';
  // the runner streams the agent's messages into the log already; the result only matters when it failed
  if (text && !ok) log(job, text);
  if (!ACTIVE.includes(job.status)) return touch(job, changes);

  const failed = (fallback) =>
    touch(job, { ...changes, status: 'error', phase: null, error: (typeof error === 'string' && error) || fallback, message: null });

  if (phase === 'search' && job.status === 'searching') {
    return failed(ok ? 'Claude nie zaproponował żadnego torrenta.' + (text ? ' ' + text.slice(0, 300) : '') : 'Claude przerwał wyszukiwanie.');
  }
  if (phase === 'download' && job.status === 'starting') {
    return failed(ok ? 'Claude nie uruchomił pobierania.' + (text ? ' ' + text.slice(0, 300) : '') : 'Claude przerwał uruchamianie pobierania.');
  }
  if (phase === 'subtitles' && job.status === 'subtitles') {
    if (!ok) return failed('Claude przerwał dobieranie napisów.');
    return touch(job, { ...changes, status: 'done', phase: null, summary: job.summary || text || 'Gotowe.', message: null });
  }
  // the phase moved the job on through an MCP tool (awaiting, downloading, not_found, ...)
  touch(job, { ...changes, phase: job.phase === phase ? null : job.phase });
}

// ---- torrent progress ----

function startSubtitles(job, info) {
  touch(job, {
    status: 'subtitles',
    phase: 'subtitles',
    downloadName: info.name || job.downloadName,
    downloaded: true,
    runAfter: Date.now() + SUBTITLE_DELAY_MS,
    message: 'Pobrane. Czekam, aż Jellyfin zaindeksuje plik, potem napisy…',
  });
  setTimeout(wakeRunner, SUBTITLE_DELAY_MS + 100);
}

downloadEvents.on('done', (info) => {
  for (const job of jobs.values()) {
    if (job.infoHash === info.infoHash && job.status === 'downloading') startSubtitles(job, info);
  }
});

downloadEvents.on('error', (infoHash, message) => {
  for (const job of jobs.values()) {
    if (job.infoHash === infoHash && job.status === 'downloading') {
      touch(job, { status: 'error', phase: null, error: 'Błąd torrenta: ' + message, message: null });
    }
  }
});

setInterval(() => {
  const now = Date.now();
  const torrents = new Map(listTorrents().map((t) => [t.infoHash, t]));
  for (const job of jobs.values()) {
    if (job.running && now - job.startedAt > PHASE_TIMEOUT_MS) {
      touch(job, { running: false, status: 'error', phase: null, error: 'Claude nie skończył w czasie (agent-runner padł?).' });
    } else if (job.status === 'downloading' && !torrents.has(job.infoHash)) {
      touch(job, { status: 'error', phase: null, error: 'Pobieranie zniknęło z listy (anulowane albo restart).' });
    }
  }
  wakeRunner();
}, 15 * 1000).unref();

// ---- MCP server for the agent (Streamable HTTP, JSON responses only) ----

const TOOLS = [
  {
    name: 'postep',
    description: 'Krótka informacja dla użytkownika o tym, co teraz robisz (pokazywana w UI pod zadaniem).',
    inputSchema: { type: 'object', properties: { tekst: { type: 'string' } }, required: ['tekst'] },
  },
  {
    name: 'zaproponuj',
    description:
      'Pokazuje użytkownikowi w UI kandydatów do pobrania (faza wyszukiwania). id to pole "id" z `pobierz.py szukaj --json`. ' +
      'Po wywołaniu zakończ turę: użytkownik wybierze w UI i wrócisz w tej rozmowie.',
    inputSchema: {
      type: 'object',
      properties: {
        kandydaci: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'id wyniku z szukaj --json' },
              film: { type: 'string', description: 'tytuł i rok filmu/serialu, np. "Gorączka (Heat, 1995)" albo "Dark – sezon 1 (2017)"' },
              rodzaj: { type: 'string', enum: ['film', 'serial'], description: 'film → biblioteka Filmy, serial → Seriale' },
              uwagi: { type: 'string', description: 'jakość, rozmiar, dlaczego ten - po polsku, jedno zdanie' },
            },
            required: ['id', 'rodzaj', 'uwagi'],
          },
        },
        polecany: { type: 'string', description: 'id najlepszego kandydata' },
        komentarz: { type: 'string', description: 'opcjonalnie: coś, co użytkownik powinien wiedzieć przed wyborem' },
      },
      required: ['kandydaci', 'polecany'],
    },
  },
  {
    name: 'nie_znaleziono',
    description: 'Nic sensownego nie znaleziono (faza wyszukiwania). Podaj powód i co użytkownik może zrobić.',
    inputSchema: { type: 'object', properties: { powod: { type: 'string' } }, required: ['powod'] },
  },
  {
    name: 'pobieranie_rozpoczete',
    description: 'Zgłasza, że pobieranie ruszyło (faza pobierania). infoHash z wyjścia `pobierz.py pobierz`.',
    inputSchema: { type: 'object', properties: { infoHash: { type: 'string' } }, required: ['infoHash'] },
  },
  {
    name: 'zakoncz',
    description: 'Kończy zadanie po napisach (faza napisów): wynik dla każdego języka.',
    inputSchema: {
      type: 'object',
      properties: {
        podsumowanie: { type: 'string', description: 'jedno-dwa zdania dla użytkownika' },
        napisy: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              jezyk: { type: 'string', enum: ['eng', 'pol'] },
              ok: { type: 'boolean', description: 'true = plik ma dopasowane napisy w tym języku' },
              opis: { type: 'string', description: 'np. "z OpenSubtitles, przesunięte o +1,2 s" albo "były już w pliku"' },
            },
            required: ['jezyk', 'ok', 'opis'],
          },
        },
      },
      required: ['podsumowanie', 'napisy'],
    },
  },
  {
    name: 'blad',
    description: 'Zadania nie da się dokończyć (w dowolnej fazie). Opis dla użytkownika, po polsku.',
    inputSchema: { type: 'object', properties: { opis: { type: 'string' } }, required: ['opis'] },
  },
];

const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function callTool(job, name, args = {}) {
  if (!ACTIVE.includes(job.status)) return { error: 'Zadanie jest już zakończone albo anulowane. Zakończ pracę.' };
  switch (name) {
    case 'postep': {
      const tekst = str(args.tekst, 300);
      touch(job, { message: tekst });
      log(job, '» ' + tekst);
      return { text: 'ok' };
    }
    case 'zaproponuj': {
      if (job.phase !== 'search') return { error: 'Propozycje są tylko w fazie wyszukiwania.' };
      const list = Array.isArray(args.kandydaci) ? args.kandydaci.slice(0, 5) : [];
      const candidates = [];
      const unknown = [];
      for (const k of list) {
        const result = pinResult(str(k?.id, 100));
        if (!result) unknown.push(k?.id);
        else if (!candidates.some((c) => c.id === result.id)) candidates.push({
          ...result,
          film: str(k.film, 200),
          kind: k.rodzaj === 'serial' ? 'series' : k.rodzaj === 'film' ? 'movie' : job.kind || 'movie',
          note: str(k.uwagi, 400),
        });
      }
      if (unknown.length || !candidates.length) {
        return { error: `Nieznane albo wygasłe id: ${unknown.join(', ') || '(brak)'}. Użyj id z \`pobierz.py szukaj ... --json\` (ważne 10 min).` };
      }
      const recommended = candidates.some((c) => c.id === args.polecany) ? args.polecany : candidates[0].id;
      touch(job, { status: 'awaiting', candidates, recommended, comment: str(args.komentarz, 600) || null, message: 'Wybierz, co pobrać.' });
      return { text: 'Pokazano użytkownikowi. Zakończ teraz turę bez dalszych działań.' };
    }
    case 'nie_znaleziono':
      if (job.phase !== 'search') return { error: 'To narzędzie jest tylko w fazie wyszukiwania.' };
      touch(job, { status: 'not_found', phase: null, error: str(args.powod, 600) || 'Nic nie znaleziono.', message: null });
      return { text: 'Zapisano. Zakończ turę.' };
    case 'pobieranie_rozpoczete': {
      if (job.phase !== 'download') return { error: 'To narzędzie jest tylko w fazie pobierania.' };
      const hash = str(args.infoHash, 80).toLowerCase();
      const torrent = hash.length >= 8 && listTorrents().find((t) => t.infoHash.startsWith(hash));
      if (!torrent) return { error: `torrent-app nie pobiera nic z infoHash „${hash}”. Sprawdź \`pobierz.py status\`.` };
      if ([...jobs.values()].some((j) => j !== job && j.infoHash === torrent.infoHash && ACTIVE.includes(j.status))) {
        return { error: 'Ten torrent jest już podpięty pod inne zadanie.' };
      }
      touch(job, { status: 'downloading', infoHash: torrent.infoHash, downloadName: torrent.name, message: null });
      if (torrent.status === 'done') startSubtitles(job, torrent);
      return { text: 'Zapisano. Zakończ teraz turę; wrócisz, gdy plik się pobierze.' };
    }
    case 'zakoncz': {
      if (job.phase !== 'subtitles') return { error: 'To narzędzie jest tylko w fazie napisów.' };
      const subtitles = (Array.isArray(args.napisy) ? args.napisy : [])
        .slice(0, 4)
        .map((s) => ({ lang: s?.jezyk === 'pol' ? 'pol' : 'eng', ok: s?.ok === true, text: str(s?.opis, 300) }));
      touch(job, { summary: str(args.podsumowanie, 600) || 'Gotowe.', subtitles });
      return { text: 'Zapisano. Zakończ turę.' };
    }
    case 'blad':
      touch(job, { status: 'error', phase: null, error: str(args.opis, 600) || 'Błąd agenta.', message: null });
      return { text: 'Zapisano. Zakończ turę.' };
    default:
      return { error: `Nieznane narzędzie ${name}.` };
  }
}

function rpc(job, msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'torrent-ui', version: '1.0.0' },
        instructions: 'Kanał do użytkownika wyszukiwarki w Jellyfinie (zadanie ' + job.id + ').',
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      runnerSeenAt = Date.now();
      const out = callTool(job, params?.name, params?.arguments || {});
      log(job, `⚙ ${params?.name}${out.error ? ' → ' + out.error : ''}`);
      return reply({ content: [{ type: 'text', text: out.error || out.text }], isError: !!out.error });
    }
    default:
      if (id === undefined || id === null) return null; // notification
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

// POST /mcp/:jobId (Authorization: Bearer <job token>, given to claude by the runner)
export function handleMcp(req, res) {
  const job = jobs.get(req.params.jobId);
  const given = Buffer.from((req.get('authorization') || '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(job?.mcpToken || '');
  if (!job || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } });
  }
  if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').end();
  const body = req.body;
  if (Array.isArray(body)) {
    const out = body.map((m) => rpc(job, m)).filter(Boolean);
    return out.length ? res.json(out) : res.status(202).end();
  }
  const out = rpc(job, body);
  return out ? res.json(out) : res.status(202).end();
}

export { JobError };

load();
