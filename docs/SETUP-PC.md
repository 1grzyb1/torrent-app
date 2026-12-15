# Jellyfin + torrenty na domowym PC

Torrenty pobiera **wyłącznie domowy PC** (Arch Linux). VPS niczego nie pobiera i nie trzyma filmów, tylko przekazuje ruch z internetu do domu.

```
Fire TV / przeglądarka
   │  https://example.com/jellyfin/              (z zewnątrz)
   │  http://<ip-pc>:8096/jellyfin               (w domu, bez VPS-a)
   ▼
VPS:     nginx /jellyfin/ ──► 127.0.0.1:18096 ══ tunel SSH (otwiera go PC) ══╗
                                                                              ║
domowy PC (Arch) ◄════════════════════════════════════════════════════════════╝
   ├─ Jellyfin 10.11.11 — nasz fork (docker, :8096, Base URL /jellyfin)
   │    └─ /jellyfin/TorrentSearch/*  ──► torrent-app
   ├─ torrent-app (docker, :8098) — wyszukiwanie + pobieranie + napisy
   ├─ /srv/media/movies  ◄── filmy, Jellyfin widzi je jako /data/movies
   └─ /srv/media/series  ◄── seriale, Jellyfin widzi je jako /data/tvshows
```

Wyszukiwarka filmów i seriali jest wbudowana w Jellyfina — to nie plugin, tylko zmiany w kodzie, w trzech prywatnych forkach (gałąź `torrent-search`, baza: oficjalne wydania):

| Repo | Zmiana |
|---|---|
| [1grzyb1/jellyfin](https://github.com/1grzyb1/jellyfin) (serwer, tag v10.11.11) | `Jellyfin.Api/Controllers/TorrentSearchController.cs` — endpointy `/TorrentSearch/*`, przekazują żądania do torrent-app |
| [1grzyb1/jellyfin-web](https://github.com/1grzyb1/jellyfin-web) (tag v10.11.11) | `src/components/torrentsearch/` — sekcja „Pobierz z Claude” na górze strony głównej (wyszukiwanie przez agenta, propozycje, postęp, napisy) |
| [1grzyb1/jellyfin-androidtv](https://github.com/1grzyb1/jellyfin-androidtv) (tag v0.19.10) | `ui/torrents/` — przycisk „Torrenty” w górnym pasku ekranu głównego; aplikacja „Jellyfin Torrent” instaluje się obok oficjalnej |

Obraz Jellyfina na PC (`deploy/jellyfin/Dockerfile`) to oficjalny `jellyfin/jellyfin:10.11.11` z podmienionymi dwoma rzeczami zbudowanymi z forków: `Jellyfin.Api.dll` i katalogiem `jellyfin-web`.

Po kliknięciu „Pobierz” Jellyfin przekazuje żądanie do torrent-app na tym samym PC (`http://127.0.0.1:8098`, token `AGENT_TOKEN` z `.env`). Torrent-app pobiera film do `/srv/media/movies` albo serial do `/srv/media/series` i po zakończeniu każe Jellyfinowi przeskanować biblioteki.

## Pliki

| Plik | Co robi |
|---|---|
| `deploy/pc/setup-pc.sh` | instalacja i aktualizacja na PC (uruchamiasz go ponownie po każdej zmianie) |
| `deploy/pc/docker-compose.yml` | Jellyfin + torrent-app na PC |
| `deploy/pc/.env` | generowany przez skrypt: tokeny, ścieżki, klucz API Jellyfina (**nie kopiuj go nigdzie**) |
| `deploy/jellyfin/Dockerfile` | obraz Jellyfina z wyszukiwarką, budowany z forków `../jellyfin` i `../jellyfin-web` |
| `deploy/vps/setup-vps.sh` | użytkownik `jftunnel` (tylko tunel) + nginx `/jellyfin/` na VPS-ie |
| `deploy/vps/jellyfin.nginx.conf` | blok `location /jellyfin/` dla nginx |

## 1. Skopiuj kod na PC

PC nie pobiera niczego z GitHuba: kod tego projektu i forków Jellyfina (`~/IdeaProjects/jellyfin`, `~/IdeaProjects/jellyfin-web`, gałąź `torrent-search`) wysyłasz z Maca:

```bash
./deploy/pc/sync-to-pc.sh
```

Skrypt kopiuje przez ssh (host `pc` z `~/.ssh/config`) do `~/Projekty/torrent-app`, `~/Projekty/jellyfin` i `~/Projekty/jellyfin-web` na PC. Kopiuje dokładnie to, co jest na Macu, także niezacommitowane zmiany. Nie wysyła `.env`, `node_modules`, pobranych plików ani wyników buildów i nie rusza `deploy/pc/.env` na PC. Inny host albo katalog: `PC=user@host PC_DIR=src ./deploy/pc/sync-to-pc.sh`.

Na PC musi działać `sshd` (`sudo systemctl enable --now sshd`) z Twoim kluczem w `~/.ssh/authorized_keys`.

## 2. Uruchom skrypt na PC

Na PC, ze zwykłego konta (pliki będą należeć do niego):

```bash
cd ~/Projekty/torrent-app && sudo ./deploy/pc/setup-pc.sh
```

Filmy na innym dysku? Podaj ścieżkę przy pierwszym uruchomieniu (skrypt ją zapamięta w `.env`):

```bash
sudo MEDIA_DIR=/mnt/hdd/filmy SERIES_DIR=/mnt/hdd/seriale ./deploy/pc/setup-pc.sh
```

Domenę VPS-a, przez który Jellyfin jest dostępny z internetu (krok 4), podajesz tak samo: `sudo TUNNEL_HOST=example.com ./deploy/pc/setup-pc.sh`. Bez niej skrypt pomija tunel.

Skrypt:
1. instaluje `docker`, `docker-compose`, `docker-buildx`, `openssh`, `git` i włącza dockera,
2. tworzy `/srv/media/movies`, `/srv/media/series`, `/srv/jellyfin`, `/srv/torrent-app/data`,
3. generuje `deploy/pc/.env` (`SESSION_SECRET`, `AGENT_TOKEN`; istniejących wartości nie zmienia),
4. przy świeżej instalacji ustawia w Jellyfinie Base URL `/jellyfin` i zaufane proxy `127.0.0.1` (tunel),
5. sprawdza, czy obok projektu są forki `jellyfin` i `jellyfin-web` (z kroku 1), i usuwa stary plugin „Torrent Search”, jeśli był,
6. `docker compose up -d --build` — buduje obraz Jellyfina z forków (pierwszy raz ok. 10 min, bez instalowania dotneta i node) i torrent-app,
7. jeśli w `.env` jest już `JELLYFIN_API_KEY`, a nie ma biblioteki seriali, dodaje „Seriale” (`/data/tvshows`),
8. tworzy usługę `jellyfin-tunnel` (systemd, osobny użytkownik, własny klucz SSH) i wypisuje **klucz publiczny** potrzebny w kroku 4.

## 3. Kreator Jellyfina i klucz API

1. Otwórz `http://<ip-pc>:8096/jellyfin` (skrypt wypisze adres), załóż konto administratora.
2. Dodaj biblioteki: **Filmy** (typ Filmy) z folderem `/data/movies` i **Seriale** (typ Seriale) z folderem `/data/tvshows`.
3. Panel sterowania → **Klucze API** → `+` → nazwa `torrent-app`. Wpisz klucz do `deploy/pc/.env`:
   ```
   JELLYFIN_API_KEY=<klucz>
   ```
   i przeładuj torrent-app:
   ```bash
   cd ~/Projekty/torrent-app/deploy/pc && sudo docker compose up -d
   ```
   Bez klucza filmy też się pojawią, ale z opóźnieniem (Jellyfin sam zauważa nowe pliki po ok. minucie). Z kluczem torrent-app od razu odświeża bibliotekę i napisy.
4. Wyszukiwarka jest na górze strony głównej: wybierz **Filmy** albo **Seriale**, wpisz tytuł, **Pobierz**. Niżej lista „Pobierane” z postępem.
   - Tylko admin ma pobierać (np. dzieci mają konto bez praw)? Dopisz `TORRENT_ADMINS_ONLY=true` do `deploy/pc/.env` i `sudo docker compose up -d` w `deploy/pc`. Pozostali widzą wyniki bez przycisków.
   - Seriale: najlepiej szukać całych sezonów, np. `Dark S01`. Jellyfin rozpozna odcinki po nazwach plików (`S01E01`).

(Opcjonalnie) własne UI torrent-app, m.in. do napisów: `http://<ip-pc>:8098` — przy pierwszym wejściu zakładasz login.

## 4. Tunel przez VPS

Z Maca skopiuj skrypty na VPS (host `vps` z `~/.ssh/config`) i uruchom je z kluczem publicznym wypisanym w kroku 2 (cały, w cudzysłowie):

```bash
ssh vps 'mkdir -p /root/jellyfin-tunnel'
```

```bash
scp deploy/vps/* vps:/root/jellyfin-tunnel/
```

```bash
ssh vps '/root/jellyfin-tunnel/setup-vps.sh "ssh-ed25519 AAAA... jellyfin-tunnel@pc"'
```

Skrypt na VPS-ie:
- zakłada użytkownika `jftunnel` bez hasła i bez powłoki; może **tylko** otworzyć tunel zwrotny na `127.0.0.1:18096` (blok `Match User jftunnel` w `sshd_config`; kopia zapasowa i `sshd -t` przed przeładowaniem),
- dodaje `include /etc/nginx/snippets/jellyfin-tunnel.conf;` w bloku `server` Twojej domeny zaraz za linią `NGINX_ANCHOR` (domyślnie `location = /torrent ...`); kopia zapasowa `nginx.conf.bak-jellyfin-*` i `nginx -t`, przy błędzie przywraca kopię,
- na końcu sprawdza, czy tunel już odpowiada.

Na PC tunel łączy się sam co 15 s; stan sprawdzisz poleceniem:

```bash
systemctl status jellyfin-tunnel
```

Potem: `https://example.com/jellyfin/` (Twoja domena) powinno pokazać logowanie Jellyfina.

## 5. Fire TV

- **W domu** ustaw w aplikacji adres `http://<ip-pc>:8096/jellyfin`; ustaw też stały adres IP PC w routerze. Wtedy film idzie prosto z PC, a nie przez VPS i z powrotem przez Twój domowy upload.
- **Poza domem**: `https://example.com/jellyfin` (Twoja domena).
- Wyszukiwarka jest w naszej aplikacji **Jellyfin Torrent** (fork `jellyfin-androidtv`): przycisk **Torrenty** w górnym pasku ekranu głównego. Oryginalna aplikacja Jellyfin też działa (oglądanie), ale bez wyszukiwarki.

Instalacja na Fire TV (z Maca, raz; na Fire TV: Ustawienia → Moje Fire TV → Opcje programisty → Debugowanie ADB **wł.**):

```bash
cd ~/IdeaProjects/jellyfin-androidtv && ANDROID_HOME=~/Library/Android/sdk ./gradlew assembleDebug
```

```bash
adb connect <ip-fire-tv>:5555
```

```bash
adb install -r ~/IdeaProjects/jellyfin-androidtv/app/build/outputs/apk/debug/*.apk
```

Przy pierwszym `adb connect` Fire TV pyta o zgodę na ekranie. Aplikacja pojawi się jako „Jellyfin Torrent Debug”.

## Aktualizacje

Każda zmiana (torrent-app albo forki Jellyfina): na Macu `./deploy/pc/sync-to-pc.sh`, potem na PC:

```bash
cd ~/Projekty/torrent-app && sudo ./deploy/pc/setup-pc.sh
```

Skrypt przebuduje obrazy z kodu, który jest na PC, i zostawi tokeny oraz ustawienia. Forki dalej trzymamy na GitHubie, ale PC ich stamtąd nie pobiera.

- **Źródła torrentów / adresy**: `deploy/pc/docker-compose.yml` (`PROVIDERS`, `PROVIDER_URL_*`), potem `sudo docker compose up -d` w `deploy/pc`.
- **Wersja Jellyfina**: obraz bazowy i forki są na `10.11.11` i muszą mieć tę samą wersję (podmieniamy jeden DLL). Nowa wersja: w obu forkach przenieś commity z `torrent-search` na nowy tag (`git rebase --onto v10.11.x v10.11.11 torrent-search`, kontroler może wymagać drobnych poprawek), a w `deploy/jellyfin/Dockerfile` zmień `JELLYFIN_VERSION`. Stara wersja na 10.10.7 została w gałęzi `torrent-search-10.10.7`. Nowa wersja jednorazowo migruje bazę Jellyfina, więc `setup-pc.sh` przy zmianie wersji najpierw zatrzymuje Jellyfina i robi kopię `config/` (bez `metadata/`) do `$JELLYFIN_DIR/backup-<stara wersja>-<data>.tar.gz`.
- Restart torrent-app przerywa trwające pobierania i czyści listę zakończonych (lista jest trzymana w pamięci).
- Aplikacja na Fire TV: nasza 0.19.10 („Jellyfin Torrent”) działa z 10.11. Oficjalna aplikacja od wersji 0.20 wymaga serwera 10.11.

## Pobieranie z telefonu (Claude Remote Control)

Na PC działa Claude Code ze skillem `pobieranie` (`.claude/skills/pobieranie/`), który wywołuje `deploy/pc/pobierz.py`: wyszukiwanie, pobieranie, status, anulowanie i polskie napisy z OpenSubtitles, sprawdzone względem angielskiej ścieżki w pliku. Ręcznie:

```bash
./deploy/pc/pobierz.py szukaj "Heat 1995"
```

```bash
./deploy/pc/pobierz.py pobierz 1
```

```bash
./deploy/pc/pobierz.py napisy "Heat"
```

Żeby pisać do niego z telefonu (aplikacja Claude albo claude.ai/code), Remote Control chodzi jako usługa użytkownika `claude-remote` (`deploy/pc/claude-remote.service`, sesja „PC pobieranie” w katalogu `~/Projekty/torrent-app`). Pierwsze uruchomienie, na PC:

```bash
cd ~/Projekty/torrent-app && claude
```

Zaakceptuj okno zaufania i wyjdź (`/exit`), potem:

```bash
systemctl --user enable --now claude-remote
```

Logi: `journalctl --user -u claude-remote -f`. Każde polecenie Claude zatwierdzasz w telefonie.

## Wyszukiwarka z Claude (tryb „Claude” w Jellyfinie)

Sekcja „Pobierz z Claude” na stronie głównej Jellyfina (web). Wpisujesz tytuł i klikasz **Znajdź**. Claude Code na PC sam rozpoznaje, czy to film, czy serial, szuka ze skillem `pobieranie`, a w Jellyfinie pokazuje 1–5 propozycji z uwagami, z wyróżnioną polecaną. Po kliknięciu **Pobierz** przy jednej z nich Claude pobiera torrent, a po pobraniu dogrywa napisy angielskie i polskie, zsynchronizowane z plikiem. Karta zadania pokazuje kroki (szukanie, wybór, pobieranie, napisy), postęp, wynik dla napisów i log tego, co robi Claude. Zakończone zadania usuwa się z listy ikoną kosza. Ręcznej wyszukiwarki w UI już nie ma (endpointy `Search`/`Download` zostały dla innych klientów).

```
Jellyfin web ──REST──► Jellyfin /TorrentSearch/Agent/* ──► torrent-app /api/agent/jobs   (zadania, stan)
                                                              ▲            │
                                         long poll /api/agent/runner/next  │ MCP (HTTP) /mcp/<zadanie>
                                                              │            ▼
                              agent-runner.py (usługa torrent-agent) ──► claude -p + skill pobieranie
```

- `deploy/pc/agent-runner.py`, usługa użytkownika `torrent-agent` (`deploy/pc/torrent-agent.service`). `setup-pc.sh` instaluje ją i restartuje, jeśli na koncie jest `claude`. Odpytuje torrent-app o pracę i uruchamia `claude -p` w `~/Projekty/torrent-app`, najwyżej 2 naraz, każda faza do 15 min.
- Claude rozmawia z UI przez serwer MCP `ui` w torrent-app (`/mcp/<id zadania>`, osobny token na zadanie). Narzędzia: `zaproponuj`, `nie_znaleziono`, `pobieranie_rozpoczete`, `postep`, `zakoncz`, `blad`.
- Uprawnienia: `--permission-mode dontAsk` i dozwolone tylko `pobierz.py`, `sleep`, skill i narzędzia `ui`. Wszystko inne jest odrzucane bez pytania.
- Zadanie ma trzy fazy, każda to wznowienie tej samej rozmowy (`--resume`):
  1. szukanie i propozycje,
  2. po potwierdzeniu: start pobierania,
  3. po pobraniu i 90 s na indeksowanie w Jellyfinie: napisy `eng`, potem `pol`.
- Zadania są w `$APP_DATA_DIR/agent-jobs.json`. Restart torrent-app przerywa trwające zadania, ale propozycje czekające na wybór zostają.
- Model: `AGENT_MODEL` w `torrent-agent.service` (domyślnie `sonnet`).

Pierwsze uruchomienie na PC (raz, jeśli nie robiłeś tego dla `claude-remote`): `cd ~/Projekty/torrent-app && claude`, zaakceptuj zaufanie do katalogu, `/exit`, potem:

```bash
systemctl --user restart torrent-agent
```

Logi:

```bash
journalctl --user -u torrent-agent -f
```

Gdy usługa nie działa, w Jellyfinie pojawi się komunikat „Agent Claude na serwerze nie działa”, a zadania czekają w kolejce.

| Metoda | Ścieżka (Jellyfin, z `/jellyfin`) | Co robi |
|---|---|---|
| GET | `TorrentSearch/Agent/Status` | `{ online, lastSeen }`: czy agent-runner odpytuje torrent-app |
| GET | `TorrentSearch/Agent/Jobs` | zadania, od najnowszego: `{ id, query, kind, status, message, candidates[], recommended, comment, download, summary, subtitles[], error, log[] }` |
| POST | `TorrentSearch/Agent/Jobs?query=...` | nowe zadanie; `kind=movie\|series` opcjonalnie, bez niego rodzaj wybiera Claude przy każdej propozycji |
| POST | `TorrentSearch/Agent/Jobs/{id}/Confirm?candidateId=...` | wybór propozycji |
| POST | `TorrentSearch/Agent/Jobs/{id}/Cancel` | anuluje (i usuwa niedokończone pobieranie) |
| POST | `TorrentSearch/Agent/Jobs/{id}/Dismiss` | usuwa zakończone zadanie z listy |

Statusy: `queued`, `searching`, `awaiting` (czeka na wybór), `starting`, `downloading`, `subtitles`, `done`, `error`, `not_found`, `cancelled`.

## Testy lokalnie (Mac, emulator)

`deploy/dev/` to ten sam stos (fork Jellyfina + torrent-app) na zwykłych portach, do testów bez PC. Obraz Jellyfina buduje się z `~/IdeaProjects/jellyfin` i `~/IdeaProjects/jellyfin-web` (bieżący stan, także niezacommitowane zmiany):

```bash
./deploy/dev/start.sh
```

Przy pierwszym uruchomieniu skrypt przechodzi kreator Jellyfina: zakłada admina, biblioteki „Filmy” i „Seriale” oraz klucz API. Login i hasło zapisuje w `deploy/dev/.env`, a dane trzyma w `deploy/dev/.data/` (`--reset` czyści wszystko). Adresy:
- przeglądarka: `http://localhost:8096/jellyfin`,
- emulator Androida: `http://10.0.2.2:8096/jellyfin`,
- Fire TV w tej samej sieci: `http://<ip-maca>:8096/jellyfin`.

Emulator Android TV (Android Studio): urządzenie `Jellyfin_TV` (TV 1080p, obraz `android-31;android-tv;arm64-v8a`):

```bash
~/Library/Android/sdk/emulator/emulator -avd Jellyfin_TV -gpu host
```

Bez `-gpu host` emulator potrafi się zawiesić przy starcie.

Stop: `docker compose -f deploy/dev/docker-compose.yml down`.

## Problemy

| Objaw | Sprawdź |
|---|---|
| „Agent niedostępny” w Jellyfinie | `sudo docker compose -f ~/Projekty/torrent-app/deploy/pc/docker-compose.yml logs torrent-app` |
| „Agent odrzucił token” | `AGENT_TOKEN` w `deploy/pc/.env` zmieniony bez restartu → `sudo docker compose up -d` w `deploy/pc` |
| Brak wyszukiwarki na stronie głównej | działa oficjalny obraz zamiast forka: `docker inspect jellyfin --format '{{.Config.Image}}'` ma być `jellyfin-torrent:local`; odśwież stronę z pominięciem cache (Cmd+Shift+R) |
| `setup-pc.sh`: brak forka serwera/weba | kod nie dotarł na PC: na Macu `./deploy/pc/sync-to-pc.sh` |
| VPS zwraca 502 na `/jellyfin/` | tunel nie działa: na PC `journalctl -u jellyfin-tunnel -n 50`; na VPS-ie `ss -ltn \| grep 18096` |
| tunel: `remote port forwarding failed` | stary tunel jeszcze wisi na VPS-ie; zniknie sam po ok. 90 s (`ClientAliveInterval`) |
| wyszukiwanie nic nie znajduje | panel źródeł w UI torrent-app (`:8098`) albo `docker logs torrent-app \| grep "search provider"` |

## API wyszukiwarki (serwer)

Używają go strona główna (web) i aplikacja Fire TV. Wszystkie endpointy wymagają zalogowanego użytkownika Jellyfina (nagłówek `Authorization: MediaBrowser Token="<token>"`, jak każde wywołanie API Jellyfina). Adresy są względne do adresu serwera (z `/jellyfin`).

| Metoda | Ścieżka | Odpowiedź |
|---|---|---|
| GET | `TorrentSearch/Capabilities` | `{ "canDownload": bool }` — czy pokazać przyciski Pobierz/Anuluj |
| GET | `TorrentSearch/Search?query=...&kind=movie\|series&limit=30` | `[{ id, title, provider, size, seeds, peers, time }]`; `id` ważne 10 min; `kind` pomija źródła tylko z drugim rodzajem (YTS = filmy, EZTV = seriale) |
| POST | `TorrentSearch/Download/{id}?kind=movie\|series` | stan nowego pobierania (jak element listy niżej); `kind` wybiera folder (domyślnie film) |
| GET | `TorrentSearch/Downloads` | `[{ infoHash, name, kind, status: metadata\|downloading\|done\|error, progress 0–1, downloadSpeed, numPeers, length, error }]` |
| DELETE | `TorrentSearch/Downloads/{infoHash}?deleteFiles=true` | `{ ok: true }` |
| GET | `TorrentSearch/Status` | stan źródeł torrentów |

Błędy zwracają `{ "error": "..." }`, gotowe do pokazania użytkownikowi: 403 = tylko dla adminów, 404 = wynik wygasł (trzeba wyszukać ponownie), 502 = agent niedostępny albo zły token, 503 = brak `TORRENT_AGENT_TOKEN` w kontenerze Jellyfina. Serwer nigdy nie zwraca 401 z powodu agenta, więc klient nie zostanie przez niego wylogowany.

Konfiguracja po stronie serwera (zmienne środowiskowe kontenera Jellyfina, ustawia je `docker-compose.yml`): `TORRENT_AGENT_URL` (domyślnie `http://127.0.0.1:8098`), `TORRENT_AGENT_TOKEN`, `TORRENT_ADMINS_ONLY`.
