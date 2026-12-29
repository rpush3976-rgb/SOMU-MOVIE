#!/usr/bin/env bash
# SOMU MOVIE BOX — Telegram bot launcher
# Needs: bot token (telegram-token.txt, /tmp/opencode/tg_token.txt or TELEGRAM_BOT_TOKEN)
#        + local server on 127.0.0.1:8090 (auto-started with go-public.sh if missing)
set -u
cd "$(dirname "$0")"

if [ ! -f telegram-token.txt ] && [ ! -f /tmp/opencode/tg_token.txt ] && [ -z "${TELEGRAM_BOT_TOKEN:-}" ]; then
  echo "Token missing: put it in telegram-token.txt (gitignored) or export TELEGRAM_BOT_TOKEN"
  exit 1
fi

if ! curl -s --max-time 2 http://127.0.0.1:8090/api/health >/dev/null 2>&1; then
  echo "Local server not running — starting server + tunnel ..."
  bash go-public.sh
fi

exec node telegram-bot.js
