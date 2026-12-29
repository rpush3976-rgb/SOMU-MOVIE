#!/usr/bin/env bash
# Point the Telegram bot at /api/telegram (webhook mode, for Vercel / serverless).
#
#   ./set-webhook.sh https://your-app.vercel.app
#   ./set-webhook.sh https://your-app.vercel.app --delete   # switch back to long polling
#
# Token: $TELEGRAM_BOT_TOKEN, ./telegram-token.txt or /tmp/opencode/tg_token.txt
set -euo pipefail
cd "$(dirname "$0")"

TOKEN="${TELEGRAM_BOT_TOKEN:-}"
if [ -z "$TOKEN" ]; then
  for f in ./telegram-token.txt /tmp/opencode/tg_token.txt; do
    if [ -s "$f" ]; then TOKEN="$(tr -d '[:space:]' < "$f")"; break; fi
  done
fi
if [ -z "$TOKEN" ]; then echo "TELEGRAM_BOT_TOKEN missing" >&2; exit 1; fi

BASE="${1:-${PUBLIC_URL:-}}"
DELETE="${2:-}"
if [ -n "$DELETE" ] && [ "$DELETE" != "--delete" ]; then echo "unknown option: $DELETE" >&2; exit 1; fi
if [ -z "$DELETE" ] && [ -z "$BASE" ]; then
  echo "usage: $0 <public-base-url> [--delete]" >&2
  exit 1
fi
if [ -n "$BASE" ]; then BASE="${BASE%/}"; fi

SECRET="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(("somu-webhook:"+sys.argv[1]).encode()).hexdigest()[:40])' "$TOKEN")"
API="https://api.telegram.org/bot${TOKEN}"

echo "-> deleteWebhook (clears polling / old webhook)"
curl -sS --max-time 30 -X POST "${API}/deleteWebhook" -H 'content-type: application/json' -d '{"drop_pending_updates":false}'; echo

if [ -n "$DELETE" ]; then
  echo "Webhook removed. Long polling (node telegram-bot.js / py/bot.py) can run again."
  exit 0
fi

echo "-> setWebhook ${BASE}/api/telegram"
python3 - "$API" "${BASE}/api/telegram" "$SECRET" <<'PY'
import json, sys, urllib.request
api, url, secret = sys.argv[1], sys.argv[2], sys.argv[3]
body = json.dumps({
    "url": url,
    "secret_token": secret,
    "allowed_updates": ["message", "callback_query"],
    "drop_pending_updates": False,
}).encode()
req = urllib.request.Request(api + "/setWebhook", data=body, method="POST",
                             headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=30) as r:
    print(r.read().decode())
info = urllib.request.Request(api + "/getWebhookInfo")
with urllib.request.urlopen(info, timeout=30) as r:
    print(r.read().decode())
PY
