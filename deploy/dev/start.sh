#!/usr/bin/env bash
# Starts the local test stack (docker-compose.yml next to this file) and prepares it like setup-pc.sh
# does on the PC: Base URL /jellyfin, the Jellyfin fork with the torrent search (built from
# ../jellyfin and ../jellyfin-web next to this repo), and on the first run the Jellyfin wizard
# (admin account, "Filmy" and "Seriale" libraries, API key for torrent-app).
# Credentials of the test admin end up in deploy/dev/.env. Safe to run again.
#   ./deploy/dev/start.sh          start / update
#   ./deploy/dev/start.sh --reset  wipe .data and start from scratch
set -euo pipefail
cd "$(dirname "$0")"

DATA=.data
JF=http://127.0.0.1:8096/jellyfin
CLIENT='MediaBrowser Client="dev-start", Device="script", DeviceId="dev-start", Version="1"'

env_get() { [[ -f .env ]] && sed -n "s/^$1=//p" .env | tail -n 1 || true; }
env_set() { if grep -q "^$1=" .env; then sed -i.bak "s|^$1=.*|$1=$2|" .env && rm -f .env.bak; else echo "$1=$2" >> .env; fi; }
random_hex() { od -An -tx1 -N"${1:-32}" /dev/urandom | tr -d ' \n'; }
json_field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }

if [[ ${1:-} == --reset ]]; then
  docker compose down 2>/dev/null || true
  rm -rf "$DATA" .env
fi

touch .env
[[ -n $(env_get SESSION_SECRET) ]] || env_set SESSION_SECRET "$(random_hex)"
[[ -n $(env_get AGENT_TOKEN) ]] || env_set AGENT_TOKEN "$(random_hex)"
[[ -n $(env_get JELLYFIN_USER) ]] || env_set JELLYFIN_USER admin
[[ -n $(env_get JELLYFIN_PASSWORD) ]] || env_set JELLYFIN_PASSWORD "$(random_hex 8)"
AGENT_TOKEN=$(env_get AGENT_TOKEN)
mkdir -p "$DATA/config/config" "$DATA/cache" "$DATA/movies" "$DATA/series" "$DATA/app"

[[ -f $DATA/config/config/network.xml ]] || cat > "$DATA/config/config/network.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<NetworkConfiguration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <BaseUrl>/jellyfin</BaseUrl>
</NetworkConfiguration>
EOF

# the plugin used before the fork - its endpoints would clash with the built-in ones
rm -rf "$DATA/config/plugins"/TorrentSearch_* "$DATA/config/plugins/configurations/Jellyfin.Plugin.TorrentSearch.xml"

echo "==> containers"
JELLYFIN_WAS_RUNNING=$(docker compose ps -q jellyfin 2>/dev/null || true)
docker compose up -d --build
[[ -z $JELLYFIN_WAS_RUNNING ]] || docker compose restart jellyfin
for _ in $(seq 1 60); do curl -fs "$JF/System/Info/Public" >/dev/null && break; sleep 2; done
INFO=$(curl -fsS "$JF/System/Info/Public")

if [[ $INFO == *'"StartupWizardCompleted":false'* ]]; then
  echo "==> Jellyfin wizard"
  USER_NAME=$(env_get JELLYFIN_USER)
  USER_PASSWORD=$(env_get JELLYFIN_PASSWORD)
  curl -fsS -X POST "$JF/Startup/Configuration" -H 'Content-Type: application/json' \
    -d '{"UICulture":"pl","MetadataCountryCode":"PL","PreferredMetadataLanguage":"pl"}'
  curl -fsS "$JF/Startup/User" >/dev/null
  curl -fsS -X POST "$JF/Startup/User" -H 'Content-Type: application/json' \
    -d "{\"Name\":\"$USER_NAME\",\"Password\":\"$USER_PASSWORD\"}"
  curl -fsS -X POST "$JF/Startup/Complete"
  TOKEN=$(curl -fsS -X POST "$JF/Users/AuthenticateByName" -H 'Content-Type: application/json' -H "Authorization: $CLIENT" \
    -d "{\"Username\":\"$USER_NAME\",\"Pw\":\"$USER_PASSWORD\"}" | json_field AccessToken)
  AUTH="Authorization: MediaBrowser Token=\"$TOKEN\""
  curl -fsS -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{"LibraryOptions":{}}' \
    "$JF/Library/VirtualFolders?name=Filmy&collectionType=movies&paths=%2Fdata%2Fmovies&refreshLibrary=false"
  curl -fsS -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{"LibraryOptions":{}}' \
    "$JF/Library/VirtualFolders?name=Seriale&collectionType=tvshows&paths=%2Fdata%2Ftvshows&refreshLibrary=false"
  curl -fsS -X POST -H "$AUTH" "$JF/Auth/Keys?app=torrent-app"
  env_set JELLYFIN_API_KEY "$(curl -fsS -H "$AUTH" "$JF/Auth/Keys" | json_field AccessToken)"
  docker compose up -d torrent-app # picks up JELLYFIN_API_KEY
fi

# stacks set up before series support have no "Seriale" library yet
KEY=$(env_get JELLYFIN_API_KEY)
if [[ -n $KEY ]] && ! curl -fsS -H "Authorization: MediaBrowser Token=\"$KEY\"" "$JF/Library/VirtualFolders" | grep -q '/data/tvshows'; then
  echo "==> biblioteka Seriale"
  curl -fsS -X POST -H "Authorization: MediaBrowser Token=\"$KEY\"" -H 'Content-Type: application/json' -d '{"LibraryOptions":{}}' \
    "$JF/Library/VirtualFolders?name=Seriale&collectionType=tvshows&paths=%2Fdata%2Ftvshows&refreshLibrary=false"
fi

cat <<EOF

Jellyfin:   http://localhost:8096/jellyfin   (login: $(env_get JELLYFIN_USER), hasło: JELLYFIN_PASSWORD w deploy/dev/.env)
Emulator:   http://10.0.2.2:8096/jellyfin
torrent-app: http://localhost:8098
Stop:       docker compose -f deploy/dev/docker-compose.yml down
EOF
