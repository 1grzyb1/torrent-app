# torrent-app

Domowe pobieranie filmów i seriali do Jellyfina, z agentem Claude Code.

Wpisujesz tytuł w Jellyfinie. Claude Code na domowym PC sam rozpoznaje, czy to film, czy serial, szuka wydań i pokazuje kilka propozycji z uwagami. Po wybraniu jednej pobiera ją do biblioteki i dogrywa napisy angielskie i polskie, zsynchronizowane z plikiem.

```
Jellyfin (web) ──REST──► torrent-app ◄──long-poll── agent-runner.py ──► claude -p (skill „pobieranie”)
                              ▲                                              │
                              └──────────── MCP „ui” (/mcp/<zadanie>) ───────┘
```

- **torrent-app** (Node.js, Express, WebTorrent) wyszukuje w kilku źródłach, pobiera, szuka napisów i trzyma zadania agenta. Ma też własne proste UI.
- **Fork Jellyfina** (serwer i web) dodaje endpointy `/TorrentSearch/*` i sekcję „Pobierz z Claude” na stronie głównej.
- **`deploy/pc/agent-runner.py`** uruchamia Claude Code dla każdej fazy zadania. Claude rozmawia z UI przez serwer MCP wystawiany przez torrent-app i może uruchamiać tylko `deploy/pc/pobierz.py`.
- **`.claude/skills/pobieranie/`** to skill z zasadami wyboru wydań i napisów.
- **Tunel SSH na VPS** (opcjonalnie) wystawia Jellyfina z domu do internetu. Nic nie jest pobierane na VPS-ie.

Instalacja, konfiguracja, API i rozwiązywanie problemów: [docs/SETUP-PC.md](docs/SETUP-PC.md).

## Szybki start (lokalnie)

```bash
npm install
AGENT_TOKEN=$(openssl rand -hex 32) SESSION_SECRET=$(openssl rand -hex 32) node server.js
```

Cały stos z Jellyfinem w Dockerze: `deploy/dev/start.sh`. Wymaga checkoutów forków Jellyfina obok tego repo.

## Uwaga

Projekt jest do użytku prywatnego. Pobieraj tylko treści, do których masz prawa.
