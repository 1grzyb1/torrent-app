---
name: pobieranie
description: Pobieranie filmów i seriali do Jellyfina na domowym PC (torrent-app) razem z napisami, najczęściej polskimi. Użyj, gdy użytkownik prosi o pobranie filmu albo serialu, pyta, co się pobiera, chce anulować pobieranie albo dodać/naprawić napisy (przesunięte, brak polskich).
---

# Pobieranie filmów i seriali

Wszystko robi `deploy/pc/pobierz.py` (Python, bez zależności). Działa **tylko na domowym PC** (Arch Linux), bo rozmawia z torrent-app i Jellyfinem na `127.0.0.1`.
- Na PC (np. sesja Remote Control z telefonu): `./deploy/pc/pobierz.py ...` w `~/Projekty/torrent-app`.
- Z Maca: `ssh pc '~/Projekty/torrent-app/deploy/pc/pobierz.py ...'`.

**Nigdy nie pobieraj torrentów na VPS-ie** (blokady hostingu). Tylko PC.

## Film

1. Szukaj z rokiem, to odsiewa śmieci: `./deploy/pc/pobierz.py szukaj "Heat 1995"`.
2. Wybierz sam, bez dopytywania, chyba że nic nie pasuje albo tytuł jest niejednoznaczny (remake, kilka filmów o tej nazwie):
   - właściwy film i rok (uważaj na sequele, „Maverick” przy „Top Gun 1986” itd.),
   - 1080p, rozmiar 1,5–15 GB, dużo seedów (min. kilka); WEB-DL/BluRay, a nie CAM/HDCAM/TS/HDTS,
   - x264 albo x265 jest OK (Fire TV gra oba); unikaj 2160p/DV/HDR, chyba że ktoś prosi o 4K.
3. `./deploy/pc/pobierz.py pobierz <nr>` (numer z ostatniego wyszukiwania).
4. `./deploy/pc/pobierz.py status`: postęp, prędkość, zostały czas. Gdy status to `done`, plik jest w bibliotece „Filmy”, a Jellyfin indeksuje go do ok. minuty.

## Serial

To samo z `--serial`: `szukaj "The Dropout S01" --serial`, potem `pobierz <nr>` (rodzaj zapamiętuje się z wyszukiwania). Szukaj całych sezonów (`S01`, „Season 1”, „COMPLETE”), nie pojedynczych odcinków. Trafia do biblioteki „Seriale”.

## Napisy

Po pobraniu (status `done` i chwila na indeksowanie) sprawdź napisy w pliku i dograj brakujące:

```bash
./deploy/pc/pobierz.py napisy "Heat"          # fragment tytułu albo ścieżki
./deploy/pc/pobierz.py napisy --wszystkie     # wszystko w bibliotece bez polskich napisów
```

- Domyślnie polskie (`--jezyk eng` = angielskie). Filmy i odcinki, które mają już napisy w tym języku (w pliku albo obok), są pomijane; `--nadpisz` je zastępuje.
- Skrypt bierze numer IMDb z Jellyfina, szuka na OpenSubtitles.org, usuwa reklamy i **sprawdza synchronizację** z angielską ścieżką w pliku (albo z `.eng.srt` obok), także różnicę klatkażu 25/23,976. Jeśli napisy nie pasują, próbuje następnych. Plik zapisuje obok filmu jako `<nazwa>.pol.srt` i odświeża pozycję w Jellyfinie.
- Jellyfin pokazuje polskie tytuły („The Dropout” to „Zepsuta krew”), więc szukaj też po fragmencie ścieżki, czyli nazwie torrenta.
- „Jellyfin nie zna numeru IMDb”: pozycja źle dopasowana; trzeba ją poprawić w Jellyfinie (Identyfikuj).
- „nie pasuje do tej wersji pliku” albo brak napisów: powiedz to wprost. Nie wgrywaj niedopasowanych.
- Użytkownik mówi, że napisy są przesunięte: najpierw sprawdź, czy nie oglądał przed wgraniem poprawionych (Fire TV wczytuje napisy przy starcie odtwarzania), potem `napisy "<tytuł>" --nadpisz`.

## Tryb UI (zadanie z wyszukiwarki w Jellyfinie)

Gdy prompt zaczyna się od „Zadanie <id> z wyszukiwarki w Jellyfinie”, uruchomił Cię `deploy/pc/agent-runner.py` bez człowieka przy terminalu. Użytkownik widzi tylko UI w Jellyfinie i rozmawia z Tobą przez narzędzia MCP serwera `ui` (torrent-app). Nie zadawaj pytań w tekście, bo nikt ich nie przeczyta. Działasz już na PC, w katalogu projektu. Dozwolone są tylko narzędzia `ui`, `sleep` i polecenia `./deploy/pc/pobierz.py ...` wywołane wprost: bez `ssh`, `cd`, nawiasów, `||`/`&&` i przekierowań. Każde inne polecenie zostanie odrzucone. Zadanie ma trzy fazy, każda to osobne uruchomienie tej samej rozmowy:

1. **Wyszukiwanie**: UI nie pyta, czy to film, czy serial. Rozpoznaj to sam (sezon/odcinek w zapytaniu albo znany tytuł serialu → serial; gdy nie wiesz, sprawdź oba). `szukaj "..." --json` (wyniki z `id`), dla seriali z `--serial`. Wybierz według zasad z sekcji „Film” albo „Serial” i wywołaj `zaproponuj` z 1–5 kandydatami: `id`, `film` (tytuł i rok, dla serialu też sezon), `rodzaj` (`film` albo `serial`, decyduje o bibliotece), `uwagi` (jakość, rozmiar, dlaczego). Najlepszy idzie jako `polecany`. Gdy tytuł jest niejednoznaczny, daj po kandydacie z każdego filmu i napisz to w `komentarz`. Gdy nic nie pasuje, wywołaj `nie_znaleziono`. **Niczego nie pobieraj** i zakończ turę.
2. **Pobieranie** (po potwierdzeniu w UI): `pobierz <id> [--serial]` (`--serial`, gdy wybrany kandydat to serial; prompt to podaje), potem `pobieranie_rozpoczete` z infoHash z wyjścia i koniec. Na koniec pobierania nie czekasz: torrent-app wznowi rozmowę sam.
3. **Napisy** (po pobraniu i zaindeksowaniu): najpierw `napisy "<nazwa torrenta>" --jezyk eng`, potem `--jezyk pol`. Polskie synchronizują się do angielskiej ścieżki w pliku albo do `.eng.srt` z pierwszego kroku. Na koniec `zakoncz` z wynikiem dla obu języków. Napisy, które nie pasują do pliku, to nie sukces: `ok: false` i opis.

Postęp dłuższych kroków zgłaszaj przez `postep`. Gdy nie da się dokończyć zadania, wywołaj `blad` z opisem po polsku.

## Anulowanie

`./deploy/pc/pobierz.py anuluj <początek infoHash>` (z `status`) przerywa i usuwa pobrane części. Zapytaj, zanim to zrobisz, jeśli plik pobrał się już w dużej części.

## Gdy coś nie działa

- `torrent-app nie odpowiada`: kontenery: `sudo docker compose -f ~/Projekty/torrent-app/deploy/pc/docker-compose.yml ps` (sudo wymaga hasła użytkownika; nie wpisuj go, poproś użytkownika).
- Wyszukiwanie nic nie znajduje dla popularnego tytułu: źródła torrentów mogły zmienić adresy, patrz skill `aktualizacja`.
- Pobieranie wisi na `metadata` bez peerów: wybierz inny wynik z większą liczbą seedów i anuluj stary.
