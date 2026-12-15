const resultsBody = document.querySelector('#results-table tbody');
const searchStatus = document.getElementById('search-status');
const downloadsEl = document.getElementById('downloads');

function fmtBytes(n) {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / 1024 ** i).toFixed(1)} ${units[i]}`;
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, { credentials: 'same-origin', ...options });
  if (res.status === 401) {
    window.location.href = 'login.html';
    throw new Error('Sesja wygasła — zaloguj się ponownie');
  }
  return res;
}

document.getElementById('logout-btn').addEventListener('click', async () => {
  await fetch('api/logout', { method: 'POST', credentials: 'same-origin' });
  window.location.href = 'login.html';
});

document.getElementById('search-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const query = document.getElementById('query').value.trim();
  if (!query) return;
  searchStatus.textContent = 'Szukam…';
  resultsBody.innerHTML = '';
  try {
    const res = await apiFetch(`api/search?query=${encodeURIComponent(query)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'błąd wyszukiwania');
    renderResults(data);
    searchStatus.textContent = data.length ? '' : 'Brak wyników.';
  } catch (err) {
    searchStatus.textContent = `Błąd: ${err.message}`;
  }
  refreshStatus();
});

function renderResults(results) {
  resultsBody.innerHTML = '';
  for (const r of results) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(r.title)}</td>
      <td>${escapeHtml(r.provider || '')}</td>
      <td>${escapeHtml(r.size || '')}</td>
      <td>${r.seeds ?? ''}</td>
      <td>${r.peers ?? ''}</td>
      <td><button class="dl-btn" data-id="${r.id}">Pobierz</button></td>
    `;
    resultsBody.appendChild(tr);
  }
  resultsBody.querySelectorAll('.dl-btn').forEach((btn) => {
    btn.addEventListener('click', () => startDownload(btn));
  });
}

async function startDownload(btn) {
  btn.disabled = true;
  btn.textContent = 'Łączenie…';
  try {
    const magnetRes = await apiFetch(`api/magnet/${btn.dataset.id}`, { method: 'POST' });
    const magnetData = await magnetRes.json();
    if (!magnetRes.ok) throw new Error(magnetData.error || 'nie udało się pobrać magnet link');
    const dlRes = await apiFetch('api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnet: magnetData.magnet }),
    });
    const dlData = await dlRes.json();
    if (!dlRes.ok) throw new Error(dlData.error || 'nie udało się dodać torrenta');
    btn.textContent = 'W kolejce';
    refreshDownloads();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Pobierz';
    if (!err.message.includes('Sesja wygasła')) {
      alert(`Błąd: ${err.message}`);
    }
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refreshDownloads() {
  const res = await apiFetch('api/downloads');
  const torrents = await res.json();
  downloadsEl.innerHTML = '';
  for (const t of torrents) {
    const card = document.createElement('div');
    card.className = 'download-card';
    const pct = Math.round((t.progress || 0) * 100);
    const statusLabel =
      t.status === 'error'
        ? `Błąd: ${escapeHtml(t.error || 'nieznany')}`
        : t.status === 'metadata'
          ? 'Pobieranie metadanych…'
          : t.status === 'done'
          ? `Pobrano · ${fmtBytes(t.length)}`
          : `${pct}% · ${fmtBytes(t.downloaded)} / ${fmtBytes(t.length)} · ${fmtBytes(t.downloadSpeed)}/s · ${t.numPeers} peers`;
    const filesHtml = t.files
      .map(
        (f) =>
          `<li><a href="api/downloads/${t.infoHash}/files/${f.index}" target="_blank" rel="noopener">${escapeHtml(f.name)}</a> (${fmtBytes(f.length)})</li>`
      )
      .join('');
    card.innerHTML = `
      <div class="download-head">
        <strong>${escapeHtml(t.name || t.infoHash)}</strong>
        <button class="ghost remove-btn" data-hash="${t.infoHash}">Usuń</button>
      </div>
      <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="download-meta">${statusLabel}</div>
      ${t.done ? `<ul class="file-list">${filesHtml}</ul>` : ''}
    `;
    downloadsEl.appendChild(card);
  }
  downloadsEl.querySelectorAll('.remove-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const deleteFiles = confirm('Usunąć też pliki z dysku?');
      await apiFetch(`api/downloads/${btn.dataset.hash}?deleteFiles=${deleteFiles}`, { method: 'DELETE' });
      refreshDownloads();
    });
  });
}

const statusList = document.getElementById('provider-status');
const subtitleStatusList = document.getElementById('subtitle-status');
const jellyfinStatusList = document.getElementById('jellyfin-status');
const statusChecked = document.getElementById('status-checked');
const statusRefreshBtn = document.getElementById('status-refresh');

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url || '';
  }
}

function statusLine(p) {
  if (p.state === 'unknown') return 'jeszcze nie sprawdzono';
  if (p.state === 'disabled') return `Wyłączone: ${p.error}`;
  if (p.state === 'error') return `Błąd: ${p.error}`;
  if (p.message) return `${p.message} · ${new Date(p.checkedAt).toLocaleTimeString('pl-PL')}`;
  if (p.state === 'empty') return `0 wyników · ${p.ms} ms`;
  return `${p.count} wyników · ${p.ms} ms`;
}

function renderProviderList(el, providers) {
  el.innerHTML = providers
    .map(
      (p) => `
      <li class="provider provider-${p.state}">
        <span class="dot"></span>
        <div>
          <div class="provider-name">${escapeHtml(p.name)}</div>
          <div class="provider-url">${escapeHtml(hostOf(p.url))}</div>
          <div class="provider-meta">${escapeHtml(statusLine(p))}</div>
        </div>
      </li>`
    )
    .join('');
}

async function refreshSubtitleStatus() {
  try {
    const res = await apiFetch('api/subtitles/status');
    renderProviderList(subtitleStatusList, await res.json());
    const jf = await apiFetch('api/jellyfin/status');
    renderProviderList(jellyfinStatusList, [await jf.json()]);
  } catch {
    // the torrent status line already reports connection problems
  }
}

async function refreshStatus(force = false) {
  if (force) {
    statusRefreshBtn.disabled = true;
    statusChecked.textContent = 'Sprawdzam…';
  }
  try {
    const res = await apiFetch(`api/providers/status${force ? '?refresh=1' : ''}`);
    const providers = await res.json();
    renderProviderList(statusList, providers);
    const times = providers.map((p) => p.checkedAt).filter(Boolean).sort();
    statusChecked.textContent = times.length
      ? `Sprawdzono ${new Date(times[times.length - 1]).toLocaleTimeString('pl-PL')}`
      : '';
  } catch (err) {
    statusChecked.textContent = `Błąd: ${err.message}`;
  } finally {
    statusRefreshBtn.disabled = false;
  }
  refreshSubtitleStatus();
}

statusRefreshBtn.addEventListener('click', () => refreshStatus(true));

// ---- movies on disk ----

const moviesEl = document.getElementById('movies');
const moviesStatus = document.getElementById('movies-status');
const moviesFilter = document.getElementById('movies-filter');
let movies = [];
let languages = { defaults: ['pl', 'en'], all: [] };

function subtitleBadges(subtitles) {
  if (!subtitles.length) return '<span class="badge badge-missing">brak napisów</span>';
  return subtitles
    .map((s) => `<span class="badge" title="${escapeHtml(s.file)}">${escapeHtml((s.lang || '?').toUpperCase())}</span>`)
    .join('');
}

function renderMovies() {
  const q = moviesFilter.value.trim().toLowerCase();
  const shown = movies.filter((m) => !q || `${m.name} ${m.file}`.toLowerCase().includes(q));
  moviesEl.innerHTML = shown
    .map(
      (m) => `
      <div class="movie-row">
        <div class="movie-info">
          <strong>${escapeHtml(m.name)}</strong>
          <div class="download-meta">${fmtBytes(m.size)} · ${new Date(m.mtime).toLocaleDateString('pl-PL')} · ${escapeHtml(m.file)}</div>
          <div class="badges">${subtitleBadges(m.subtitles)}</div>
        </div>
        <button class="ghost subs-btn" data-id="${m.id}">Napisy</button>
      </div>`
    )
    .join('');
  moviesStatus.textContent = movies.length ? (shown.length ? '' : 'Nic nie pasuje do filtra.') : 'Brak filmów na dysku.';
  moviesEl.querySelectorAll('.subs-btn').forEach((btn) => {
    btn.addEventListener('click', () => openSubtitles(movies.find((m) => m.id === btn.dataset.id)));
  });
}

async function refreshMovies() {
  try {
    const res = await apiFetch('api/movies');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'nie udało się wczytać filmów');
    movies = data;
    renderMovies();
    if (currentMovie) {
      currentMovie = movies.find((m) => m.id === currentMovie.id) || currentMovie;
      subsExisting.innerHTML = subtitleBadges(currentMovie.subtitles);
    }
  } catch (err) {
    moviesStatus.textContent = `Błąd: ${err.message}`;
  }
}

moviesFilter.addEventListener('input', renderMovies);

// ---- subtitles dialog ----

const subsDialog = document.getElementById('subs-dialog');
const subsForm = document.getElementById('subs-form');
const subsLangs = document.getElementById('subs-langs');
const subsStatus = document.getElementById('subs-status');
const subsResults = document.querySelector('#subs-results tbody');
const subsExisting = document.getElementById('subs-existing');
let currentMovie = null;

document.getElementById('subs-close').addEventListener('click', () => subsDialog.close());

function langLabel(code) {
  return languages.all.find((l) => l.code === code)?.label || code;
}

function renderLangCheckboxes() {
  subsLangs.querySelectorAll('label').forEach((l) => l.remove());
  for (const l of languages.all) {
    const label = document.createElement('label');
    label.innerHTML = `<input type="checkbox" value="${l.code}" ${languages.defaults.includes(l.code) ? 'checked' : ''} /> ${escapeHtml(l.label)}`;
    subsLangs.appendChild(label);
  }
}

function openSubtitles(movie) {
  currentMovie = movie;
  document.getElementById('subs-title').textContent = movie.name;
  document.getElementById('subs-file').textContent = movie.file;
  subsExisting.innerHTML = subtitleBadges(movie.subtitles);
  subsForm.title.value = movie.query?.title || movie.name;
  subsForm.year.value = movie.query?.year || '';
  subsResults.innerHTML = '';
  subsStatus.textContent = '';
  subsDialog.showModal();
  searchSubtitles();
}

subsForm.addEventListener('submit', (e) => {
  e.preventDefault();
  searchSubtitles();
});

async function searchSubtitles() {
  const movie = currentMovie;
  const langs = [...subsLangs.querySelectorAll('input:checked')].map((i) => i.value);
  subsStatus.textContent = 'Szukam napisów…';
  subsResults.innerHTML = '';
  try {
    const res = await apiFetch(`api/movies/${movie.id}/subtitles/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: subsForm.title.value, year: subsForm.year.value, langs }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'błąd wyszukiwania');
    if (movie !== currentMovie) return;
    subsForm.fps.value = String(data.defaultFps);
    renderSubtitleResults(data.results);
    renderProviderList(subtitleStatusList, data.providers);
    const failed = data.providers.filter((p) => p.state === 'error').map((p) => `${p.name} (${p.error})`);
    subsStatus.textContent =
      `${data.results.length ? `Znaleziono ${data.results.length}.` : 'Nie znaleziono napisów.'}` +
      (failed.length ? ` Nie odpowiedziały: ${failed.join(', ')}.` : '') +
      (data.detectedFps ? ` FPS z pliku: ${data.detectedFps}.` : '');
  } catch (err) {
    subsStatus.textContent = `Błąd: ${err.message}`;
  }
}

function renderSubtitleResults(results) {
  subsResults.innerHTML = '';
  for (const r of results) {
    const tags = [
      r.hashMatch ? '<span class="badge badge-match">pasuje do pliku</span>' : '',
      r.hearingImpaired ? '<span class="badge" title="dla niesłyszących">HI</span>' : '',
    ].join('');
    const score = [r.rating ? `★ ${r.rating}` : '', r.downloads ? `${r.downloads} pobrań` : ''].filter(Boolean).join(' · ');
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(r.provider)}</td>
      <td>${escapeHtml(langLabel(r.lang))}</td>
      <td>${escapeHtml(r.release || '')} ${tags}</td>
      <td>${escapeHtml(r.uploader || '')}</td>
      <td>${escapeHtml(score)}</td>
      <td><button class="dl-btn">Pobierz</button></td>
    `;
    tr.querySelector('.dl-btn').addEventListener('click', (e) => saveSubtitle(e.currentTarget, r));
    subsResults.appendChild(tr);
  }
}

async function saveSubtitle(btn, result, overwrite = false) {
  btn.disabled = true;
  btn.textContent = 'Pobieram…';
  try {
    const res = await apiFetch(`api/movies/${currentMovie.id}/subtitles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resultId: result.id, fps: Number(subsForm.fps.value), overwrite }),
    });
    const data = await res.json();
    if (res.status === 409 && confirm(`Plik ${data.file} już istnieje. Nadpisać?`)) {
      return saveSubtitle(btn, result, true);
    }
    if (!res.ok) throw new Error(data.error || 'nie udało się pobrać napisów');
    btn.textContent = 'Zapisano';
    const jellyfinNote = {
      refreshed: ' · Jellyfin odświeżony, otwórz film ponownie',
      scan: ' · Jellyfin skanuje bibliotekę',
      error: ' · nie udało się powiadomić Jellyfina (szczegóły w panelu z boku)',
    }[data.jellyfin] || '';
    subsStatus.textContent = `Zapisano ${data.file}${jellyfinNote}`;
    refreshMovies();
    refreshSubtitleStatus();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Pobierz';
    subsStatus.textContent = `Błąd: ${err.message}`;
  }
}

async function loadLanguages() {
  try {
    const res = await apiFetch('api/subtitles/languages');
    languages = await res.json();
  } catch {
    // keep the built-in defaults
  }
  renderLangCheckboxes();
}

refreshDownloads();
setInterval(refreshDownloads, 2000);
refreshStatus();
setInterval(refreshStatus, 60 * 1000);
loadLanguages();
refreshMovies();
setInterval(refreshMovies, 60 * 1000);
