#!/usr/bin/env bash
# Home PC (Arch Linux): our Jellyfin fork with the torrent search + torrent-app (the only place
# that downloads torrents) + SSH tunnel that publishes Jellyfin through a VPS.
# Builds whatever code is on this PC - nothing is fetched from GitHub. The code (this repo and the
# forks jellyfin + jellyfin-web, branch torrent-search) is copied here by deploy/pc/sync-to-pc.sh.
# Safe to run again - that is also how updates are installed.
#
#   sudo ./deploy/pc/setup-pc.sh
#
# Paths can be changed on the first run, e.g. sudo MEDIA_DIR=/mnt/hdd/filmy ./deploy/pc/setup-pc.sh
# (they are remembered in deploy/pc/.env).
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$REPO/deploy/pc"
ENV_FILE="$HERE/.env"

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33mUWAGA: %s\033[0m\n' "$*"; }
die() { printf '\033[1;31mBŁĄD: %s\033[0m\n' "$*" >&2; exit 1; }
env_get() { [[ -f $ENV_FILE ]] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 || true; }
env_set() { # replaces or appends KEY=value in .env
  if grep -q "^$1=" "$ENV_FILE"; then sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"; else echo "$1=$2" >> "$ENV_FILE"; fi
}
random_hex() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }

[[ $EUID -eq 0 ]] || die "uruchom przez sudo: sudo $0"
[[ -f /etc/arch-release ]] || die "ten skrypt jest dla Arch Linuksa"
OWNER=${SUDO_USER:-}
[[ -n $OWNER && $OWNER != root ]] || die "uruchom przez sudo ze zwykłego konta (pliki będą należeć do niego)"
PUID=$(id -u "$OWNER")
PGID=$(id -g "$OWNER")

# ---- settings: environment > deploy/pc/.env > default ----
MEDIA_DIR=${MEDIA_DIR:-$(env_get MEDIA_DIR)}
MEDIA_DIR=${MEDIA_DIR:-/srv/media/movies}
SERIES_DIR=${SERIES_DIR:-$(env_get SERIES_DIR)}
SERIES_DIR=${SERIES_DIR:-$(dirname "$MEDIA_DIR")/series}
JELLYFIN_DIR=${JELLYFIN_DIR:-$(env_get JELLYFIN_DIR)}
JELLYFIN_DIR=${JELLYFIN_DIR:-/srv/jellyfin}
APP_DATA_DIR=${APP_DATA_DIR:-$(env_get APP_DATA_DIR)}
APP_DATA_DIR=${APP_DATA_DIR:-/srv/torrent-app/data}
JELLYFIN_SRC=${JELLYFIN_SRC:-$(env_get JELLYFIN_SRC)}
JELLYFIN_SRC=${JELLYFIN_SRC:-$(dirname "$REPO")/jellyfin}
JELLYFIN_WEB_SRC=${JELLYFIN_WEB_SRC:-$(env_get JELLYFIN_WEB_SRC)}
JELLYFIN_WEB_SRC=${JELLYFIN_WEB_SRC:-$(dirname "$REPO")/jellyfin-web}
TUNNEL_HOST=${TUNNEL_HOST:-$(env_get TUNNEL_HOST)}
# an existing tunnel keeps its host when .env does not name one
TUNNEL_HOST=${TUNNEL_HOST:-$(sed -n 's/.*@\([^ ]*\)$/\1/p' /etc/systemd/system/jellyfin-tunnel.service 2>/dev/null | head -n 1)}
TUNNEL_USER=${TUNNEL_USER:-jftunnel}
TUNNEL_PORT=${TUNNEL_PORT:-18096} # on the VPS, bound to 127.0.0.1 only
BASE_URL=/jellyfin                # must match the nginx location on the VPS

step "Pakiety (docker, ssh)"
pacman -S --needed --noconfirm docker docker-compose docker-buildx openssh git
systemctl enable --now docker.service

step "Katalogi"
install -d -o "$PUID" -g "$PGID" "$MEDIA_DIR" "$SERIES_DIR" "$JELLYFIN_DIR" "$JELLYFIN_DIR/config" "$JELLYFIN_DIR/cache" "$APP_DATA_DIR"
echo "filmy: $MEDIA_DIR, seriale: $SERIES_DIR, Jellyfin: $JELLYFIN_DIR, torrent-app: $APP_DATA_DIR"

step "Konfiguracja $ENV_FILE"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
chown "$PUID:$PGID" "$ENV_FILE"
env_set PUID "$PUID"
env_set PGID "$PGID"
env_set MEDIA_DIR "$MEDIA_DIR"
env_set SERIES_DIR "$SERIES_DIR"
env_set JELLYFIN_SRC "$JELLYFIN_SRC"
env_set JELLYFIN_WEB_SRC "$JELLYFIN_WEB_SRC"
env_set JELLYFIN_DIR "$JELLYFIN_DIR"
env_set APP_DATA_DIR "$APP_DATA_DIR"
[[ -z $TUNNEL_HOST ]] || env_set TUNNEL_HOST "$TUNNEL_HOST"
[[ -n $(env_get SESSION_SECRET) ]] || env_set SESSION_SECRET "$(random_hex)"
[[ -n $(env_get AGENT_TOKEN) ]] || env_set AGENT_TOKEN "$(random_hex)"
grep -q '^JELLYFIN_API_KEY=' "$ENV_FILE" || env_set JELLYFIN_API_KEY ""

step "Jellyfin: adres $BASE_URL i zaufane proxy"
# Fresh install only - an existing network.xml is the admin's (Dashboard -> Networking).
NETWORK_XML="$JELLYFIN_DIR/config/config/network.xml"
if [[ ! -f $NETWORK_XML ]]; then
  install -d -o "$PUID" -g "$PGID" "$(dirname "$NETWORK_XML")"
  # 127.0.0.1 = the tunnel; trusting it makes Jellyfin take the client's IP from X-Forwarded-For
  # (otherwise every visitor from the internet would look like a local one).
  cat > "$NETWORK_XML" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<NetworkConfiguration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <BaseUrl>$BASE_URL</BaseUrl>
  <KnownProxies>
    <string>127.0.0.1</string>
  </KnownProxies>
</NetworkConfiguration>
EOF
  chown "$PUID:$PGID" "$NETWORK_XML"
  echo "utworzono $NETWORK_XML"
elif ! grep -q "<BaseUrl>$BASE_URL</BaseUrl>" "$NETWORK_XML"; then
  warn "Jellyfin ma inny Base URL niż $BASE_URL - ustaw go w Panel -> Sieć, inaczej VPS nie trafi."
else
  echo "bez zmian"
fi

step "Kod Jellyfina z wyszukiwarką"
# copied by deploy/pc/sync-to-pc.sh; the image takes the Jellyfin version from deploy/jellyfin/Dockerfile
[[ -f $JELLYFIN_SRC/Jellyfin.Api/Controllers/TorrentSearchController.cs ]] \
  || die "brak forka serwera w $JELLYFIN_SRC - skopiuj kod: deploy/pc/sync-to-pc.sh (na Macu)"
[[ -d $JELLYFIN_WEB_SRC/src/components/torrentsearch ]] \
  || die "brak forka weba w $JELLYFIN_WEB_SRC - skopiuj kod: deploy/pc/sync-to-pc.sh (na Macu)"
echo "serwer: $JELLYFIN_SRC ($(sed -n 's/.*AssemblyVersion("\(.*\)").*/\1/p' "$JELLYFIN_SRC/SharedVersion.cs"))"
echo "web:    $JELLYFIN_WEB_SRC ($(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$JELLYFIN_WEB_SRC/package.json"))"

# the plugin used before the fork - its endpoints would clash with the built-in ones
PLUGINS="$JELLYFIN_DIR/config/plugins"
if compgen -G "$PLUGINS/TorrentSearch_*" >/dev/null; then
  rm -rf "$PLUGINS"/TorrentSearch_* "$PLUGINS/configurations/Jellyfin.Plugin.TorrentSearch.xml"
  echo "usunięto stary plugin Torrent Search"
fi

step "Kontenery: jellyfin + torrent-app (pierwszy build Jellyfina trwa ~10 min)"
cd "$HERE"
# A new Jellyfin version migrates its database on the first start, one way - keep a copy of the
# config (without the re-downloadable metadata) to be able to go back.
JF_VERSION=$(sed -n 's/^ARG JELLYFIN_VERSION=//p' "$REPO/deploy/jellyfin/Dockerfile")
VERSION_FILE="$JELLYFIN_DIR/.version"
if [[ -d $JELLYFIN_DIR/config/data && $(cat "$VERSION_FILE" 2>/dev/null) != "$JF_VERSION" ]]; then
  BACKUP="$JELLYFIN_DIR/backup-$(cat "$VERSION_FILE" 2>/dev/null || echo old)-$(date +%Y%m%d-%H%M).tar.gz"
  docker compose stop jellyfin 2>/dev/null || true
  tar -czf "$BACKUP" -C "$JELLYFIN_DIR" --exclude=config/metadata config || die "nie udało się zrobić kopii $BACKUP"
  echo "kopia konfiguracji Jellyfina przed przejściem na $JF_VERSION: $BACKUP"
fi
docker compose up -d --build
echo "$JF_VERSION" > "$VERSION_FILE"
docker compose ps

# Libraries are created in the wizard; older installs only had "Filmy", so add "Seriale" when
# the API key is already in .env.
API_KEY=$(env_get JELLYFIN_API_KEY)
JF=http://127.0.0.1:8096$BASE_URL
if [[ -n $API_KEY ]]; then
  for _ in $(seq 1 60); do curl -fs "$JF/System/Info/Public" >/dev/null && break; sleep 2; done
  if ! curl -fsS -H "Authorization: MediaBrowser Token=\"$API_KEY\"" "$JF/Library/VirtualFolders" | grep -q '/data/tvshows'; then
    curl -fsS -X POST -H "Authorization: MediaBrowser Token=\"$API_KEY\"" -H 'Content-Type: application/json' -d '{"LibraryOptions":{}}' \
      "$JF/Library/VirtualFolders?name=Seriale&collectionType=tvshows&paths=%2Fdata%2Ftvshows&refreshLibrary=true" \
      && echo "dodano bibliotekę Seriale (/data/tvshows)" || warn "nie udało się dodać biblioteki Seriale - dodaj ją ręcznie"
  fi
fi

if [[ -z $TUNNEL_HOST ]]; then
  step "Tunel SSH"
  echo "pominięty: brak TUNNEL_HOST (domena VPS-a, np. TUNNEL_HOST=vps.example.com w deploy/pc/.env)"
else
step "Tunel SSH do $TUNNEL_HOST"
TUNNEL_HOME=/var/lib/jellyfin-tunnel
KEY="$TUNNEL_HOME/id_ed25519"
id jellyfin-tunnel &>/dev/null || useradd --system --home-dir "$TUNNEL_HOME" --create-home --shell /usr/bin/nologin jellyfin-tunnel
[[ -f $KEY ]] || runuser -u jellyfin-tunnel -- ssh-keygen -q -t ed25519 -N '' -C "jellyfin-tunnel@$(cat /etc/hostname 2>/dev/null || echo pc)" -f "$KEY"

cat > /etc/systemd/system/jellyfin-tunnel.service <<EOF
[Unit]
Description=Tunel SSH: $TUNNEL_HOST 127.0.0.1:$TUNNEL_PORT -> Jellyfin na tym PC
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=jellyfin-tunnel
ExecStart=/usr/bin/ssh -N -T -i $KEY \\
  -o BatchMode=yes -o ExitOnForwardFailure=yes \\
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \\
  -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$TUNNEL_HOME/known_hosts \\
  -R 127.0.0.1:$TUNNEL_PORT:127.0.0.1:8096 $TUNNEL_USER@$TUNNEL_HOST
Restart=always
RestartSec=15

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable jellyfin-tunnel.service
systemctl restart jellyfin-tunnel.service
fi

step "Agent Claude (usługa użytkownika torrent-agent)"
# Runs `claude -p` with the "pobieranie" skill for jobs typed into the Jellyfin search; needs Claude Code
# installed and logged in on $OWNER's account. Restarted on every run, so it picks up new runner code.
OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6)
if runuser -u "$OWNER" -- bash -lc 'command -v claude' >/dev/null 2>&1 || [[ -x $OWNER_HOME/.local/bin/claude ]]; then
  install -D -m 644 -o "$OWNER" -g "$PGID" "$HERE/torrent-agent.service" "$OWNER_HOME/.config/systemd/user/torrent-agent.service"
  chown "$OWNER:$PGID" "$OWNER_HOME/.config" "$OWNER_HOME/.config/systemd" "$OWNER_HOME/.config/systemd/user"
  loginctl enable-linger "$OWNER"
  systemctl --user -M "$OWNER@" daemon-reload
  systemctl --user -M "$OWNER@" enable torrent-agent.service >/dev/null
  systemctl --user -M "$OWNER@" restart torrent-agent.service
  echo "działa; logi: journalctl --user -u torrent-agent -f"
else
  echo "pominięte: $OWNER nie ma claude (Claude Code); wyszukiwarka zadziała w trybie „Ręcznie”"
fi

LAN_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')
LAN_IP=${LAN_IP:-<ip-tego-pc>}

step "Gotowe"
cat <<EOF
1. Kreator Jellyfina: http://$LAN_IP:8096$BASE_URL
   Biblioteki: "Filmy" -> /data/movies (typ Filmy), "Seriale" -> /data/tvshows (typ Seriale).
2. Panel -> Klucze API -> "+" -> skopiuj klucz do $ENV_FILE (JELLYFIN_API_KEY=...), potem:
     cd $HERE && sudo docker compose up -d
3. Tunel: na VPS-ie uruchom deploy/vps/setup-vps.sh z tym kluczem publicznym:

$(cat "$KEY.pub")

   Stan tunelu: systemctl status jellyfin-tunnel  (dopóki VPS nie zna klucza, ponawia co 15 s)
4. Wyszukiwarka torrentów jest na stronie głównej Jellyfina (web) i pod "Torrenty" w aplikacji
   Jellyfin Torrent na Fire TV. Własne UI torrent-app: http://$LAN_IP:8098
   Tryb "Claude" w webie: przy pierwszej instalacji uruchom raz \`claude\` w $REPO
   (zaufanie do katalogu), potem: systemctl --user restart torrent-agent
EOF
