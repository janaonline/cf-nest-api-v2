#!/usr/bin/env bash
# Deploy cf-nest-api-v2 on an Ubuntu server with PM2.
#
# Usage:  ./scripts/deploy.sh [dev|stag|prod] [branch]
# The environment defaults to prod.
#
# Pull branch -> npm ci -> build -> PM2 start or restart -> health check.

set -euo pipefail

ENVIRONMENT="${1:-prod}"
case "$ENVIRONMENT" in
  dev)  APP_DIR="/var/www/html/development-cicd/cf-nest-api-v2"; DEFAULT_BRANCH="development"; PM2_APP="dev-cf-nest-api-v2";  PORT=3000 ;;
  stag) APP_DIR="/var/www/html/staging-cicd/cf-nest-api-v2";     DEFAULT_BRANCH="staging";     PM2_APP="stag-cf-nest-api-v2"; PORT=3001 ;;
  prod) APP_DIR="/var/www/html/production/cf-nest-api-v2";       DEFAULT_BRANCH="production";  PM2_APP="cf-nest-api-v2";      PORT=3000 ;;
  *)
    echo "Usage: $0 [dev|stag|prod] [branch]" >&2
    exit 1
    ;;
esac
BRANCH="${2:-$DEFAULT_BRANCH}"
# Ports match ecosystem.config.js
HEALTH_URL="http://127.0.0.1:${PORT}/api/v2/"
HEALTH_RETRIES=30

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

command -v pm2 >/dev/null || { echo "pm2 is not installed (npm i -g pm2)." >&2; exit 1; }
[ -d "$APP_DIR/.git" ] || { echo "$APP_DIR is not a git checkout." >&2; exit 1; }
[ -f "$APP_DIR/.env" ] || { echo "Missing $APP_DIR/.env." >&2; exit 1; }

cd "$APP_DIR"

PREV_COMMIT="$(git rev-parse HEAD)"

log "Pulling '$BRANCH'"
git fetch --all --prune
git checkout "$BRANCH"
git reset --hard "origin/$BRANCH"

log "Installing dependencies"
npm ci

log "Building"
npm run build

# Staging runs without dev dependencies, as its CI workflow does.
if [ "$ENVIRONMENT" = stag ]; then
  npm prune --omit=dev
fi

log "Starting/restarting $PM2_APP"
if pm2 describe "$PM2_APP" >/dev/null 2>&1; then
  pm2 restart ecosystem.config.js --only "$PM2_APP" --update-env
else
  pm2 start ecosystem.config.js --only "$PM2_APP"
fi
# The route needs a login, so any reply below 500 means the app is up.
log "Checking $HEALTH_URL"
healthy=false
for _ in $(seq 1 "$HEALTH_RETRIES"); do
  status="$(curl -s -o /dev/null --max-time 5 -w '%{http_code}' "$HEALTH_URL" || true)"
  if [[ "$status" =~ ^[234][0-9][0-9]$ ]]; then
    healthy=true
    break
  fi
  sleep 2
done

if [ "$healthy" != true ]; then
  log "Health check FAILED at $HEALTH_URL (last status: $status)"
  pm2 logs "$PM2_APP" --lines 50 --nostream || true
  log "Previous commit was ${PREV_COMMIT:0:7}"
  exit 1
fi

# Saved only once healthy, so a broken build is not restored on reboot.
pm2 save >/dev/null

pm2 status "$PM2_APP"
log "Deployment complete ($(git rev-parse --short HEAD))."
