#!/usr/bin/env bash
# VPS: publishes the home PC's Jellyfin at https://<your domain>/jellyfin/.
# Only forwards traffic - no torrents and no media on this server.
#   - user jftunnel that may only open a reverse tunnel to 127.0.0.1:18096 (no shell, no -L)
#   - nginx location /jellyfin/ -> 127.0.0.1:18096
# Run as root on the VPS with the public key printed by setup-pc.sh:
#   ./setup-vps.sh "ssh-ed25519 AAAA... jellyfin-tunnel@pc"
# Safe to run again (e.g. with a new key).
set -euo pipefail

TUNNEL_USER=jftunnel
TUNNEL_PORT=18096
NGINX_CONF=/etc/nginx/nginx.conf
NGINX_SNIPPET=/etc/nginx/snippets/jellyfin-tunnel.conf
# the new location goes right after this line of your domain's server block (NGINX_ANCHOR to override)
NGINX_ANCHOR=${NGINX_ANCHOR:-'location = /torrent { return 301 /torrent/; }'}
SSHD_CONF=/etc/ssh/sshd_config
HERE=$(cd "$(dirname "$0")" && pwd)
STAMP=$(date +%Y%m%d%H%M%S)

step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
die() { printf '\033[1;31mBŁĄD: %s\033[0m\n' "$*" >&2; exit 1; }

PUBKEY=${1:-}
[[ $EUID -eq 0 ]] || die "uruchom jako root"
[[ $PUBKEY =~ ^ssh-(ed25519|rsa)\ [A-Za-z0-9+/=]+ ]] || die "podaj klucz publiczny tunelu (wypisał go setup-pc.sh) w cudzysłowie"

step "Użytkownik $TUNNEL_USER"
if ! id "$TUNNEL_USER" &>/dev/null; then
  useradd --create-home --shell /usr/sbin/nologin "$TUNNEL_USER"
  # '*' = no password, but not "locked" (a locked account can't log in with a key either)
  usermod -p '*' "$TUNNEL_USER"
fi
SSH_DIR=$(getent passwd "$TUNNEL_USER" | cut -d: -f6)/.ssh
install -d -m 700 -o "$TUNNEL_USER" -g "$TUNNEL_USER" "$SSH_DIR"
echo "restrict,port-forwarding $PUBKEY" > "$SSH_DIR/authorized_keys"
chown "$TUNNEL_USER:$TUNNEL_USER" "$SSH_DIR/authorized_keys"
chmod 600 "$SSH_DIR/authorized_keys"

step "sshd: $TUNNEL_USER może tylko -R 127.0.0.1:$TUNNEL_PORT"
if ! grep -q "^Match User $TUNNEL_USER\$" "$SSHD_CONF"; then
  cp "$SSHD_CONF" "$SSHD_CONF.bak-jellyfin-$STAMP"
  cat >> "$SSHD_CONF" <<EOF

# Tunnel from the home PC's Jellyfin (torrent-app/deploy/vps/setup-vps.sh)
Match User $TUNNEL_USER
  AllowTcpForwarding remote
  PermitListen 127.0.0.1:$TUNNEL_PORT
  PermitOpen none
  GatewayPorts no
  X11Forwarding no
  AllowAgentForwarding no
  PermitTTY no
  PasswordAuthentication no
  ForceCommand /usr/sbin/nologin
  ClientAliveInterval 30
  ClientAliveCountMax 3
EOF
  if ! sshd -t; then
    cp "$SSHD_CONF.bak-jellyfin-$STAMP" "$SSHD_CONF"
    die "sshd -t nie przeszedł - przywrócono $SSHD_CONF"
  fi
  systemctl reload sshd
fi
sshd -T -C "user=$TUNNEL_USER,host=pc,addr=127.0.0.2" | grep -Ei '^(allowtcpforwarding|permitlisten|permitopen) '

step "nginx: /jellyfin/ -> 127.0.0.1:$TUNNEL_PORT"
install -d /etc/nginx/snippets
install -m 644 "$HERE/jellyfin.nginx.conf" "$NGINX_SNIPPET"
if ! grep -qF "include $NGINX_SNIPPET;" "$NGINX_CONF"; then
  [[ $(grep -cF "$NGINX_ANCHOR" "$NGINX_CONF") == 1 ]] \
    || die "nie znalazłem w $NGINX_CONF dokładnie jednej linii '$NGINX_ANCHOR' - dodaj ręcznie 'include $NGINX_SNIPPET;' w bloku server swojej domeny (443)"
  cp "$NGINX_CONF" "$NGINX_CONF.bak-jellyfin-$STAMP"
  awk -v anchor="$NGINX_ANCHOR" -v line="    include $NGINX_SNIPPET;" \
    '{ print } index($0, anchor) { print "\n    # Jellyfin z domowego PC (tunel jftunnel, torrent-app/deploy/vps)"; print line }' \
    "$NGINX_CONF.bak-jellyfin-$STAMP" > "$NGINX_CONF"
fi
if ! nginx -t; then
  [[ -f $NGINX_CONF.bak-jellyfin-$STAMP ]] && cp "$NGINX_CONF.bak-jellyfin-$STAMP" "$NGINX_CONF"
  die "nginx -t nie przeszedł - przywrócono $NGINX_CONF"
fi
systemctl reload nginx

step "Sprawdzenie"
if curl -fsS -m 5 "http://127.0.0.1:$TUNNEL_PORT/jellyfin/System/Info/Public"; then
  echo
  echo "Tunel działa: https://<twoja domena>/jellyfin/"
else
  echo "Tunelu jeszcze nie ma - PC łączy się co 15 s (na PC: systemctl status jellyfin-tunnel)."
fi
