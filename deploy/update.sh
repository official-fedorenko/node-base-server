#!/usr/bin/env bash
# Updates an installation made by deploy/install.sh: backup, git pull, restart, health check.
# If the new version does not start, the code is rolled back to the previous commit.
#
#   sudo bash deploy/update.sh            update the core
#   sudo bash deploy/update.sh --modules  also update installed modules (setup.js update)
set -Eeuo pipefail
trap 'echo "ERROR: a command failed at line $LINENO" >&2' ERR

APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
UPDATE_MODULES=0
for arg in "$@"; do
  case "$arg" in
    --modules) UPDATE_MODULES=1 ;;
    --help|-h) sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $arg (see --help)" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run as root: sudo bash deploy/update.sh"
[ -f "$APP_DIR/.deploy" ] || die "No .deploy file: this folder was not installed by deploy/install.sh."
SAVED_SERVICE= SAVED_USER= SAVED_PORT=
# shellcheck disable=SC1091
. "$APP_DIR/.deploy"
[ -n "$SAVED_SERVICE" ] && [ -n "$SAVED_USER" ] && [ -n "$SAVED_PORT" ] || die ".deploy is incomplete."

NODE=$(command -v node) || die "node not found."
git_() { git -c safe.directory="$APP_DIR" -C "$APP_DIR" "$@"; }

if [ -n "$(git_ status --porcelain --untracked-files=no)" ]; then
  git_ status --short --untracked-files=no
  die "There are local changes in tracked files (listed above). Commit or revert them first."
fi

OLD=$(git_ rev-parse HEAD)
say "Current version: $(git_ log --oneline -1)"

say "Database backup"
if [ -f "$APP_DIR/data/db.sqlite" ]; then (cd "$APP_DIR" && "$NODE" setup.js backup)
else echo "No database yet, nothing to back up."; fi

say "Fetching the new version"
git_ pull --ff-only
NEW=$(git_ rev-parse HEAD)
if [ "$OLD" = "$NEW" ] && [ "$UPDATE_MODULES" != 1 ]; then
  echo "Already up to date."
  chown -R "$SAVED_USER:$SAVED_USER" "$APP_DIR"
  exit 0
fi

say "Restoring modules, themes and language packs from the lock files"
(cd "$APP_DIR" && "$NODE" setup.js install)
# Shipped (bundled) language packs are copies in data/langs: refresh them, the new code may bring new strings.
BUNDLED_LANGS=$(cd "$APP_DIR" && "$NODE" -e 'try{const l=JSON.parse(require("fs").readFileSync("langs.lock","utf8")).languages||{};console.log(Object.keys(l).filter(c=>l[c].type==="bundled").join(" "))}catch{}')
for code in $BUNDLED_LANGS; do
  (cd "$APP_DIR" && "$NODE" setup.js lang install "$code") || echo "Warning: language pack $code was not refreshed"
done
if [ "$UPDATE_MODULES" = 1 ]; then
  say "Updating modules"
  (cd "$APP_DIR" && "$NODE" setup.js update --yes)
fi

chown -R "$SAVED_USER:$SAVED_USER" "$APP_DIR"
chmod 600 "$APP_DIR/.env" 2>/dev/null || true

say "Restarting $SAVED_SERVICE"
systemctl restart "$SAVED_SERVICE"
ok=0
for _ in $(seq 1 20); do
  if curl -fsS -m 5 "http://127.0.0.1:$SAVED_PORT/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done

if [ "$ok" != 1 ]; then
  journalctl -u "$SAVED_SERVICE" -n 30 --no-pager || true
  say "The new version does not start: rolling the code back to ${OLD:0:7}"
  git_ reset --hard "$OLD"
  (cd "$APP_DIR" && "$NODE" setup.js install) || true
  chown -R "$SAVED_USER:$SAVED_USER" "$APP_DIR"
  systemctl restart "$SAVED_SERVICE"
  die "Rolled back. Migrations the new version may have applied are not undone; the pre-update backup is in $APP_DIR/data/backup/."
fi

say "Done: $(git_ log --oneline -1)"
