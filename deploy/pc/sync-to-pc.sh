#!/usr/bin/env bash
# Run on the Mac: copies the code to the home PC over ssh - this repo and the Jellyfin forks
# (jellyfin, jellyfin-web; next to this repo, branch torrent-search) - exactly as they are
# here, including uncommitted changes. Then on the PC: sudo ./deploy/pc/setup-pc.sh
#
#   ./deploy/pc/sync-to-pc.sh            # host "pc" from ~/.ssh/config, into ~/Projekty on the PC
#   PC=user@host PC_DIR=src ./deploy/pc/sync-to-pc.sh
#
# Secrets (.env), downloads and build output are never sent, and what the PC keeps there
# (deploy/pc/.env above all) is left alone.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
PC=${PC:-pc}
PC_DIR=${PC_DIR:-Projekty}
JELLYFIN_SRC=${JELLYFIN_SRC:-$(dirname "$REPO")/jellyfin}
JELLYFIN_WEB_SRC=${JELLYFIN_WEB_SRC:-$(dirname "$REPO")/jellyfin-web}

EXCLUDES=(
  --exclude=.git --exclude=.idea --exclude=.DS_Store --exclude='._*'
  --exclude=.env --exclude=node_modules --exclude=dist --exclude=bin --exclude=obj
  --exclude=/data --exclude=/deploy/dev/.data
)

sync() { # sync <local dir> <name on the PC>
  [[ -d $1 ]] || { echo "BŁĄD: brak $1" >&2; exit 1; }
  echo "==> $2 ($(git -C "$1" describe --tags --always --dirty 2>/dev/null || echo bez gita))"
  # --delete keeps the PC copy identical; excluded paths are not deleted there
  rsync -rlptz --delete "${EXCLUDES[@]}" "$1/" "$PC:$PC_DIR/$2/"
}

ssh "$PC" "mkdir -p $PC_DIR"
sync "$REPO" torrent-app
sync "$JELLYFIN_SRC" jellyfin
sync "$JELLYFIN_WEB_SRC" jellyfin-web

echo
echo "Gotowe. Na PC: cd ~/$PC_DIR/torrent-app && sudo ./deploy/pc/setup-pc.sh"
