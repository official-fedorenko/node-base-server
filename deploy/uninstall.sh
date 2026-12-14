#!/usr/bin/env bash
# Removes what deploy/install.sh created: the systemd service and the nginx site of this domain.
# The application folder, the database and the system user are kept unless you pass --purge.
# Certificates are not removed (the command is printed at the end).
#
#   sudo bash deploy/uninstall.sh            stop and unregister, keep the data
#   sudo bash deploy/uninstall.sh --purge    also delete the folder and the user (asks you to type the domain)
set -Eeuo pipefail
trap 'echo "ERROR: a command failed at line $LINENO" >&2' ERR

APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
PURGE=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    --help|-h) sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $arg (see --help)" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run as root: sudo bash deploy/uninstall.sh"
[ -f "$APP_DIR/.deploy" ] || die "No .deploy file: this folder was not installed by deploy/install.sh."
SAVED_DOMAIN= SAVED_SERVICE= SAVED_USER= SAVED_NGINX=
# shellcheck disable=SC1091
. "$APP_DIR/.deploy"
[ -n "$SAVED_SERVICE" ] && [ -n "$SAVED_DOMAIN" ] || die ".deploy is incomplete."

if [ "$PURGE" = 1 ]; then
  echo "This deletes $APP_DIR (including the database and data/files) and the user $SAVED_USER."
  [ -t 0 ] || die "--purge needs a terminal for the confirmation."
  read -r -p "Type the domain ($SAVED_DOMAIN) to confirm: " typed
  [ "$typed" = "$SAVED_DOMAIN" ] || die "Not confirmed. Nothing was changed."
fi

say "Stopping the service"
systemctl disable --now "$SAVED_SERVICE" 2>/dev/null || true
rm -f "/etc/systemd/system/$SAVED_SERVICE.service"
systemctl daemon-reload

MARK="managed by node-base-server deploy/install.sh (service: $SAVED_SERVICE)"
site=/etc/nginx/sites-available/$SAVED_DOMAIN
if [ -f "$site" ] && grep -q "$MARK" "$site"; then
  say "Removing the nginx site of $SAVED_DOMAIN"
  rm -f "/etc/nginx/sites-enabled/$SAVED_DOMAIN" "$site"
  if nginx -t 2>/dev/null; then systemctl reload nginx; else echo "nginx -t failed: check the configuration by hand before reloading."; fi
else
  echo "No nginx site written by this installer for $SAVED_DOMAIN: nginx was not touched."
fi

if [ "$PURGE" = 1 ]; then
  say "Deleting the folder and the user"
  cd /
  rm -rf "$APP_DIR"
  if id "$SAVED_USER" >/dev/null 2>&1; then userdel "$SAVED_USER" || true; fi
else
  rm -f "$APP_DIR/.deploy"
  echo "The folder $APP_DIR, the database and the user $SAVED_USER are kept."
fi

say "Done"
echo "The certificate is kept; to delete it: certbot delete --cert-name $SAVED_DOMAIN"
