#!/usr/bin/env bash
# One-command installer for node-base-server on a Debian/Ubuntu VPS with systemd.
#
#   git clone https://github.com/<owner>/node-base-server.git /var/www/mysite
#   sudo bash /var/www/mysite/deploy/install.sh
#
# It asks a few questions, then: checks or installs Node 24, runs setup.js, creates a system user and a
# systemd unit, writes an nginx site for ONE domain (never touching other sites), gets a Let's Encrypt
# certificate, installs the chosen modules and checks /health. Safe to run again.
#
# Without questions (CI, scripts): set the variables below and pass --yes. Variables:
#   NBS_DOMAIN, NBS_PORT, NBS_LANGS, NBS_DEFAULT_LANG, NBS_ADMIN_LOGIN, ADMIN_PASSWORD (empty: generated),
#   NBS_NGINX=yes|no, NBS_CERT=yes|no, NBS_EMAIL, NBS_MODULES="pages files", NBS_SERVICE, NBS_USER,
#   NBS_SITE_URL (only with NBS_NGINX=no), NBS_NGINX_REPLACE=yes (replace an existing config of the domain,
#   a copy is kept in /root).
# Flags: --yes (take defaults, no questions), --dry-run (print what would change), --help.
set -Eeuo pipefail
trap 'echo "ERROR: a command failed at line $LINENO" >&2' ERR

APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
DRY_RUN=${DRY_RUN:-0}
ASSUME_YES=${NBS_YES:-0}
MODULE_BASE=${NBS_MODULE_BASE:-https://github.com/official-fedorenko/node-base-server-}
MARK="managed by node-base-server deploy/install.sh"

for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --help|-h) sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $arg (see --help)" >&2; exit 2 ;;
  esac
done

say()  { printf '\n==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
run()  { if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] %s\n' "$*"; else "$@"; fi; }
# put <path> [mode]: writes stdin to the file
put() {
  if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] write %s:\n' "$1"; sed 's/^/    /'
  else cat > "$1"; if [ -n "${2:-}" ]; then chmod "$2" "$1"; fi; fi
}

# Values saved by a previous run become the defaults.
SAVED_DOMAIN= SAVED_PORT= SAVED_SERVICE= SAVED_USER= SAVED_LANGS= SAVED_DEFAULT_LANG= SAVED_ADMIN_LOGIN=
SAVED_NGINX= SAVED_MODULES=
if [ -f "$APP_DIR/.deploy" ]; then
  # shellcheck disable=SC1091
  . "$APP_DIR/.deploy"
fi

interactive() { [ -t 0 ] && [ "$ASSUME_YES" != 1 ]; }

# ask VAR "Question" "default": keeps a value that is already set
ask() {
  local var=$1 q=$2 def=${3:-} reply=
  if [ -n "${!var:-}" ]; then return 0; fi
  if interactive; then
    read -r -p "$q${def:+ [$def]}: " reply || reply=
    printf -v "$var" '%s' "${reply:-$def}"
  else
    printf -v "$var" '%s' "$def"
  fi
}

# confirm "Question" y|n: asks only in a terminal; otherwise (or with --yes) the default applies
confirm() {
  local q=$1 def=${2:-n} reply=
  if interactive; then
    read -r -p "$q [$([ "$def" = y ] && echo Y/n || echo y/N)]: " reply || reply=
    reply=${reply:-$def}
    [ "${reply,,}" = y ] || [ "${reply,,}" = yes ]
  else
    [ "$def" = y ]
  fi
}

APT_UPDATED=0
apt_install() {
  command -v apt-get >/dev/null 2>&1 || die "Cannot install $*: apt-get not found. Install it by hand and run again."
  export DEBIAN_FRONTEND=noninteractive
  if [ "$APT_UPDATED" = 0 ]; then run apt-get update -qq; APT_UPDATED=1; fi
  run apt-get install -y -qq "$@"
}

health() { curl -fsS -m 5 "http://127.0.0.1:$PORT/health" 2>/dev/null; }

# ---------------------------------------------------------------- checks

say "Checking the system"
if [ "$DRY_RUN" != 1 ]; then
  [ "$(id -u)" = 0 ] || die "Run as root: sudo bash deploy/install.sh"
  [ -d /run/systemd/system ] || die "systemd is required (this installer creates a service)."
fi
[ -f "$APP_DIR/start.js" ] && [ -f "$APP_DIR/setup.js" ] || die "$APP_DIR does not look like node-base-server."
echo "Application folder: $APP_DIR"

# ---------------------------------------------------------------- questions

say "Settings (Enter accepts the value in brackets)"
ask NBS_DOMAIN "Domain (DNS must point at this server)" "$SAVED_DOMAIN"
NBS_DOMAIN=${NBS_DOMAIN,,}
[[ "$NBS_DOMAIN" =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]] || die "Not a valid domain name: '$NBS_DOMAIN'"
DOMAIN=$NBS_DOMAIN

ask NBS_NGINX "Set up nginx as the reverse proxy (yes/no)" "${SAVED_NGINX:-yes}"
NGINX=${NBS_NGINX,,}
[ "$NGINX" = yes ] || [ "$NGINX" = no ] || die "NBS_NGINX must be yes or no"

CERT=no
if [ "$NGINX" = yes ]; then
  ask NBS_CERT "Get a free Let's Encrypt certificate (you accept its terms of service) (yes/no)" "yes"
  CERT=${NBS_CERT,,}
  [ "$CERT" = yes ] || [ "$CERT" = no ] || die "NBS_CERT must be yes or no"
  if [ "$CERT" = yes ]; then ask NBS_EMAIL "E-mail for certificate notices (may be empty)" ""; fi
fi

ask NBS_LANGS "Languages (comma separated, e.g. en,ru,lt)" "${SAVED_LANGS:-en}"
LANGS_LIST=${NBS_LANGS// /}
ask NBS_DEFAULT_LANG "Default language" "${SAVED_DEFAULT_LANG:-${LANGS_LIST%%,*}}"
ask NBS_ADMIN_LOGIN "Admin login" "${SAVED_ADMIN_LOGIN:-admin}"
ADMIN_LOGIN=$NBS_ADMIN_LOGIN
ask NBS_MODULES "Modules to install (names: pages files scheduler ws, or https://github.com/... addresses; empty: none)" "$SAVED_MODULES"
case "${NBS_MODULES:-}" in none|None|NONE|no|-) NBS_MODULES= ;; esac   # "none" typed as an answer means no modules
read -r -a MODULES <<< "${NBS_MODULES:-}"

SERVICE=${NBS_SERVICE:-${SAVED_SERVICE:-${DOMAIN//./-}}}
[[ "$SERVICE" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "Bad service name '$SERVICE' (lowercase letters, digits, hyphens)"
RUN_USER=${NBS_USER:-${SAVED_USER:-$(printf '%s' "$SERVICE" | cut -c1-32)}}
[[ "$RUN_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "Bad user name '$RUN_USER'"
[ "$RUN_USER" != root ] || die "The service must not run as root."

UNIT=/etc/systemd/system/$SERVICE.service
if [ -f "$UNIT" ] && ! grep -q "^WorkingDirectory=$APP_DIR\$" "$UNIT"; then
  die "$UNIT already exists for another folder. Choose another NBS_SERVICE."
fi

# The port: the saved one, else the first free one from 3080.
port_free() { [ -z "$(ss -Hltn "sport = :$1" 2>/dev/null || true)" ]; }
PORT=${NBS_PORT:-$SAVED_PORT}
if [ -z "$PORT" ]; then
  PORT=3080
  while ! port_free "$PORT"; do PORT=$((PORT + 1)); [ "$PORT" -lt 3200 ] || die "No free port found in 3080-3199."; done
fi
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "Port must be 1024-65535, got '$PORT'"

# The admin password: typed, passed in ADMIN_PASSWORD, or generated.
GENERATED_PASSWORD=0
ADMIN_PASSWORD=${ADMIN_PASSWORD:-}
if [ -z "$ADMIN_PASSWORD" ]; then
  if interactive; then
    read -r -s -p "Admin password (at least 8 characters, empty: generate one): " ADMIN_PASSWORD; echo
    if [ -n "$ADMIN_PASSWORD" ]; then
      read -r -s -p "Repeat the password: " again; echo
      [ "$ADMIN_PASSWORD" = "$again" ] || die "The passwords do not match."
    fi
  fi
  if [ -z "$ADMIN_PASSWORD" ]; then
    ADMIN_PASSWORD=$(head -c 24 /dev/urandom | base64 | tr -d '/+=\n' | cut -c1-20)
    GENERATED_PASSWORD=1
  fi
fi
[ "${#ADMIN_PASSWORD}" -ge 8 ] || die "The admin password must have at least 8 characters."
export ADMIN_PASSWORD

# ---------------------------------------------------------------- packages

say "Checking Node.js (24 or newer), git and npm"
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; }
if ! node_ok; then
  echo "Node.js 24+ not found."
  if confirm "Install Node.js 24 from NodeSource (runs the vendor's setup script as root)?" y; then
    apt_install curl ca-certificates gnupg
    if [ "$DRY_RUN" = 1 ]; then echo "[dry-run] curl -fsSL https://deb.nodesource.com/setup_24.x | bash -"
    else curl -fsSL https://deb.nodesource.com/setup_24.x | bash -; fi
    APT_UPDATED=0
    apt_install nodejs
  else
    die "Install Node.js 24 yourself (https://nodejs.org) and run again."
  fi
fi
NODE=$(command -v node || echo /usr/bin/node)
command -v git >/dev/null 2>&1 || apt_install git
if [ "$DRY_RUN" != 1 ]; then command -v npm >/dev/null 2>&1 || die "npm not found (it comes with Node.js)."; fi
if [ "$NGINX" = yes ]; then
  command -v nginx >/dev/null 2>&1 || apt_install nginx
  if [ "$CERT" = yes ] && ! command -v certbot >/dev/null 2>&1; then apt_install certbot python3-certbot-nginx; fi
fi
command -v curl >/dev/null 2>&1 || apt_install curl
echo "Node: $NODE ($(node -v 2>/dev/null || echo 'not installed (dry run)'))"

# ---------------------------------------------------------------- nginx

NGINX_SITE=
SCHEME=http
BACKUP_DIR=
declare -a REMOVED_LINKS=() REMOVED_TARGETS=() MOVED_FILES=() MOVED_BACKUPS=()

nginx_rollback() {
  local i
  rm -f "/etc/nginx/sites-enabled/$DOMAIN" "/etc/nginx/sites-available/$DOMAIN"
  for i in "${!REMOVED_LINKS[@]}"; do ln -sfn "${REMOVED_TARGETS[$i]}" "${REMOVED_LINKS[$i]}"; done
  for i in "${!MOVED_FILES[@]}"; do cp -a "${MOVED_BACKUPS[$i]}" "${MOVED_FILES[$i]}"; done
  if [ -n "$BACKUP_DIR" ] && [ -f "$BACKUP_DIR/sites-available-$DOMAIN" ]; then
    cp -a "$BACKUP_DIR/sites-available-$DOMAIN" "/etc/nginx/sites-available/$DOMAIN"
  fi
}

setup_nginx() {
  say "nginx: a site for $DOMAIN only"
  local dom_re=${DOMAIN//./\\.} f real
  local -a conflicts=()
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    real=$(readlink -f "$f")
    if grep -q "$MARK (service: $SERVICE)" "$real" 2>/dev/null; then continue; fi
    conflicts+=("$f")
  done < <(grep -RlsE "server_name[^;]*[[:space:]]${dom_re}([[:space:];]|\$)" /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null || true)

  if [ "${#conflicts[@]}" -gt 0 ]; then
    echo "nginx already serves $DOMAIN from: ${conflicts[*]}"
    if [ "${NBS_NGINX_REPLACE:-no}" = yes ] || confirm "Replace it (a copy is kept in /root)?" n; then
      BACKUP_DIR=/root/nbs-nginx-backup-$DOMAIN-$(date +%Y%m%d%H%M%S)
      run mkdir -p "$BACKUP_DIR"
      for f in "${conflicts[@]}"; do
        real=$(readlink -f "$f")
        run cp -a "$real" "$BACKUP_DIR/$(basename "$real")"
        if [ -L "$f" ]; then
          REMOVED_LINKS+=("$f"); REMOVED_TARGETS+=("$(readlink "$f")")
          run rm -f "$f"
        else
          MOVED_FILES+=("$f"); MOVED_BACKUPS+=("$BACKUP_DIR/$(basename "$f")")
          run rm -f "$f"
        fi
      done
      if [ -f "/etc/nginx/sites-available/$DOMAIN" ]; then
        run cp -a "/etc/nginx/sites-available/$DOMAIN" "$BACKUP_DIR/sites-available-$DOMAIN"
      fi
      echo "Old configuration saved in $BACKUP_DIR"
    else
      die "Not touching the existing nginx configuration. Set NBS_NGINX=no, or NBS_NGINX_REPLACE=yes to replace it."
    fi
  fi

  put "/etc/nginx/sites-available/$DOMAIN" 644 <<CONF
# $MARK (service: $SERVICE)
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
CONF
  run ln -sfn "/etc/nginx/sites-available/$DOMAIN" "/etc/nginx/sites-enabled/$DOMAIN"
  if [ "$DRY_RUN" != 1 ] && ! nginx -t; then
    nginx_rollback
    die "nginx -t failed; the nginx configuration was restored. Other sites are untouched."
  fi
  run systemctl reload nginx
  NGINX_SITE=/etc/nginx/sites-available/$DOMAIN

  if [ "$CERT" = yes ]; then
    say "Let's Encrypt certificate"
    local -a cb=(certbot --nginx -d "$DOMAIN" --agree-tos --no-eff-email --non-interactive --redirect)
    if [ -n "${NBS_EMAIL:-}" ]; then cb+=(-m "$NBS_EMAIL"); else cb+=(--register-unsafely-without-email); fi
    if [ "$DRY_RUN" = 1 ]; then echo "[dry-run] ${cb[*]}"; SCHEME=https
    elif "${cb[@]}"; then SCHEME=https
    else warn "The certificate was not issued (does the DNS of $DOMAIN point at this server? are ports 80/443 open?). The site stays on http; run certbot later and set SITE_URL in .env to https."
    fi
  fi
}

if [ "$NGINX" = yes ]; then setup_nginx; fi

# ---------------------------------------------------------------- application

if [ "$NGINX" = yes ]; then
  SITE_URL=$SCHEME://$DOMAIN; TRUST_PROXY=1; BIND=127.0.0.1
else
  SITE_URL=${NBS_SITE_URL:-http://$DOMAIN:$PORT}; TRUST_PROXY=0; BIND=
fi

say "Configuring the application (setup.js)"
if [ "$DRY_RUN" = 1 ]; then
  echo "[dry-run] ADMIN_LOGIN=$ADMIN_LOGIN ADMIN_PASSWORD=*** node setup.js --yes --port=$PORT --site-url=$SITE_URL --langs=$LANGS_LIST --default-lang=$NBS_DEFAULT_LANG --trust-proxy=$TRUST_PROXY --node-env=production"
else
  (cd "$APP_DIR" && ADMIN_LOGIN="$ADMIN_LOGIN" "$NODE" setup.js --yes --port="$PORT" --site-url="$SITE_URL" \
     --langs="$LANGS_LIST" --default-lang="$NBS_DEFAULT_LANG" --trust-proxy="$TRUST_PROXY" --node-env=production)
fi

if [ "${#MODULES[@]}" -gt 0 ]; then
  say "Installing modules (third-party code from the addresses you chose)"
  for m in "${MODULES[@]}"; do
    case "$m" in
      https://*) url=$m ;;
      *) [[ "$m" =~ ^[a-z][a-z0-9-]*$ ]] || die "Bad module name '$m'"; url=$MODULE_BASE$m ;;
    esac
    if [ "$DRY_RUN" = 1 ]; then echo "[dry-run] node setup.js add $url --yes"
    else (cd "$APP_DIR" && "$NODE" setup.js add "$url" --yes) || warn "Module $m was not installed (see the message above). Continuing."; fi
  done
fi

# ---------------------------------------------------------------- user, service

say "System user and systemd service"
if ! id "$RUN_USER" >/dev/null 2>&1; then
  run useradd --system --no-create-home --shell /usr/sbin/nologin "$RUN_USER"
fi
run chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"
if [ -f "$APP_DIR/.env" ]; then run chmod 600 "$APP_DIR/.env"; fi
if [ "$DRY_RUN" != 1 ]; then
  runuser -u "$RUN_USER" -- "$NODE" --version >/dev/null 2>&1 \
    || die "User $RUN_USER cannot run $NODE (is Node installed under /root or a home folder, e.g. nvm?). Install Node system-wide."
fi

put "$UNIT" 644 <<UNITFILE
# $MARK
[Unit]
Description=node-base-server ($DOMAIN)
After=network.target

[Service]
User=$RUN_USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE start.js
Restart=always
RestartSec=3
TimeoutStopSec=20
Environment=NODE_ENV=production
Environment=SUPERVISED=1
${BIND:+Environment=HOST=$BIND}
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=$APP_DIR

[Install]
WantedBy=multi-user.target
UNITFILE

run systemctl daemon-reload
run systemctl enable "$SERVICE"
run systemctl restart "$SERVICE"

put "$APP_DIR/.deploy" 644 <<SAVED
# written by deploy/install.sh; used by update.sh and uninstall.sh
SAVED_DOMAIN=$DOMAIN
SAVED_PORT=$PORT
SAVED_SERVICE=$SERVICE
SAVED_USER=$RUN_USER
SAVED_LANGS=$LANGS_LIST
SAVED_DEFAULT_LANG=$NBS_DEFAULT_LANG
SAVED_ADMIN_LOGIN=$ADMIN_LOGIN
SAVED_NGINX=$NGINX
SAVED_NGINX_SITE=$NGINX_SITE
SAVED_MODULES="${NBS_MODULES:-}"
SAVED

# ---------------------------------------------------------------- check

say "Checking /health"
if [ "$DRY_RUN" = 1 ]; then
  echo "[dry-run] curl http://127.0.0.1:$PORT/health"
else
  ok=0
  for _ in $(seq 1 20); do if health >/dev/null; then ok=1; break; fi; sleep 1; done
  if [ "$ok" != 1 ]; then
    journalctl -u "$SERVICE" -n 30 --no-pager || true
    die "The service did not answer on port $PORT. See the log above (journalctl -u $SERVICE)."
  fi
  echo "OK: $(health)"
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  warn "ufw is active: make sure ports 80 and 443 are allowed (ufw allow 80,443/tcp)."
fi

say "Done"
echo "Site:     $SITE_URL"
echo "Admin:    $SITE_URL/login  (login: $ADMIN_LOGIN)"
if [ "$GENERATED_PASSWORD" = 1 ]; then
  echo "Password: $ADMIN_PASSWORD   <- generated, shown only now; save it and change it in /account"
fi
echo "Logs:     journalctl -u $SERVICE -f"
echo "Update:   sudo bash $APP_DIR/deploy/update.sh"
echo "Remove:   sudo bash $APP_DIR/deploy/uninstall.sh"
