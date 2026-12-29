#!/usr/bin/env node
'use strict';
/**
 * SOMU MOVIE BOX — Telegram bot (zero dependencies, long polling)
 *
 * Runs on the phone next to the local server (127.0.0.1:8090) so all MovieBox
 * API / CDN calls go out from the phone's residential IP (not IP-blocked).
 *
 *   TELEGRAM_BOT_TOKEN=123:abc node telegram-bot.js
 *
 * Token is also read from /tmp/opencode/tg_token.txt or ./telegram-token.txt.
 */

const fs = require('fs');
const path = require('path');

const LOCAL = (process.env.LOCAL_API || 'http://127.0.0.1:8090').replace(/\/$/, '');
const MAX_PREVIEW_BYTES = 45 * 1024 * 1024; // Telegram Bot API upload limit ~50 MB

function readToken() {
  const files = [
    path.join(__dirname, 'telegram-token.txt'),
    '/tmp/opencode/tg_token.txt',
  ];
  for (const f of files) {
    try {
      const t = fs.readFileSync(f, 'utf8').trim();
      if (t) return t;
    } catch (_) {}
  }
  return '';
}

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || readToken()).trim();
if (!TOKEN) {
  console.error('TELEGRAM_BOT_TOKEN missing (env, ./telegram-token.txt or /tmp/opencode/tg_token.txt)');
  process.exit(1);
}
const TG_API = `https://api.telegram.org/bot${TOKEN}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escHtml = (s) =>
  String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* ------------------------------------------------------------------ Telegram */

async function tg(method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${TG_API}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params || {}),
        signal: AbortSignal.timeout(45000),
      });
      const j = await res.json().catch(() => null);
      if (!j) throw new Error(`HTTP ${res.status}`);
      if (!j.ok) {
        if (j.error_code === 429 && j.parameters && j.parameters.retry_after) {
          await sleep((j.parameters.retry_after + 1) * 1000);
          continue;
        }
        throw new Error(j.description || `telegram ${method} failed`);
      }
      return j.result;
    } catch (e) {
      if (attempt >= 2) throw e;
      await sleep(1200 * (attempt + 1));
    }
  }
}

async function tgUpload(method, fields, fileField, buf, filename, mime) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields || {})) {
    if (v == null) continue;
    fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  fd.append(fileField, new Blob([buf], { type: mime || 'application/octet-stream' }), filename || 'file');
  const res = await fetch(`${TG_API}/${method}`, {
    method: 'POST',
    body: fd,
    signal: AbortSignal.timeout(180000),
  });
  const j = await res.json().catch(() => null);
  if (!j || !j.ok) throw new Error((j && j.description) || `upload HTTP ${res.status}`);
  return j.result;
}

/* ------------------------------------------------------------------ Local API */

async function apiGet(pathAndQuery) {
  const res = await fetch(`${LOCAL}${pathAndQuery}`, { signal: AbortSignal.timeout(60000) });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j) throw new Error((j && (j.error || j.message)) || `API HTTP ${res.status}`);
  if (j.code !== undefined && j.code !== 0) throw new Error(j.message || `API code ${j.code}`);
  return j.data !== undefined ? j.data : j;
}

async function searchItems(q) {
  const d = await apiGet(`/api/search?q=${encodeURIComponent(q)}&page=1&perPage=8`);
  const items = d.items || d.subjects || [];
  return items.map((it) => (it && it.subject ? it.subject : it)).filter((s) => s && (s.subjectId || s.id));
}

async function getDetail(id) {
  const d = await apiGet(`/api/detail?id=${encodeURIComponent(id)}`);
  let seasons = [];
  try {
    const s = await apiGet(`/api/season?id=${encodeURIComponent(id)}`);
    seasons = s.seasons || [];
  } catch (_) {}
  return { d, seasons };
}

/* -------------------------------------------------------------- public tunnel */

function publicBase() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const candidates = ['/tmp/opencode/somu-tunnel.log', '/tmp/opencode/tunnel.log'];
  let best = null;
  for (const f of candidates) {
    try {
      const st = fs.statSync(f);
      if (!best || st.mtimeMs > best.mtimeMs) {
        const m = fs.readFileSync(f, 'utf8').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m) best = { mtimeMs: st.mtimeMs, url: m[0] };
      }
    } catch (_) {}
  }
  return best ? best.url : LOCAL;
}

/* ------------------------------------------------------------------- handlers */

async function sendWelcome(chatId) {
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text:
      '🎬 <b>SOMU MOVIE BOX</b>\n<i>WATCH • STREAM • ENJOY</i>\n\n' +
      'Koi bhi movie ya series ka naam likh ke bhejo — main dhoondh dunga.\n\n' +
      'Commands:\n/start — welcome\n/help — help',
  });
}

async function onSearch(chatId, q) {
  await tg('sendMessage', { chat_id: chatId, text: `🔍 Searching "${q}" ...` }).catch(() => {});
  let items;
  try {
    items = await searchItems(q);
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ Search fail: ${e.message}` });
    return;
  }
  if (!items.length) {
    await tg('sendMessage', { chat_id: chatId, text: `😕 Kuch nahi mila "${q}" ke liye.` });
    return;
  }
  const rows = items.map((s) => {
    const title = String(s.title || 'Untitled');
    const year = String(s.releaseDate || '').slice(0, 4);
    const icon = Number(s.subjectType) === 2 ? '📺' : '🎬';
    return [{ text: `${icon} ${title}${year ? ` (${year})` : ''}`.slice(0, 60), callback_data: `d:${s.subjectId || s.id}` }];
  });
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text: `Results for "<b>${escHtml(q)}</b>" — koi select karo:`,
    reply_markup: { inline_keyboard: rows },
  });
}

async function onDetail(chatId, id) {
  let d, seasons;
  try {
    ({ d, seasons } = await getDetail(id));
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ Detail fail: ${e.message}` });
    return;
  }

  const usable = (seasons || []).filter((s) => Number(s.maxEp) > 0);
  const isSeries = Number(d.subjectType) === 2 || usable.length > 0;
  let se = 0;
  let ep = 0;
  if (isSeries && usable.length) {
    se = usable[0].se != null ? usable[0].se : 1;
    ep = 1;
  }

  const year = String(d.releaseDate || '').slice(0, 4);
  const metas = [
    d.imdbRatingValue ? `⭐ ${d.imdbRatingValue}` : '',
    year,
    d.duration || '',
    d.contentRating || '',
  ].filter(Boolean).join(' · ');

  const desc = String(d.description || '').replace(/\s+/g, ' ').trim().slice(0, 330);
  const lines = [`<b>${escHtml(d.title || 'Untitled')}</b>`];
  if (metas) lines.push(metas);
  if (d.genre) lines.push(`🏷 ${escHtml(d.genre)}`);
  lines.push(isSeries ? `📺 TV Series${usable.length ? ` · ${usable.length} seasons` : ''}` : '🎬 Movie');
  if (desc) lines.push('', escHtml(desc));
  const caption = lines.join('\n').slice(0, 1024);

  const watchUrl = `${publicBase()}/#/watch/${encodeURIComponent(id)}?se=${se}&ep=${ep}`;
  const trailerUrl = d.trailer && d.trailer.VideoAddress && d.trailer.VideoAddress.url;
  const rows = [];
  if (trailerUrl) rows.push([{ text: '▶️ Preview', callback_data: `p:${id}` }]);
  rows.push([{ text: '🌐 Watch Full', url: watchUrl }]);
  const markup = { inline_keyboard: rows };

  const cover = d.cover && (typeof d.cover === 'string' ? d.cover : d.cover.url);
  let photoSent = false;
  if (cover) {
    try {
      const r = await fetch(`${LOCAL}/api/image?url=${encodeURIComponent(cover)}`, {
        signal: AbortSignal.timeout(60000),
      });
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        await tgUpload(
          'sendPhoto',
          { chat_id: chatId, caption, parse_mode: 'HTML', reply_markup: markup },
          'photo', buf, 'cover.jpg', 'image/jpeg'
        );
        photoSent = true;
      }
    } catch (e) {
      console.error('photo failed:', e.message);
    }
  }
  if (!photoSent) {
    await tg('sendMessage', { chat_id: chatId, text: caption, parse_mode: 'HTML', reply_markup: markup });
  }
}

async function onPreview(chatId, id) {
  await tg('sendChatAction', { chat_id: chatId, action: 'upload_video' }).catch(() => {});
  let d;
  try {
    d = await apiGet(`/api/detail?id=${encodeURIComponent(id)}`);
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ Preview fail: ${e.message}` });
    return;
  }
  const v = d.trailer && d.trailer.VideoAddress;
  const url = (v && v.url) || (Array.isArray(d.preVideoAddress) && d.preVideoAddress[0] && d.preVideoAddress[0].url);
  if (!url) {
    await tg('sendMessage', { chat_id: chatId, text: 'Is title ka preview available nahi hai.' });
    return;
  }
  try {
    const streamUrl = `${LOCAL}/api/stream?url=${encodeURIComponent(url)}&ref=${encodeURIComponent('https://moviebox01.com/')}`;
    const r = await fetch(streamUrl, { signal: AbortSignal.timeout(150000) });
    if (!r.ok) throw new Error(`stream HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_PREVIEW_BYTES) throw new Error('preview too large for Telegram');
    await tgUpload(
      'sendVideo',
      {
        chat_id: chatId,
        caption: `▶️ ${escHtml(d.title || '')}`.slice(0, 1024),
        parse_mode: 'HTML',
        supports_streaming: 'true',
      },
      'video', buf, 'preview.mp4', 'video/mp4'
    );
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ Preview bhejne me dikkat: ${e.message}` });
  }
}

async function handleUpdate(upd) {
  if (upd.message) {
    const m = upd.message;
    const chatId = m.chat && m.chat.id;
    const text = (m.text || '').trim();
    if (!chatId || !text) return;
    if (text === '/start') return sendWelcome(chatId);
    if (text === '/help') {
      return tg('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: 'Movie/series ka naam likho → results aayenge → title par tap karo → <b>▶️ Preview</b> ya <b>🌐 Watch Full</b>.',
      });
    }
    return onSearch(chatId, text.slice(0, 120));
  }

  if (upd.callback_query) {
    const cq = upd.callback_query;
    const chatId = cq.message && cq.message.chat && cq.message.chat.id;
    const data = cq.data || '';
    await tg('answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
    if (!chatId) return;
    if (data.startsWith('d:')) return onDetail(chatId, data.slice(2));
    if (data.startsWith('p:')) return onPreview(chatId, data.slice(2));
  }
}

/* ---------------------------------------------------------------------- loop */

(async () => {
  console.log('[bot] starting ...');
  const me = await tg('getMe');
  console.log(`[bot] @${me.username} ready (local ${LOCAL}, public ${publicBase()})`);
  let offset = 0;
  for (;;) {
    try {
      const updates = await tg('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const u of updates || []) {
        offset = u.update_id + 1;
        try {
          await handleUpdate(u);
        } catch (e) {
          console.error('[bot] update error:', e.message);
        }
      }
    } catch (e) {
      console.error('[bot] poll error:', e.message);
      await sleep(3000);
    }
  }
})();
