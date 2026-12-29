#!/usr/bin/env node
'use strict';
/**
 * SOMU MOVIE BOX — Telegram bot long-polling runner (zero dependencies).
 *
 * All bot logic lives in lib/tgbot.js (shared with the /api/telegram webhook).
 * This file just polls getUpdates while it runs:
 *
 *   TELEGRAM_BOT_TOKEN=123:abc node telegram-bot.js
 *
 * On Vercel / serverless hosts use the webhook instead:
 *   POST https://<app>/api/telegram   (see set-webhook.sh)
 */

const tgbot = require('./lib/tgbot');

const LOCAL = (process.env.LOCAL_API || 'http://127.0.0.1:8090').replace(/\/$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!tgbot.getToken()) {
    console.error('TELEGRAM_BOT_TOKEN missing (env, ./telegram-token.txt or /tmp/opencode/tg_token.txt)');
    process.exit(1);
  }
  console.log('[bot] starting ...');
  const me = await tgbot.tg('getMe');
  console.log(`[bot] @${me.username} ready (local ${LOCAL}, public ${tgbot.publicBase()})`);
  await tgbot.tg('setMyCommands', {
    commands: [
      { command: 'start', description: 'Start / Main menu' },
      { command: 'search', description: 'Search movies & series' },
      { command: 'trending', description: 'Trending now' },
      { command: 'menu', description: 'Main menu' },
      { command: 'help', description: 'Help' },
    ],
  }).catch(() => {});
  let offset = 0;
  for (;;) {
    try {
      const updates = await tgbot.tg('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const u of updates || []) {
        offset = u.update_id + 1;
        try {
          await tgbot.handleUpdate(u);
        } catch (e) {
          console.error('[bot] update error:', e.message);
        }
      }
    } catch (e) {
      console.error('[bot] poll error:', e.message);
      await sleep(3000);
    }
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('[bot] fatal:', e.message); process.exit(1); });
}

module.exports = tgbot;
