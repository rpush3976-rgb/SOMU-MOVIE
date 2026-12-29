#!/usr/bin/env bash
# SOMU MOVIE BOX — public URL launcher
# Runs the local server (phone residential IP) + a Cloudflare quick tunnel,
# so the API/CDN are NOT IP-blocked (datacenter hosts like Vercel are blocked).
#
# Usage:  bash go-public.sh
# Prints the public https://xxxx.trycloudflare.com URL.
set -u

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-8090}"
NODE_LOG="/tmp/opencode/somu-node.log"
TUNNEL_LOG="/tmp/opencode/somu-tunnel.log"
CLOUDFLARED="/tmp/opencode/cloudflared"

mkdir -p /tmp/opencode

# 1) Local server
if ! curl -s --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "Starting local server on 127.0.0.1:${PORT} ..."
  ( cd "$APP_DIR" && PORT="$PORT" nohup node test/server.js > "$NODE_LOG" 2>&1 & )
  for i in $(seq 1 20); do
    curl -s --max-time 1 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 && break
    sleep 0.5
  done
fi
if ! curl -s --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "ERROR: local server failed to start. See $NODE_LOG"; exit 1
fi
echo "Local server OK: http://127.0.0.1:${PORT}"

# 2) cloudflared (download once if missing)
if [ ! -x "$CLOUDFLARED" ]; then
  echo "Downloading cloudflared ..."
  curl -sL --max-time 120 -o "$CLOUDFLARED" \
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64" || {
      echo "ERROR: cloudflared download failed"; exit 1; }
  chmod +x "$CLOUDFLARED"
fi

# 3) Stop an old tunnel (only if one is already running)
if pgrep -f "cloudflared tunnel" >/dev/null 2>&1; then
  echo "Stopping old tunnel ..."
  pkill -f "cloudflared tunnel" 2>/dev/null || true
  sleep 1
fi

# 4) Start tunnel
( nohup "$CLOUDFLARED" tunnel --url "http://127.0.0.1:${PORT}" --no-autoupdate > "$TUNNEL_LOG" 2>&1 & )
URL=""
for i in $(seq 1 40); do
  URL="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" 2>/dev/null | head -1)"
  [ -n "$URL" ] && break
  sleep 0.5
done
if [ -z "$URL" ]; then
  echo "ERROR: tunnel URL not found. See $TUNNEL_LOG"; exit 1
fi

echo ""
echo "PUBLIC URL:  $URL"
echo ""
echo "Share this link. Keep this phone on (server + tunnel run here)."
echo "The URL changes each time you restart this script."
