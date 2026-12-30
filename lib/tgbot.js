'use strict';
/**
 * SOMU MOVIE BOX — Telegram bot core (zero dependencies).
 *
 * Shared by:
 *   - telegram-bot.js        (local long-polling wrapper: node telegram-bot.js)
 *   - /api/telegram          (webhook on Vercel / any serverless host)
 *
 * Calls the MovieBox API directly through MovieBoxClient (no local HTTP hop),
 * so it works both next to the phone server and inside a Vercel function.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MovieBoxClient, MboxError, base62DetailPath, UA, DETAIL_SITE } = require('./mbox');
const { requestBuffer } = require('./transport');

const LOCAL = (process.env.LOCAL_API || 'http://127.0.0.1:8090').replace(/\/$/, '');
const MAX_PREVIEW_BYTES = 45 * 1024 * 1024;
const TAB_NAMES = { 1: 'होम', 2: 'फ़िल्में', 5: 'टीवी शो', 8: 'एनीमे', 23: 'किड्स' };
const MEDIA_SUFFIXES = ['.aoneroom.com', '.hakunaymatata.com', '.inmoviebox.com'];

function tokenFiles() {
  const files = [];
  if (process.env.TELEGRAM_TOKEN_FILE) files.push(process.env.TELEGRAM_TOKEN_FILE);
  files.push(path.join(__dirname, '..', 'telegram-token.txt'), '/tmp/opencode/tg_token.txt');
  return files;
}

function readTokenFile() {
  for (const f of tokenFiles()) {
    try {
      const t = fs.readFileSync(f, 'utf8').trim();
      if (t) return t;
    } catch (_) { /* try next */ }
  }
  return '';
}

// Old @somuxmusicxbot token that was revoked. Hosts may still have it in
// TELEGRAM_BOT_TOKEN; never let that override the fresh token file.
const DEAD_TOKEN_PREFIXES = ['9074924226:'];
const REAL_TOKEN_RE = /^\d{8,12}:[A-Za-z0-9_-]{30,40}$/;

function getToken() {
  const envToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const fileToken = String(readTokenFile() || '').trim();
  // Fake tokens (e.g. TEST_TOKEN in local e2e harnesses) keep priority.
  if (envToken && !DEAD_TOKEN_PREFIXES.some((p) => envToken.startsWith(p)) && !REAL_TOKEN_RE.test(envToken)) {
    return envToken;
  }
  // A real token committed in telegram-token.txt is the source of truth, so a
  // stale/other bot token in host env vars cannot override it.
  if (fileToken && REAL_TOKEN_RE.test(fileToken)) return fileToken;
  if (envToken && !DEAD_TOKEN_PREFIXES.some((p) => envToken.startsWith(p))) return envToken;
  return fileToken || envToken;
}

function tgApiBase() {
  return String(process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, '');
}

function tgApiUrl(method) {
  const token = getToken();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN missing');
  return `${tgApiBase()}/bot${token}/${method}`;
}

function webhookSecret(token) {
  // Same derivation as py/bot.py:webhook_secret()
  return crypto.createHash('sha256').update('somu-webhook:' + String(token || '')).digest('hex').slice(0, 40);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escHtml = (s) =>
  String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function fmtSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(0) + ' MB';
  return (n / 1024).toFixed(0) + ' KB';
}

/* ------------------------------------------------------------------ Telegram */

async function tg(method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(tgApiUrl(method), {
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
        const err = new Error(j.description || `telegram ${method} failed`);
        err.tg = j;
        throw err;
      }
      return j.result;
    } catch (e) {
      if (e.tg || attempt >= 2) throw e;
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
  const res = await fetch(tgApiUrl(method), {
    method: 'POST',
    body: fd,
    signal: AbortSignal.timeout(180000),
  });
  const j = await res.json().catch(() => null);
  if (!j || !j.ok) throw new Error((j && j.description) || `upload HTTP ${res.status}`);
  return j.result;
}

/* ------------------------------------------------------------------ MovieBox */

let _client = null;
function client() {
  if (!_client) _client = new MovieBoxClient();
  return _client;
}

function pickSubject(raw) {
  if (!raw) return null;
  let s = raw;
  if (s.subject && typeof s.subject === 'object') s = s.subject;
  if (!s.subjectId && !s.id) return null;
  return s;
}

async function searchItems(q) {
  const j = await client().search(q, 1, 8);
  const d = (j && j.data) || {};
  const items = d.items || d.subjects || [];
  return items.map((it) => (it && it.subject ? it.subject : it)).filter((s) => s && (s.subjectId || s.id));
}

async function getDetail(id) {
  const j = await client().detail(id);
  const d = (j && j.data) || {};
  let seasons = [];
  try {
    const s = await client().seasonInfo(id);
    seasons = ((s && s.data) || {}).seasons || [];
  } catch (_) { /* seasons are optional */ }
  return { d, seasons };
}

const homeCache = new Map();
async function homeRows(tabId) {
  const hit = homeCache.get(tabId);
  if (hit && Date.now() - hit.ts < 5 * 60 * 1000) return hit.items;
  const j = await client().homeTab(tabId, 1);
  const items = ((j && j.data) || {}).items || [];
  homeCache.set(tabId, { ts: Date.now(), items });
  return items;
}

async function playInfo(id, se, ep) {
  const dp = base62DetailPath(id);
  const raw = await client().webPlay(id, se, ep, dp);
  const streams = (raw && raw.data && raw.data.streams) || [];
  const referer = DETAIL_SITE + '/detail/' + dp;
  return { raw, streams, referer };
}

/* -------------------------------------------------------------- public origin */

function publicBase() {
  const envUrl = String(
    process.env.PUBLIC_URL ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL ||
    process.env.VERCEL_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    ''
  ).trim();
  if (envUrl) {
    const u = envUrl.indexOf('://') === -1 ? 'https://' + envUrl : envUrl;
    return u.replace(/\/$/, '');
  }
  const candidates = ['/tmp/opencode/somu-tunnel.log', '/tmp/opencode/tunnel.log'];
  let best = null;
  for (const f of candidates) {
    try {
      const st = fs.statSync(f);
      if (!best || st.mtimeMs > best.mtimeMs) {
        const m = fs.readFileSync(f, 'utf8').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m) best = { mtimeMs: st.mtimeMs, url: m[0] };
      }
    } catch (_) { /* ignore */ }
  }
  return best ? best.url : LOCAL;
}

/* ------------------------------------------------------------------ watchlist */

function watchlistFile() {
  if (process.env.TG_WATCHLIST_FILE) return process.env.TG_WATCHLIST_FILE;
  return path.join(os.tmpdir(), 'opencode', 'tg_watchlist.json');
}

function loadWatchlist() {
  try {
    const db = JSON.parse(fs.readFileSync(watchlistFile(), 'utf8'));
    return db && typeof db === 'object' ? db : {};
  } catch (_) {
    return {};
  }
}
function saveWatchlist(db) {
  try {
    const f = watchlistFile();
    const dir = path.dirname(f);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(f, JSON.stringify(db));
  } catch (_) { /* serverless filesystem may be read-only/ephemeral */ }
}
function watchlistOf(chatId) {
  const db = loadWatchlist();
  return Array.isArray(db[String(chatId)]) ? db[String(chatId)] : [];
}
function addWatchlist(chatId, item) {
  const db = loadWatchlist();
  const key = String(chatId);
  const list = Array.isArray(db[key]) ? db[key] : [];
  if (!list.some((x) => String(x.id) === String(item.id))) list.push(item);
  db[key] = list.slice(-50);
  saveWatchlist(db);
}

/* ------------------------------------------------------------------ media */

function mediaHostAllowed(raw) {
  let host = '';
  try { host = (new URL(raw).hostname || '').toLowerCase().replace(/\.+$/, ''); } catch (_) { return false; }
  if (!host) return false;
  return MEDIA_SUFFIXES.some((s) => {
    const bare = s.replace(/^\.+/, '');
    return host === bare || host.endsWith(s);
  });
}

async function fetchMedia(url, headers, timeoutMs) {
  if (!mediaHostAllowed(url)) throw new MboxError('media host not allowed');
  const r = await requestBuffer(url, {
    method: 'GET',
    headers: Object.assign({
      'User-Agent': UA,
      Referer: DETAIL_SITE + '/',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
    }, headers || {}),
    timeout: timeoutMs || 60000,
    maxRedirects: 3,
    validate: (next) => { if (!mediaHostAllowed(next)) throw new MboxError('redirect host not allowed'); },
  });
  return r;
}

/* ------------------------------------------------------------------ keyboards */

function subjectButtons(rawList, limit = 12) {
  return (rawList || [])
    .map(pickSubject)
    .filter(Boolean)
    .slice(0, limit)
    .map((s) => {
      const id = s.subjectId || s.id;
      const title = String(s.title || 'बिना शीर्षक');
      const year = String(s.releaseDate || '').slice(0, 4);
      const icon = Number(s.subjectType) === 2 ? '📺' : '🎬';
      return [{ text: `${icon} ${title}${year ? ` (${year})` : ''}`.slice(0, 60), callback_data: `d:${id}` }];
    });
}

function mainMenuKeyboard() {
  const base = publicBase();
  return {
    inline_keyboard: [
      [{ text: '🔍 खोजें', callback_data: 'm:search' }, { text: '🔥 ट्रेंडिंग', callback_data: 'm:trending' }],
      [{ text: '🎬 फ़िल्में', callback_data: 't:2' }, { text: '📺 टीवी शो', callback_data: 't:5' }],
      [{ text: '⭐ एनीमे', callback_data: 't:8' }, { text: '🧒 किड्स', callback_data: 't:23' }],
      [{ text: '🗂 कैटेगरी', callback_data: 'm:cats' }, { text: '👁 वॉचलिस्ट', callback_data: 'm:watchlist' }],
      [{ text: '🌐 वेब ऐप में देखें', web_app: { url: base + '/#/home/1' } }],
    ],
  };
}

function welcomeText() {
  return (
    '🎬 <b>SOMU MOVIE BOX</b>\n<i>WATCH • STREAM • ENJOY</i>\n\n' +
    '✅ <b>स्वागत है!</b>\n\n' +
    '🔍 <b>स्मार्ट खोज</b> — नाम लिखें, सीधा मिल जाएगा\n' +
    '📥 <b>HD डाउनलोड</b> — 480p · 720p · 1080p लिंक\n' +
    '▶️ <b>ऑनलाइन देखें</b> — बिना डाउनलोड, सीधा स्ट्रीम\n' +
    '🎞 <b>मल्टी ऑडियो</b> — हिंदी · English · तमिल · तेलुगु\n' +
    '🔥 <b>ट्रेंडिंग</b> · 🗂 <b>कैटेगरी</b> · 👁 <b>वॉचलिस्ट</b>\n\n' +
    '<b>तेज़ • फ्री • 24×7</b>\n👇 नीचे बटन से शुरू करें'
  );
}

async function editOrSend(chatId, msgId, text, keyboard) {
  if (msgId) {
    try {
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text,
        parse_mode: 'HTML',
        reply_markup: keyboard,
      });
      return;
    } catch (_) { /* fall back to a new message */ }
  }
  await tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: keyboard });
}

/* ------------------------------------------------------------------- menus */

async function showMenu(chatId, msgId) {
  await editOrSend(chatId, msgId, welcomeText(), mainMenuKeyboard());
}

async function showCats(chatId, msgId) {
  await editOrSend(chatId, msgId, '🗂 <b>कैटेगरी</b> — क्या देखना है?', {
    inline_keyboard: [
      [{ text: '🎬 फ़िल्में', callback_data: 't:2' }, { text: '📺 टीवी शो', callback_data: 't:5' }],
      [{ text: '⭐ एनीमे', callback_data: 't:8' }, { text: '🧒 किड्स', callback_data: 't:23' }],
      [{ text: '🔥 ट्रेंडिंग', callback_data: 'm:trending' }],
      [{ text: '🏠 मेन्यू', callback_data: 'm:menu' }],
    ],
  });
}

async function showTab(chatId, msgId, tabId) {
  try {
    const items = await homeRows(tabId);
    const rows = [];
    items.forEach((it, i) => {
      if ((it.subjects || []).length > 0) {
        rows.push([{ text: ('📂 ' + String(it.title || 'सूची').trim()).slice(0, 60), callback_data: `r:${tabId}:${i}` }]);
      }
    });
    rows.splice(11);
    rows.push([{ text: '🔙 कैटेगरी', callback_data: 'm:cats' }, { text: '🏠 मेन्यू', callback_data: 'm:menu' }]);
    const label = TAB_NAMES[tabId] || 'टैब ' + tabId;
    await editOrSend(chatId, msgId, `🗂 <b>${escHtml(label)}</b> — कैटेगरी चुनें:`, { inline_keyboard: rows });
  } catch (e) {
    await editOrSend(chatId, msgId, '❌ कैटेगरी लोड नहीं हो सकीं: ' + escHtml(e.message), {
      inline_keyboard: [[{ text: '🏠 मेन्यू', callback_data: 'm:menu' }]],
    });
  }
}

async function showRow(chatId, msgId, tabId, idx) {
  try {
    const items = await homeRows(tabId);
    const row = items[idx];
    if (!row || !(row.subjects || []).length) {
      await editOrSend(chatId, msgId, '😕 इस कैटेगरी में कुछ नहीं मिला।', {
        inline_keyboard: [[{ text: '🔙 वापस', callback_data: `t:${tabId}` }, { text: '🏠 मेन्यू', callback_data: 'm:menu' }]],
      });
      return;
    }
    const rows = subjectButtons(row.subjects, 12);
    rows.push([{ text: '🔙 वापस', callback_data: `t:${tabId}` }, { text: '🏠 मेन्यू', callback_data: 'm:menu' }]);
    await editOrSend(chatId, msgId, `📂 <b>${escHtml(String(row.title || '').trim())}</b>\nविवरण + प्ले के लिए टैप करें:`, {
      inline_keyboard: rows,
    });
  } catch (e) {
    await editOrSend(chatId, msgId, '❌ लोड नहीं हो सका: ' + escHtml(e.message), {
      inline_keyboard: [[{ text: '🏠 मेन्यू', callback_data: 'm:menu' }]],
    });
  }
}

async function showTrending(chatId, msgId) {
  try {
    const items = await homeRows(1);
    const withSubs = items.filter((it) => (it.subjects || []).length > 0);
    const row = withSubs.find((it) => /trending/i.test(it.title || '')) || withSubs[0];
    const subs = row ? row.subjects : [];
    const rows = subjectButtons(subs, 12);
    rows.push([{ text: '🔍 नई खोज', callback_data: 'm:search' }, { text: '🏠 मेन्यू', callback_data: 'm:menu' }]);
    await editOrSend(chatId, msgId, `🔥 <b>${escHtml(String((row && row.title) || 'ट्रेंडिंग').trim())}</b>`, {
      inline_keyboard: rows,
    });
  } catch (e) {
    await editOrSend(chatId, msgId, '❌ ट्रेंडिंग लोड नहीं हो सकी: ' + escHtml(e.message), {
      inline_keyboard: [[{ text: '🏠 मेन्यू', callback_data: 'm:menu' }]],
    });
  }
}

async function showWatchlist(chatId, msgId) {
  const list = watchlistOf(chatId);
  if (!list.length) {
    await editOrSend(
      chatId,
      msgId,
      '👁 <b>वॉचलिस्ट</b>\n\nअभी खाली है — किसी टाइटल का विवरण खोलें और ➕ वॉचलिस्ट दबाएँ।',
      { inline_keyboard: [[{ text: '🏠 मेन्यू', callback_data: 'm:menu' }]] }
    );
    return;
  }
  const rows = list.map((x) => [{ text: ('🎬 ' + (x.title || x.id)).slice(0, 60), callback_data: `d:${x.id}` }]);
  rows.push([{ text: '🏠 मेन्यू', callback_data: 'm:menu' }]);
  await editOrSend(chatId, msgId, '👁 <b>वॉचलिस्ट</b> — खोलने के लिए टैप करें:', { inline_keyboard: rows });
}

/* ------------------------------------------------------------------- flows */

async function onSearch(chatId, q) {
  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  let items;
  try {
    items = await searchItems(q);
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ खोज विफल: ${e.message}` });
    return;
  }
  if (!items.length) {
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: `😕 "<b>${escHtml(q)}</b>" के लिए कुछ नहीं मिला।\nदूसरा नाम आज़माएँ या /start दबाएँ।`,
    });
    return;
  }
  const rows = subjectButtons(items, 8);
  rows.push([{ text: '🔍 नई खोज', callback_data: 'm:search' }, { text: '🏠 मेन्यू', callback_data: 'm:menu' }]);
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text: `🔍 <b>${escHtml(q)}</b> — परिणाम:\nकिसी टाइटल पर टैप करें (विवरण + प्ले)।`,
    reply_markup: { inline_keyboard: rows },
  });
}

// MovieBox replaced most trailers with a 23s "app update" notice clip.
const TRAILER_PROMO_MARKERS = ['80da52722ee7de7a4303290af6783424'];

function isPromoVideo(url, size, duration) {
  const u = String(url || '');
  if (TRAILER_PROMO_MARKERS.some((m) => u.includes(m))) return true;
  const sz = Number(size) || 0;
  const du = Number(duration) || 0;
  if (sz === 824720 && (du <= 0 || du <= 35)) return true;
  return false;
}

function genuineTrailer(d) {
  const trailer = (d && d.trailer) || {};
  const v = trailer.VideoAddress;
  let meta = v && typeof v === 'object' ? v : {};
  let url = typeof v === 'object' && v ? v.url : null;
  if (!url) {
    const pre = d && d.preVideoAddress;
    if (Array.isArray(pre) && pre.length && pre[0] && typeof pre[0] === 'object') {
      url = pre[0].url;
      meta = pre[0];
    }
  }
  if (!url) return null;
  if (isPromoVideo(url, meta.size, meta.duration)) return null;
  return url;
}

async function onDetail(chatId, id) {
  let d, seasons;
  try {
    ({ d, seasons } = await getDetail(id));
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ विवरण लोड नहीं हो सका: ${e.message}` });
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
  const lines = [`<b>${escHtml(d.title || 'बिना शीर्षक')}</b>`];
  if (metas) lines.push(metas);
  if (d.genre) lines.push(`🏷 ${escHtml(d.genre)}`);
  lines.push(isSeries ? `📺 टीवी सीरीज़${usable.length ? ` · ${usable.length} सीज़न` : ''}` : '🎬 फ़िल्म');
  if (desc) lines.push('', escHtml(desc));
  const caption = lines.join('\n').slice(0, 1024);

  const watchUrl = `${publicBase()}/#/watch/${encodeURIComponent(id)}?se=${se}&ep=${ep}`;
  const trailerUrl = genuineTrailer(d);
  const rows = [];
  if (trailerUrl) rows.push([{ text: '🎬 प्रीव्यू', callback_data: `p:${id}` }]);
  rows.push([{ text: '▶️ ऑनलाइन देखें', web_app: { url: watchUrl } }]);
  rows.push([{ text: '📥 डाउनलोड / क्वालिटी', callback_data: `dl:${id}` }, { text: '➕ वॉचलिस्ट', callback_data: `wl:${id}` }]);
  rows.push([{ text: '🔍 नई खोज', callback_data: 'm:search' }, { text: '🏠 मेन्यू', callback_data: 'm:menu' }]);
  const markup = { inline_keyboard: rows };

  const cover = d.cover && (typeof d.cover === 'string' ? d.cover : d.cover.url);
  let photoSent = false;
  if (cover) {
    try {
      const r = await fetchMedia(cover, {
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      }, 60000);
      const ctype = String(r.headers['content-type'] || '').toLowerCase();
      if (r.status === 200 && (ctype.startsWith('image/') || ctype === '' || ctype === 'application/octet-stream')) {
        await tgUpload(
          'sendPhoto',
          { chat_id: chatId, caption, parse_mode: 'HTML', reply_markup: markup },
          'photo', r.body, 'cover.jpg', 'image/jpeg'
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
    d = (await client().detail(id)).data || {};
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ प्रीव्यू विफल: ${e.message}` });
    return;
  }
  const url = genuineTrailer(d);
  if (!url) {
    await tg('sendMessage', { chat_id: chatId, text: 'इस टाइटल का ऑफ़िशियल प्रीव्यू उपलब्ध नहीं है।' });
    return;
  }
  try {
    const r = await fetchMedia(url, {}, 120000);
    if (r.status !== 200) throw new Error(`stream HTTP ${r.status}`);
    const buf = r.body;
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
    await tg('sendMessage', { chat_id: chatId, text: `❌ प्रीव्यू भेजने में दिक्कत: ${e.message}` });
  }
}

async function onDownload(chatId, id) {
  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  try {
    const { d, seasons } = await getDetail(id);
    const usable = (seasons || []).filter((s) => Number(s.maxEp) > 0);
    const isSeries = Number(d.subjectType) === 2 || usable.length > 0;
    let se = 0;
    let ep = 0;
    if (isSeries && usable.length) {
      se = usable[0].se != null ? usable[0].se : 1;
      ep = 1;
    }
    const { streams, referer } = await playInfo(id, se, ep);
    if (!streams.length) {
      await tg('sendMessage', { chat_id: chatId, text: '❌ इस एपिसोड के लिए कोई स्ट्रीम नहीं मिली।' });
      return;
    }
    const base = publicBase();
    const rows = streams.map((s) => {
      const res = String(s.resolutions || '').split(',')[0].trim();
      const label = `${res ? res + 'p' : 'Auto'} ${s.codecName || s.format || ''}${s.size ? ' · ' + fmtSize(s.size) : ''}`.trim();
      const url = `${base}/api/stream?url=${encodeURIComponent(s.url)}&ref=${encodeURIComponent(referer)}`;
      return [{ text: ('📥 ' + label).slice(0, 60), url }];
    });
    rows.push([{ text: '🏠 मेन्यू', callback_data: 'm:menu' }]);
    const title = `${d.title || 'टाइटल'}${isSeries && usable.length ? ` · S${se} E${ep}` : ''}`;
    await tg('sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: `📥 <b>${escHtml(title)}</b>\nक्वालिटी लिंक (टैप करके स्ट्रीम/डाउनलोड करें):`,
      reply_markup: { inline_keyboard: rows },
    });
  } catch (e) {
    await tg('sendMessage', { chat_id: chatId, text: `❌ डाउनलोड लिंक लोड नहीं हो सके: ${e.message}` });
  }
}

async function onWatchlistAdd(chatId, id) {
  try {
    const d = (await client().detail(id)).data || {};
    addWatchlist(chatId, { id: String(id), title: d.title || '#' + id });
  } catch (_) {
    addWatchlist(chatId, { id: String(id), title: '#' + id });
  }
}

/* ------------------------------------------------------------------- update */

async function handleUpdate(upd) {
  if (!upd || typeof upd !== 'object') return;
  if (upd.message) {
    const m = upd.message;
    const chatId = m.chat && m.chat.id;
    const text = (m.text || '').trim();
    if (!chatId || !text) return;
    if (text === '/start' || text === '/menu') return showMenu(chatId, null);
    if (text === '/help') {
      return tg('sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          '🎬 <b>SOMU MOVIE BOX</b>\n\n' +
          'मूवी/सीरीज़ का नाम लिखें → परिणाम → टाइटल पर टैप → विवरण + प्ले।\n\n' +
          'कमांड: /start · /menu · /trending · /search <i>नाम</i> · /help\n' +
          'वेब ऐप: नीचे मेन्यू का <b>🌐 वेब ऐप में देखें</b> बटन।',
      });
    }
    if (text === '/trending') return showTrending(chatId, null);
    if (text.startsWith('/search')) {
      const q = text.slice(7).trim();
      if (!q) {
        return tg('sendMessage', { chat_id: chatId, text: '🔍 मूवी या सीरीज़ का नाम लिखें — जैसे /search Avatar' });
      }
      return onSearch(chatId, q);
    }
    return onSearch(chatId, text.slice(0, 120));
  }

  if (upd.callback_query) {
    const cq = upd.callback_query;
    const chatId = cq.message && cq.message.chat && cq.message.chat.id;
    const msgId = cq.message && cq.message.message_id;
    const data = cq.data || '';
    const parts = data.split(':');
    const act = parts[0];
    // always answer quickly
    let toastText = '';
    if (act === 'wl') {
      await onWatchlistAdd(chatId, parts[1]).catch(() => {});
      toastText = '✅ वॉचलिस्ट में जुड़ गया';
    }
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: toastText }).catch(() => {});
    if (!chatId) return;

    if (act === 'm') {
      if (parts[1] === 'menu') return showMenu(chatId, msgId);
      if (parts[1] === 'search') {
        return tg('sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text: '🔍 मूवी या सीरीज़ का नाम लिखें…',
        });
      }
      if (parts[1] === 'trending') return showTrending(chatId, msgId);
      if (parts[1] === 'cats') return showCats(chatId, msgId);
      if (parts[1] === 'watchlist') return showWatchlist(chatId, msgId);
      return;
    }
    if (act === 't') return showTab(chatId, msgId, Number(parts[1]));
    if (act === 'r') return showRow(chatId, msgId, Number(parts[1]), Number(parts[2]));
    if (act === 'd') return onDetail(chatId, parts[1]);
    if (act === 'p') return onPreview(chatId, parts[1]);
    if (act === 'dl') return onDownload(chatId, parts[1]);
  }
}

/* ------------------------------------------------------------------ webhook */

function readJsonBody(req) {
  return new Promise((resolve) => {
    const body = req.body;
    if (body !== undefined && body !== null && !Buffer.isBuffer(body)) {
      if (typeof body === 'string') {
        try { return resolve(JSON.parse(body)); } catch (_) { return resolve(null); }
      }
      if (typeof body === 'object') return resolve(body);
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : null);
      } catch (_) { resolve(null); }
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { finish(); return; }
      chunks.push(c);
    });
    req.on('end', finish);
    req.on('error', finish);
    req.on('close', finish);
  });
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function handleTelegramWebhook(req, res) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'POST') {
    return sendJson(res, 200, { ok: true, service: 'somu-telegram-webhook' });
  }
  const token = getToken();
  if (token) {
    const expected = webhookSecret(token);
    const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    if (got !== expected) return sendJson(res, 403, { error: 'forbidden' });
  }
  const update = await readJsonBody(req);
  if (update && typeof update === 'object') {
    try {
      await handleUpdate(update);
    } catch (e) {
      console.error('[telegram] update error:', e && e.message);
    }
  }
  return sendJson(res, 200, { ok: true });
}

module.exports = {
  welcomeText, mainMenuKeyboard, subjectButtons, publicBase,
  searchItems, getDetail, homeRows, playInfo, showMenu, showCats, showTab, showRow,
  showTrending, showWatchlist, onSearch, onDetail, onPreview, onDownload,
  onWatchlistAdd, handleUpdate, watchlistOf, addWatchlist,
  tg, tgUpload, getToken, webhookSecret, handleTelegramWebhook,
};
