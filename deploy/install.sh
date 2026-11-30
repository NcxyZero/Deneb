#!/usr/bin/env bash
# Installs or updates Deneb on a Linux server with systemd, from this checkout. Run it as root:
#
#   bash deploy/install.sh
#
# It needs Node.js 22.18 or newer. It builds a new release in /opt/deneb/releases, switches to it and waits until it
# answers; when it does not, the previous release comes back. The data (/var/lib/deneb) and the settings
# (/etc/deneb/deneb.env) are never replaced.
set -euo pipefail
umask 022

ROOT=/opt/deneb
ENV_FILE=/etc/deneb/deneb.env
KEEP_RELEASES=5
READY_SECONDS=30

log() { printf '[deneb] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

[[ $(id -u) -eq 0 ]] || die "run as root"
command -v node >/dev/null || die "Node.js is missing (22.18 or newer)"
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)' \
  || die "Node.js 22.18 or newer is needed, this is $(node --version)"
source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
[[ -f $source_dir/package-lock.json ]] || die "$source_dir is not a checkout of Deneb"

# the user and the settings
id deneb >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin deneb
install -d -m 755 "$ROOT" "$ROOT/releases"
install -d -m 750 -o root -g deneb /etc/deneb
if [[ ! -e $ENV_FILE ]]; then
  # (port 443 may belong to another program, and port 80 is only taken while a certificate is checked)
  (umask 077; cat > "$ENV_FILE") <<'EOF'
# The settings of Deneb (all of them: .env.example in the repository). After a change: systemctl restart deneb
DENEB_MODE=tls
DENEB_HTTPS_PORT=8443
DENEB_HTTP_PORT=80
DENEB_HTTP_ALWAYS=0
# 1: the panel and AI agents only work from DENEB_ALLOWED_IPS (game servers always work)
DENEB_ONLY_ALLOWED_IPS=0
#DENEB_ALLOWED_IPS=203.0.113.10, 198.51.100.0/24
# The public IP address of this server (you accept the Let's Encrypt agreement: https://letsencrypt.org/repository/);
# used on the first start only, later addresses are added in the panel
#DENEB_ADDRESSES=203.0.113.10
EOF
  log "created $ENV_FILE: check it, then run this script again"
  exit 0
fi

# the release
release=$ROOT/releases/$(date -u +%Y%m%dT%H%M%SZ)
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
log "building"
tar -C "$source_dir" --exclude=./node_modules --exclude=./dist --exclude=./data --exclude=./.git --exclude=./.env -cf - . | tar -C "$build" -xf -
(cd "$build" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error </dev/null && npm run build --silent </dev/null) \
  || die "the build failed (nothing was changed)"
mv "$build/dist" "$release"
chown -R root:root "$release"
chmod -R u=rwX,go=rX "$release"

install -m 644 "$source_dir/deploy/deneb.service" /etc/systemd/system/deneb.service
systemctl daemon-reload

# the switch
previous=$(readlink "$ROOT/current" || true)
switch_to() {
  ln -sfn "$1" "$ROOT/current.next"
  mv -Tf "$ROOT/current.next" "$ROOT/current"
  systemctl enable --quiet deneb
  systemctl restart deneb
}
setting() { (set -a; . "$ENV_FILE"; set +a; printf '%s' "${!1:-$2}"); }
is_ready() {
  local url
  if [[ $(setting DENEB_MODE tls) == proxy ]]; then url=http://127.0.0.1:$(setting DENEB_HTTP_PORT 8080)/health
  else url=https://127.0.0.1:$(setting DENEB_HTTPS_PORT 8443)/health; fi
  for _ in $(seq "$READY_SECONDS"); do
    # (-k: from here there is no certificate for 127.0.0.1)
    if systemctl is-active --quiet deneb && curl -kfsS -m 2 "$url" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

switch_to "$release"
if ! is_ready; then
  journalctl -u deneb -n 30 --no-pager >&2 || true
  if [[ -n $previous && -d $previous ]]; then
    switch_to "$previous"
    rm -rf "$release"
    die "the new release did not start; the previous one is back ($previous)"
  fi
  die "Deneb did not start (see above; settings: $ENV_FILE)"
fi

# the last releases stay
find "$ROOT/releases" -mindepth 1 -maxdepth 1 -type d | sort -r | tail -n +$((KEEP_RELEASES + 1)) | xargs -r rm -rf --
log "Deneb is running. Its log, with the setup code of the first start: journalctl -u deneb"
log "Open the firewall for the HTTPS port and port 80, for example: ufw allow $(setting DENEB_HTTPS_PORT 8443)/tcp && ufw allow 80/tcp"
