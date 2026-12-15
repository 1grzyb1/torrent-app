#!/usr/bin/env python3
"""Downloading films/series on the home PC from the command line (used by the "pobieranie" skill).

Talks to torrent-app (127.0.0.1:8098, AGENT_TOKEN) and Jellyfin (127.0.0.1:8096, JELLYFIN_API_KEY),
both read from deploy/pc/.env. Only the Python standard library, ffmpeg and ffprobe are needed.

  pobierz.py szukaj "Heat 1995" [--serial] [--limit 20] [--json]
  pobierz.py pobierz 3                 # number from the last search (or a result id)
  pobierz.py status
  pobierz.py anuluj <infoHash prefix>  # also deletes the downloaded part
  pobierz.py napisy "Heat" [--jezyk pol] [--nadpisz]   # title/path fragment as Jellyfin knows it
  pobierz.py napisy --wszystkie        # every film/episode still without subtitles in that language
"""
import argparse
import base64
import bisect
import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
AGENT = 'http://127.0.0.1:8098'
JELLYFIN = 'http://127.0.0.1:8096/jellyfin'
# agent-runner.py gives every job its own file, so parallel jobs do not mix up result numbers
LAST = os.environ.get('POBIERZ_CACHE') or os.path.expanduser('~/.cache/pobierz/ostatnie.json')
UA = 'Mozilla/5.0 (X11; Linux x86_64) pobierz.py'
# cues that are adverts, not dialogue (OpenSubtitles adds them to downloads)
ADS = re.compile(r'www\.|https?://|osdb|opensubtitles|tryray|getray|\.app\b|Watch Online', re.I)
CODEPAGE = {'pol': 'cp1250', 'eng': 'cp1252', 'cze': 'cp1250', 'rus': 'cp1251', 'ukr': 'cp1251'}


def env():
    values = {}
    with open(os.path.join(HERE, '.env'), encoding='utf-8') as f:
        for line in f:
            if '=' in line and not line.startswith('#'):
                key, value = line.rstrip('\n').split('=', 1)
                values[key] = value
    return values


ENV = env()


def http(url, method='GET', body=None, headers=None, timeout=120):
    req = urllib.request.Request(url, method=method, data=body, headers={'User-Agent': UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()


def agent(path, method='GET', payload=None, **params):
    url = AGENT + path + ('?' + urllib.parse.urlencode(params) if params else '')
    headers = {'Authorization': 'Bearer ' + ENV['AGENT_TOKEN']}
    body = None
    if payload is not None:
        body = json.dumps(payload).encode()
        headers['Content-Type'] = 'application/json'
    try:
        return json.loads(http(url, method, body, headers) or b'null')
    except urllib.error.HTTPError as e:
        sys.exit(f'torrent-app: HTTP {e.code} {e.read().decode(errors="replace")[:300]}')
    except urllib.error.URLError as e:
        sys.exit(f'torrent-app nie odpowiada ({e.reason}) - czy kontener torrent-app działa?')


def jellyfin(path, method='GET', **params):
    if not ENV.get('JELLYFIN_API_KEY'):
        sys.exit('brak JELLYFIN_API_KEY w deploy/pc/.env')
    url = JELLYFIN + path + ('?' + urllib.parse.urlencode(params) if params else '')
    raw = http(url, method, headers={'Authorization': f'MediaBrowser Token="{ENV["JELLYFIN_API_KEY"]}"'})
    return json.loads(raw) if raw else None


def size(n):
    for unit in ('B', 'kB', 'MB', 'GB', 'TB'):
        if n < 1000:
            return f'{n:.1f} {unit}' if unit != 'B' else f'{n} B'
        n /= 1000
    return f'{n:.1f} PB'


# --- torrents ---------------------------------------------------------------------------------

def cmd_szukaj(a):
    kind = 'series' if a.serial else 'movie'
    results = agent('/api/search', query=a.query, kind=kind, limit=a.limit)
    os.makedirs(os.path.dirname(LAST), exist_ok=True)
    with open(LAST, 'w') as f:
        json.dump({'kind': kind, 'results': results}, f)
    if a.json:
        keys = ('id', 'title', 'size', 'seeds', 'peers', 'provider')
        print(json.dumps([{'nr': i, **{k: r.get(k) for k in keys}} for i, r in enumerate(results, 1)], ensure_ascii=False, indent=1))
        return
    if not results:
        print('Nic nie znaleziono. Spróbuj innej pisowni, roku albo "S01" dla serialu.')
    for i, r in enumerate(results, 1):
        print(f'{i:2}. {r.get("seeds") or 0:>5} seedów | {r.get("size") or "?":>9} | {r.get("provider")} | {r.get("title")}')


def cmd_pobierz(a):
    kind = 'series' if a.serial else 'movie'
    rid = a.wynik
    if rid.isdigit():
        with open(LAST) as f:
            last = json.load(f)
        result = last['results'][int(rid) - 1]
        rid, kind = result['id'], ('series' if a.serial else last['kind'])
        print(f'{result["title"]} ({result.get("size")}, {"serial" if kind == "series" else "film"})')
    magnet = agent(f'/api/magnet/{urllib.parse.quote(rid)}', 'POST')['magnet']
    info = agent('/api/downloads', 'POST', {'magnet': magnet, 'kind': kind})
    print(f'Dodano: {info.get("status")}, infoHash {info.get("infoHash") or magnet_hash(magnet)}. Postęp: pobierz.py status')


def magnet_hash(magnet):
    # webtorrent knows the hash only after parsing the magnet; take it from the link (hex or base32)
    m = re.search(r'urn:btih:([0-9a-zA-Z]+)', magnet)
    if not m:
        return None
    h = m.group(1)
    return base64.b32decode(h.upper()).hex() if len(h) == 32 else h.lower()


def cmd_status(a):
    downloads = agent('/api/downloads')
    if not downloads:
        print('Nic się nie pobiera.')
    for d in downloads:
        line = f'{d["infoHash"][:8]} | {"serial" if d.get("kind") == "series" else "film "} | {d["status"]:<11} | {d["progress"] * 100:5.1f}%'
        if d['status'] not in ('done', 'error'):
            speed = d.get('downloadSpeed') or 0
            left = (d.get('length') or 0) * (1 - d['progress'])
            eta = f'{left / speed / 60:.0f} min' if speed > 0 and left else '?'
            line += f' | {size(speed)}/s | {d.get("numPeers", 0)} peerów | zostało {eta}'
        if d.get('error'):
            line += f' | błąd: {d["error"]}'
        print(line + f' | {d["name"]}')


def cmd_anuluj(a):
    matches = [d for d in agent('/api/downloads') if d['infoHash'].startswith(a.hash.lower())]
    if len(matches) != 1:
        sys.exit(f'pasuje {len(matches)} pobrań - podaj dłuższy początek infoHash (pobierz.py status)')
    agent(f'/api/downloads/{matches[0]["infoHash"]}', 'DELETE', deleteFiles='true')
    print(f'Anulowano i usunięto: {matches[0]["name"]}')


# --- subtitles --------------------------------------------------------------------------------

def host_path(path):
    # Jellyfin sees the libraries under /data/...; the PC under MEDIA_DIR / SERIES_DIR
    for inside, key in (('/data/movies', 'MEDIA_DIR'), ('/data/tvshows', 'SERIES_DIR')):
        if path.startswith(inside + '/') and ENV.get(key):
            return ENV[key] + path[len(inside):]
    return path


def parse_srt(text):
    cues = []
    for block in re.split(r'\n\s*\n', text.replace('\r\n', '\n').strip()):
        m = re.search(r'(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)', block)
        if not m:
            continue
        g = [int(x) for x in m.groups()]
        start = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000
        end = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000
        body = block[m.end():].strip('\n')
        cues.append([start, end, body])
    return cues


def srt_time(s):
    ms = max(0, round(s * 1000))
    return f'{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}'


def write_srt(cues, path):
    with open(path, 'w', encoding='utf-8') as f:
        for i, (start, end, body) in enumerate(cues, 1):
            f.write(f'{i}\n{srt_time(start)} --> {srt_time(end)}\n{body}\n\n')


def decode(raw, lang):
    for enc in ('utf-8-sig', CODEPAGE.get(lang, 'cp1252')):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            pass
    return raw.decode('latin-1')


def reference_cues(video):
    """Timing to check against: an English text track inside the file, else an English .srt next to it."""
    probe = json.loads(subprocess.run(
        ['ffprobe', '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name:stream_tags=language,title',
         '-of', 'json', video], capture_output=True, text=True).stdout or '{}')
    tracks = [s for s in probe.get('streams', []) if s.get('codec_name') in ('subrip', 'ass', 'ssa', 'mov_text', 'webvtt')]
    eng = [s for s in tracks if s.get('tags', {}).get('language') in ('eng', 'en')]
    eng.sort(key=lambda s: bool(re.search(r'sdh|forced|commentary', s.get('tags', {}).get('title', ''), re.I)))
    for s in eng or tracks:
        out = subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-i', video, '-map', f'0:{s["index"]}', '-f', 'srt', '-'],
                             capture_output=True, text=True).stdout
        cues = parse_srt(out)
        if len(cues) > 50:
            return cues, f'ścieżka #{s["index"]} w pliku ({s.get("tags", {}).get("language", "?")})'
    base = os.path.splitext(video)[0]
    for ext in ('.eng.srt', '.en.srt'):
        if os.path.exists(base + ext):
            with open(base + ext, encoding='utf-8', errors='replace') as f:
                return parse_srt(f.read()), os.path.basename(base + ext)
    return None, None


def fit(ref, cues):
    """Best (scale, offset, share of matched cue starts) mapping `cues` onto `ref`."""
    starts = [c[0] for c in ref]

    def score(scale, offset, tol):
        hit = 0
        for c in cues:
            t = c[0] * scale + offset
            i = bisect.bisect_left(starts, t - tol)
            hit += i < len(starts) and starts[i] <= t + tol
        return hit

    # coarse (+-120 s every 0.5 s) for each frame-rate conversion, then fine around the best
    _, scale, offset = max((score(scale, step / 2, 0.3), scale, step / 2)
                           for scale in (1.0, 25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25)
                           for step in range(-240, 241))
    _, offset = max((score(scale, offset + d / 50, 0.1), offset + d / 50) for d in range(-30, 31))
    return scale, offset, score(scale, offset, 0.3) / max(1, len(cues))


def opensubtitles(imdb, lang):
    url = f'https://www.opensubtitles.org/en/search/sublanguageid-{lang}/imdbid-{imdb.removeprefix("tt")}/xml'
    xml = http(url, timeout=30).decode('utf-8', errors='replace')
    found = []
    for s in re.findall(r'<subtitle>[\s\S]*?</subtitle>', xml):
        def tag(name):
            m = re.search(rf'<{name}[^>]*>(?:<!\[CDATA\[)?([^<\]]*)', s)
            return m.group(1).strip() if m else ''
        if tag('IDSubtitle') and tag('SubFormat') in ('srt', 'sub', 'txt', 'ssa', 'ass', 'vtt'):
            found.append({'id': tag('IDSubtitle'), 'release': tag('MovieReleaseName'), 'format': tag('SubFormat'),
                          'downloads': int(tag('SubDownloadsCnt') or 0), 'cds': tag('SubSumCD')})
    return [f for f in found if f['cds'] in ('', '1')]


def fetch_subtitle(sub_id, lang):
    raw = http(f'https://dl.opensubtitles.org/en/download/sub/{sub_id}', timeout=60)
    if raw[:2] != b'PK':
        raise RuntimeError('OpenSubtitles nie dał pliku (limit pobrań albo captcha) - spróbuj później')
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        names = sorted((n for n in z.namelist() if re.search(r'\.(srt|sub|txt|ass|ssa|vtt)$', n, re.I)),
                       key=lambda n: not n.lower().endswith('.srt'))
        if not names:
            raise RuntimeError('w archiwum nie ma napisów')
        return decode(z.read(names[0]), lang)


def rank(sub, video):
    # same release group/source as the file first, then popularity
    words = set(re.findall(r'[a-z0-9]{3,}', os.path.basename(video).lower()))
    common = len(words & set(re.findall(r'[a-z0-9]{3,}', sub['release'].lower())))
    return (common, sub['downloads'])


def subtitles_for(item, lang, overwrite):
    video = host_path(item['Path'])
    label = f'{item.get("SeriesName", "")} S{item.get("ParentIndexNumber", 0):02}E{item.get("IndexNumber", 0):02}' \
        if item['Type'] == 'Episode' else item['Name']
    target = os.path.splitext(video)[0] + f'.{lang}.srt'
    if os.path.exists(target) and not overwrite:
        print(f'{label}: już ma {os.path.basename(target)} (--nadpisz, żeby zastąpić)')
        return
    imdb = (item.get('ProviderIds') or {}).get('Imdb')
    if not imdb:
        print(f'{label}: Jellyfin nie zna numeru IMDb - popraw dopasowanie w Jellyfinie (Identyfikuj)')
        return
    subs = sorted(opensubtitles(imdb, lang), key=lambda s: rank(s, video), reverse=True)
    if not subs:
        print(f'{label}: brak napisów ({lang}) na OpenSubtitles dla {imdb}')
        return
    ref, ref_name = reference_cues(video)
    chosen = None
    for sub in subs[:4]:  # the best ranked one that fits the file
        cues = [c for c in parse_srt(fetch_subtitle(sub['id'], lang)) if not ADS.search(c[2])]
        time.sleep(1)
        if not ref:
            chosen = (sub, cues, None)
            break
        scale, offset, share = fit(ref, cues)
        if share >= 0.5:
            chosen = (sub, [[c[0] * scale + offset, c[1] * scale + offset, c[2]] for c in cues], (scale, offset, share))
            break
        print(f'{label}: {sub["release"] or sub["id"]} nie pasuje do pliku ({share:.0%} zgodnych), następne...')
    if not chosen:
        print(f'{label}: żadne z {min(4, len(subs))} najlepszych napisów nie pasuje do tej wersji pliku')
        return
    sub, cues, sync = chosen
    write_srt(cues, target)
    if sync is None:
        how = 'bez sprawdzenia synchronizacji (brak angielskiej ścieżki do porównania)'
    elif sync[0] == 1.0 and abs(sync[1]) < 0.05:
        how = f'pasują do {ref_name} ({sync[2]:.0%} zgodnych)'
    else:
        how = f'przesunięte o {sync[1]:+.2f} s, skala {sync[0]:.5f}, wg {ref_name} ({sync[2]:.0%} zgodnych)'
    print(f'{label}: {os.path.basename(target)} z OpenSubtitles ({sub["release"] or sub["id"]}), {how}')
    jellyfin(f'/Items/{item["Id"]}/Refresh', 'POST', MetadataRefreshMode='Default')


def cmd_napisy(a):
    items = jellyfin('/Items', Recursive='true', IncludeItemTypes='Movie,Episode', Fields='Path,ProviderIds,MediaStreams',
                     SortBy='SeriesSortName,ParentIndexNumber,IndexNumber,SortName')['Items']
    lang = a.jezyk

    def has_lang(item):
        return any(s['Type'] == 'Subtitle' and s.get('Language') == lang for s in item.get('MediaStreams', []))

    if a.wszystkie:
        chosen = [i for i in items if not has_lang(i)]
    else:
        q = a.tytul.lower()
        chosen = [i for i in items if q in ' '.join([i.get('Path', ''), i.get('Name', ''), i.get('SeriesName', '')]).lower()]
        if not chosen:
            jellyfin('/Library/Refresh', 'POST')
            sys.exit(f'Jellyfin nie ma nic pasującego do "{a.tytul}". Jeśli właśnie się pobrało, '
                     'odświeżyłem bibliotekę - spróbuj za minutę. Jellyfin może znać polski tytuł.')
        skipped = [i for i in chosen if has_lang(i) and not a.nadpisz]
        for i in skipped:
            print(f'{i.get("SeriesName", i["Name"])} {i.get("IndexNumber", "")}: ma już napisy {lang} (w pliku albo obok)')
        chosen = [i for i in chosen if i not in skipped]
    for item in chosen:
        try:
            subtitles_for(item, lang, a.nadpisz)
        except (RuntimeError, urllib.error.URLError) as e:
            print(f'{item["Name"]}: {e}')


def main():
    p = argparse.ArgumentParser(description='Pobieranie filmów i seriali na PC (torrent-app + Jellyfin)')
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('szukaj')
    s.add_argument('query')
    s.add_argument('--serial', action='store_true')
    s.add_argument('--limit', type=int, default=20)
    s.add_argument('--json', action='store_true', help='wyniki z id jako JSON (tryb UI)')
    s = sub.add_parser('pobierz')
    s.add_argument('wynik', help='numer z ostatniego wyszukiwania albo id wyniku')
    s.add_argument('--serial', action='store_true')
    sub.add_parser('status')
    s = sub.add_parser('anuluj')
    s.add_argument('hash')
    s = sub.add_parser('napisy')
    s.add_argument('tytul', nargs='?', default='')
    s.add_argument('--jezyk', default='pol', help='kod OpenSubtitles: pol, eng, ...')
    s.add_argument('--wszystkie', action='store_true')
    s.add_argument('--nadpisz', action='store_true')
    a = p.parse_args()
    if a.cmd == 'napisy' and not (a.tytul or a.wszystkie):
        p.error('napisy: podaj tytuł albo --wszystkie')
    globals()['cmd_' + a.cmd](a)


if __name__ == '__main__':
    main()
