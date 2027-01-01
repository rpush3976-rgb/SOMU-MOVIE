'use strict';
// SOMU MOVIE BOX — API router (Node port of api.php).
const { MovieBoxClient, MboxError, UA, DETAIL_SITE } = require('./mbox');
const { follow, requestBuffer, proxyUrl } = require('./transport');
const tgbot = require('./tgbot');

const STREAM_HOST_SUFFIXES = ['.aoneroom.com', '.hakunaymatata.com', '.inmoviebox.com'];
const IMAGE_HOST_SUFFIXES = ['.aoneroom.com'];
const DEFAULT_STREAM_RELAY = 'https://somu-moviebox.vercel.app';
const RELEASE = '2027-01-01.3';

class BadArg extends Error {}

function env(name, dflt) {
  const v = process.env[name];
  return v === undefined || v === '' ? dflt : v;
}

function jsonOut(res, data, status) {
  status = status || 200;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}
function errOut(res, msg, status) { jsonOut(res, { error: msg }, status || 502); }

function hardenHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}

function hostOf(raw) {
  try { return (new URL(raw).hostname || '').toLowerCase(); } catch (_) { return ''; }
}

function sameOriginOk(req) {
  if (env('MOVIEBOX_PROTECT', '1') !== '1') return true;
  const origin = String(req.headers.origin || '').trim();
  const referer = String(req.headers.referer || '').trim();
  const source = origin || referer;
  if (!source) return true;
  const srcHost = hostOf(source);
  const reqHost = String(req.headers.host || 'localhost').split(':')[0].toLowerCase();
  const allowed = [reqHost, '127.0.0.1', 'localhost'];
  const extra = String(env('MOVIEBOX_ALLOWED_ORIGINS', '')).trim();
  if (extra) {
    for (const item of extra.split(',')) {
      let it = item.trim();
      if (!it) continue;
      if (it.indexOf('://') === -1) it = 'https://' + it;
      const h = hostOf(it);
      if (h) allowed.push(h);
    }
  }
  return srcHost !== '' && allowed.indexOf(srcHost) !== -1;
}

function hostAllowed(hostname, suffixes) {
  if (!hostname) return false;
  if (env('MOVIEBOX_ALLOW_ANY_STREAM_HOST', '0') === '1') return true;
  hostname = String(hostname).toLowerCase().replace(/\.+$/, '');
  for (const s of suffixes) {
    const bare = s.replace(/^\.+/, '').toLowerCase();
    if (hostname === bare || hostname.endsWith(s.toLowerCase())) return true;
  }
  return false;
}

function safeHttpUrl(raw, suffixes) {
  raw = String(raw || '').trim();
  if (!raw) throw new BadArg('missing url');
  let u;
  try { u = new URL(raw); } catch (_) { throw new BadArg('invalid url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BadArg('invalid url');
  if (!hostAllowed(u.hostname, suffixes)) throw new BadArg('host not allowed');
  return raw;
}

function safeReferer(raw) {
  const dflt = DETAIL_SITE + '/';
  raw = String(raw || '').trim();
  if (!raw) return dflt;
  const h = hostOf(raw);
  let proto = '';
  try { proto = new URL(raw).protocol; } catch (_) { /* ignore */ }
  if (proto === 'https:' && (h === 'moviebox01.com' || h.endsWith('.moviebox01.com'))) return raw;
  return dflt;
}

// --- tiny in-memory TTL cache (per serverless instance) ---
const memCache = new Map();
function cacheGet(key, ttl) {
  const e = memCache.get(key);
  if (!e) return null;
  if (e.exp < Date.now()) { memCache.delete(key); return null; }
  return e.val;
}
function cacheSet(key, val, ttl) {
  if (memCache.size > 600) {
    const first = memCache.keys().next();
    if (!first.done) memCache.delete(first.value);
  }
  memCache.set(key, { exp: Date.now() + ttl * 1000, val });
}
async function cacheGetOrSet(key, ttl, fn) {
  const v = cacheGet(key, ttl);
  if (v !== null) return v;
  const nv = await fn();
  cacheSet(key, nv, ttl);
  return nv;
}

function intArg(q, name, dflt, min, max) {
  const raw = q.get(name);
  const v = raw !== null && raw !== '' && Number.isFinite(Number(raw)) ? Math.trunc(Number(raw)) : dflt;
  let out = v;
  if (min != null) out = Math.max(min, out);
  if (max != null) out = Math.min(max, out);
  return out;
}
function requiredSubjectId(q) {
  const sid = String(q.get('subjectId') || q.get('id') || '').trim();
  if (!/^[0-9]{1,25}$/.test(sid)) throw new BadArg('subjectId must be a numeric id');
  return sid;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const client = new MovieBoxClient();

async function handleApi(pathname, req, res) {
  hardenHeaders(res);
  if (!sameOriginOk(req)) return errOut(res, 'Forbidden', 403);

  const u = new URL(req.url || '/', 'http://localhost');
  const q = u.searchParams;
  const method = String(req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept, Origin');
    res.setHeader('Access-Control-Max-Age', '600');
    return res.end();
  }

  try {
    switch (pathname) {
      case '/health':
        return jsonOut(res, {
          ok: true,
          service: 'somu-movie-box',
          release: RELEASE,
          streamRelay: env('STREAM_RELAY_URL', DEFAULT_STREAM_RELAY).replace(/\/+$/, ''),
        });

      case '/telegram':
        return await tgbot.handleTelegramWebhook(req, res);

      case '/tabs':
        return jsonOut(res, await cacheGetOrSet('tabs', 300, () => client.tabs()));

      case '/home': {
        const tabId = intArg(q, 'tabId', 1, 0, 100000);
        const page = intArg(q, 'page', 1, 1, 100);
        return jsonOut(res, await cacheGetOrSet('home:' + tabId + ':' + page, 300, () => client.homeTab(tabId, page)));
      }

      case '/search': {
        const keyword = String(q.get('q') || '').trim();
        if (!keyword) return errOut(res, 'q is required', 400);
        if (keyword.length > 120) return errOut(res, 'query too long', 400);
        const page = intArg(q, 'page', 1, 1, 500);
        const perPage = intArg(q, 'perPage', 20, 1, 40);
        const key = 'search:' + keyword.toLowerCase() + ':' + page + ':' + perPage;
        return jsonOut(res, await cacheGetOrSet(key, 120, () => client.search(keyword, page, perPage)));
      }

      case '/suggest': {
        const keyword = String(q.get('q') || '').trim();
        if (!keyword) return jsonOut(res, { code: 0, message: 'ok', data: { items: [] } });
        if (keyword.length > 80) return errOut(res, 'query too long', 400);
        return jsonOut(res, await cacheGetOrSet('suggest:' + keyword.toLowerCase(), 120, () => client.searchSuggest(keyword)));
      }

      case '/detail': {
        const sid = requiredSubjectId(q);
        return jsonOut(res, await cacheGetOrSet('detail:' + sid, 600, () => client.detail(sid)));
      }

      case '/season': {
        const sid = requiredSubjectId(q);
        return jsonOut(res, await cacheGetOrSet('season:' + sid, 600, () => client.seasonInfo(sid)));
      }

      case '/play': {
        const sid = requiredSubjectId(q);
        const se = intArg(q, 'se', 0, 0, 1000);
        const ep = intArg(q, 'ep', 0, 0, 10000);
        const rawDp = String(q.get('detailPath') || '').trim();
        const detailPath = /^[0-9A-Za-z]{1,32}$/.test(rawDp) ? rawDp : base62(sid);
        const payload = await client.webPlay(sid, se, ep, detailPath);
        payload.detailPath = detailPath;
        payload.referer = DETAIL_SITE + '/detail/' + detailPath;
        return jsonOut(res, payload);
      }

      case '/captions': {
        const sid = requiredSubjectId(q);
        const resourceId = String(q.get('resourceId') || '').trim();
        if (!resourceId || resourceId.length > 40 || !/^[0-9A-Za-z_-]+$/.test(resourceId)) {
          return errOut(res, 'resourceId is required', 400);
        }
        const episode = intArg(q, 'episode', 0, 0, 10000);
        let captions = [];
        try {
          const ext = await client.extCaptions(sid, resourceId, episode);
          captions = (ext.data && ext.data.extCaptions) || [];
        } catch (_) { captions = []; }
        if (!captions || !captions.length) {
          try {
            const caps = await client.streamCaptions(sid, resourceId);
            const d = caps.data || {};
            captions = d.extCaptions || d.captions || [];
          } catch (_) { captions = []; }
        }
        const out = [];
        for (const c of Array.isArray(captions) ? captions : []) {
          const url = c && c.url;
          if (!url) continue;
          let safe;
          try { safe = safeHttpUrl(url, STREAM_HOST_SUFFIXES); } catch (_) { continue; }
          out.push({
            id: c.id != null ? c.id : null,
            lan: c.lan || 'und',
            lanName: c.lanName || c.lan || 'Subtitle',
            url: '/api/subtitle?url=' + encodeURIComponent(safe),
          });
        }
        return jsonOut(res, { code: 0, data: { captions: out } });
      }

      case '/subtitle':
        return await serveSubtitle(q, res);

      case '/stream':
        return await serveStream(req, res, q);

      case '/image':
        return await serveImage(res, q);

      default:
        return errOut(res, 'not found', 404);
    }
  } catch (e) {
    if (e instanceof BadArg) return errOut(res, e.message, 400);
    if (e instanceof MboxError) return errOut(res, e.message, 502);
    return errOut(res, 'Unexpected server error', 500);
  }
}

function base62(subjectId) {
  // re-exported helper (kept local to avoid circular imports)
  const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let n;
  try { n = BigInt(String(subjectId)); } catch (_) { return String(subjectId); }
  if (n <= 0n) return String(subjectId);
  let out = '';
  while (n > 0n) { out += BASE62[Number(n % 62n)]; n = n / 62n; }
  return out;
}

// --- /api/subtitle : fetch upstream captions, convert to WebVTT ---
async function serveSubtitle(q, res) {
  let url;
  try { url = safeHttpUrl(q.get('url') || '', STREAM_HOST_SUFFIXES); }
  catch (e) { return errOut(res, e.message, 400); }
  let r;
  try {
    r = await follow(url, {
      method: 'GET',
      headers: { 'User-Agent': UA, 'Referer': DETAIL_SITE + '/', Accept: '*/*' },
      timeout: 20000,
      maxRedirects: 3,
      validate: (next) => { if (!hostAllowed(hostOf(next), STREAM_HOST_SUFFIXES)) throw new BadArg('Subtitle host not allowed'); },
    });
  } catch (e) { return errOut(res, 'Subtitle fetch failed', 502); }
  if (r.status !== 200) return errOut(res, 'Subtitle fetch failed', 502);
  const chunks = [];
  for await (const c of r.stream) chunks.push(c);
  let text = Buffer.concat(chunks).toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.indexOf('-->') === -1) return errOut(res, 'Unsupported subtitle format', 502);
  const lines = text.split(/\r\n|\n|\r/).map((l) => l.split(',').join('.'));
  const vtt = 'WEBVTT\n\n' + lines.join('\n').trim() + '\n';
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.end(vtt);
}

// --- /api/stream : proxy video/audio with Range support ---
async function serveStream(req, res, q) {
  let url;
  try { url = safeHttpUrl(q.get('url') || '', STREAM_HOST_SUFFIXES); }
  catch (e) { return errOut(res, e.message, 400); }
  const referer = safeReferer(q.get('ref') || '');
  const headers = {
    'User-Agent': UA,
    Referer: referer,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
  };
  const range = req.headers.range;
  if (range) headers.Range = range;
  const method = String(req.method || 'GET').toUpperCase();

  let r;
  try {
    r = await follow(url, {
      method: method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      timeout: 0,
      maxRedirects: 3,
      validate: (next) => { if (!hostAllowed(hostOf(next), STREAM_HOST_SUFFIXES)) throw new BadArg('Stream host not allowed'); },
    });
  } catch (e) {
    return errOut(res, e.message === 'Stream host not allowed' ? e.message : 'Stream request failed', e.message === 'Stream host not allowed' ? 403 : 502);
  }

  const status = r.status;
  if (![200, 206, 416].includes(status)) {
    r.stream.resume();
    return errOut(res, 'Stream upstream HTTP ' + status, [403, 404, 429].includes(status) ? status : 502);
  }
  res.statusCode = status;
  for (const hn of ['content-type', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'content-length']) {
    if (r.headers[hn]) res.setHeader(hn, r.headers[hn]);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  if (['1', 'true', 'yes'].includes(String(q.get('dl') || '').trim().toLowerCase())) {
    const rawName = String(q.get('name') || '').replace(/[^A-Za-z0-9._ -]+/g, ' ').trim().replace(/ /g, '_').slice(0, 90) || 'video';
    const fname = /\.mp4$/i.test(rawName) ? rawName : rawName + '.mp4';
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
  }

  if (method === 'HEAD') { r.stream.resume(); return res.end(); }

  r.stream.on('error', () => { try { res.destroy(); } catch (_) { /* ignore */ } });
  res.on('close', () => { try { r.stream.destroy(); } catch (_) { /* ignore */ } });
  r.stream.pipe(res);
}

// --- /api/image : proxy posters/backdrops with redirect validation + retry ---
async function serveImage(res, q) {
  let url;
  try { url = safeHttpUrl(q.get('url') || '', IMAGE_HOST_SUFFIXES); }
  catch (e) { return errOut(res, e.message, 400); }
  const headers = {
    'User-Agent': UA,
    Referer: DETAIL_SITE + '/',
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Accept-Encoding': 'identity',
  };
  const attempts = 2;
  let lastErr = null;
  let lastStatus = 0;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(200);
    let r;
    try {
      r = await follow(url, {
        method: 'GET',
        headers,
        timeout: 30000,
        maxRedirects: 3,
        validate: (next) => { if (!hostAllowed(hostOf(next), IMAGE_HOST_SUFFIXES)) throw new BadArg('Image redirect not allowed'); },
      });
    } catch (e) {
      if (e instanceof BadArg) return errOut(res, e.message, 400);
      lastErr = e.message;
      continue;
    }
    const status = r.status;
    const ctype = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const okType = ctype === '' || ctype === 'application/octet-stream' || ctype === 'binary/octet-stream' || ctype.startsWith('image/');
    if (status !== 200 || !okType) {
      r.stream.resume();
      lastStatus = status;
      if ([429, 500, 502, 503, 504].includes(status)) continue; // retry
      return errOut(res, 'Image upstream HTTP ' + status, 502);
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', ctype || 'image/jpeg');
    if (r.headers['content-length']) res.setHeader('Content-Length', r.headers['content-length']);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    r.stream.on('error', () => { try { res.destroy(); } catch (_) { /* ignore */ } });
    res.on('close', () => { try { r.stream.destroy(); } catch (_) { /* ignore */ } });
    r.stream.pipe(res);
    return;
  }
  errOut(res, 'Image request failed: ' + (lastErr || ('HTTP ' + lastStatus)), 502);
}

module.exports = { handleApi };
