'use strict';
// MovieBox / aoneroom API client — Node port of moviebox_client.php.
// Protocol recovered from MovieBox.apk (com.community.oneroom).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { requestBuffer, proxyUrl } = require('./transport');

const SECRET_B64 = '76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O';
const API_HOSTS = ['api6.aoneroom.com', 'api4sg.aoneroom.com', 'api5.aoneroom.com', 'api4.aoneroom.com', 'api3.aoneroom.com'];
const WEB_HOSTS = ['h5-api.aoneroom.com', 'moviebox01.com', '123moviesfree.club', 'movieboxonline.net'];
const DETAIL_SITE = 'https://moviebox01.com';
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36';
const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

class MboxError extends Error {}

// Per-instance persistent-ish state (works on Vercel /tmp; also fine in-memory).
const STATE_DIR = process.env.MOVIEBOX_STATE_DIR || os.tmpdir();
function stateFile(name) { return path.join(STATE_DIR, 'somu_' + name + '.json'); }
function readState(name) {
  try {
    const raw = fs.readFileSync(stateFile(name), 'utf8');
    const j = JSON.parse(raw);
    return j && typeof j === 'object' ? j : null;
  } catch (_) { return null; }
}
function writeState(name, val) {
  try { fs.writeFileSync(stateFile(name), JSON.stringify(val), { flag: 'w' }); } catch (_) { /* ignore */ }
}
function clearState(name) { try { fs.unlinkSync(stateFile(name)); } catch (_) { /* ignore */ } }

function md5hex(data) { return crypto.createHash('md5').update(data).digest('hex'); }
function secretBytes() {
  const s = SECRET_B64.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(s, 'base64');
}
function uuidHex() { return crypto.randomBytes(16).toString('hex'); }
function uuidV4() {
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// Canonical path: percent-decode query, drop empties, sort by key.
function canonicalPath(file) {
  const pos = file.indexOf('?');
  if (pos === -1) return file;
  const p = file.slice(0, pos);
  const query = file.slice(pos + 1);
  let decoded = query;
  try { decoded = decodeURIComponent(query.replace(/\+/g, ' ')); } catch (_) { /* keep raw */ }
  const parts = decoded.split('&').filter((x) => x !== '');
  parts.sort((a, b) => {
    const ka = a.split('=')[0];
    const kb = b.split('=')[0];
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return p + '?' + parts.join('&');
}

function base62DetailPath(subjectId, detail) {
  if (detail && typeof detail === 'object') {
    const du = detail.detailUrl || '';
    if (du) {
      let p = du;
      try { p = new URL(du).pathname; } catch (_) { /* keep */ }
      const pos = p.indexOf('/detail/');
      if (pos !== -1) {
        const seg = p.slice(pos + 8).replace(/^\/+|\/+$/g, '');
        if (seg !== '') return seg.split('/')[0];
      }
    }
  }
  // BigInt: subject ids are 19-digit and lose precision in Number.
  let n;
  try { n = BigInt(String(subjectId)); } catch (_) { return String(subjectId); }
  if (n <= 0n) return String(subjectId);
  let out = '';
  while (n > 0n) {
    out += BASE62[Number(n % 62n)];
    n = n / 62n;
  }
  return out;
}

class MovieBoxClient {
  constructor(region, timezone) {
    this.region = region || 'IN';
    this.timezone = timezone || 'Asia/Calcutta';
    const st = readState('client');
    this.deviceId = (st && st.device_id) || uuidHex();
    this.gaid = (st && st.gaid) || uuidV4();
    if (!st || !st.device_id) writeState('client', { device_id: this.deviceId, gaid: this.gaid });
  }

  clientInfo() {
    return JSON.stringify({
      package_name: 'com.community.oneroom',
      version_name: '4.0.03.1020.03',
      version_code: 50020133,
      os: 'android',
      os_version: '14',
      install_store: 'official',
      brand: 'Google',
      model: 'Pixel 8',
      system_language: 'en',
      net: 'NETWORK_WIFI',
      region: this.region,
      timezone: this.timezone,
      sp_code: '',
      device_id: this.deviceId,
      gaid: this.gaid,
    });
  }

  headersFor(method, url, body, token) {
    const ts = String(Math.round(Date.now()));
    let file = '/';
    try {
      const u = new URL(url);
      file = u.pathname + (u.search || '');
    } catch (_) { /* keep */ }
    const bodyStr = body != null && body !== '' ? String(body) : null;
    const bodyMd5 = bodyStr !== null ? md5hex(bodyStr) : '';
    const sigStr = [
      method.toUpperCase(),
      'application/json',
      'application/json',
      bodyStr !== null ? String(Buffer.byteLength(bodyStr)) : '',
      ts,
      bodyMd5,
      canonicalPath(file),
    ].join('\n');
    const sig = crypto.createHmac('md5', secretBytes()).update(sigStr).digest('base64');
    const reversed = ts.split('').reverse().join('');
    const h = {
      'User-Agent': UA,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Connection': 'close',
      'x-client-token': ts + ',' + md5hex(reversed),
      'x-tr-signature': ts + '|2|' + sig,
      'x-client-info': this.clientInfo(),
      'x-client-status': '0',
    };
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  }

  async curlJson(method, url, headers, body, timeout) {
    // `timeout` is in SECONDS (same contract as the PHP client); transport wants ms.
    const timeoutMs = Math.max(1, Number(timeout) || 20) * 1000;
    let res;
    try {
      res = await requestBuffer(url, {
        method,
        headers,
        body: body != null && method !== 'GET' ? body : null,
        timeout: timeoutMs,
        maxRedirects: 0,
      });
    } catch (e) {
      throw new MboxError('Request failed: ' + e.message);
    }
    return [res.status, res.body.toString('utf8')];
  }

  getToken() {
    const t = readState('token');
    if (t && t.token && t.at && (Date.now() - Number(t.at) < 1800 * 1000)) return t;
    return null;
  }
  saveToken(token, hostIdx) { writeState('token', { token, at: Date.now(), host_idx: hostIdx }); }
  clearToken() { clearState('token'); }

  async login(hostIdx) {
    const base = 'https://' + API_HOSTS[hostIdx % API_HOSTS.length];
    const url = base + '/wefeed-mobile-bff/user-api/visitor-login';
    const body = '{}';
    const [status, resp] = await this.curlJson('POST', url, this.headersFor('POST', url, body, null), body, 15);
    if (status !== 200) throw new MboxError('visitor-login HTTP ' + status + ' on ' + base);
    let j = null;
    try { j = JSON.parse(resp); } catch (_) { /* ignore */ }
    const token = j && j.data && j.data.token;
    if (!token) throw new MboxError('visitor-login bad response');
    this.saveToken(token, hostIdx);
    return token;
  }

  async ensureToken(force) {
    if (!force) {
      const t = this.getToken();
      if (t) return [t.token, Number(t.host_idx || 0)];
    }
    let start = 0;
    const t = this.getToken();
    if (t) start = Number(t.host_idx || 0);
    let last = null;
    for (let i = 0; i < API_HOSTS.length; i++) {
      const idx = (start + i) % API_HOSTS.length;
      try {
        const token = await this.login(idx);
        return [token, idx];
      } catch (e) { last = e; }
    }
    throw new MboxError('Token login failed: ' + (last ? last.message : 'unknown'));
  }

  async requestJson(method, path_, body, auth, timeout, retries) {
    if (auth === undefined) auth = true;
    if (timeout === undefined) timeout = 20; // seconds
    if (retries === undefined) retries = 5;
    const bodyBytes = body != null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    let last = null;
    let hostIdx = 0;
    let token = null;
    if (auth) {
      try { const r = await this.ensureToken(false); token = r[0]; hostIdx = r[1]; }
      catch (e) { last = e; token = null; }
    }
    for (let attempt = 0; attempt < retries; attempt++) {
      const idx = (hostIdx + attempt) % API_HOSTS.length;
      let base = 'https://' + API_HOSTS[idx];
      if (auth && !token) {
        try {
          const r = await this.ensureToken(true);
          token = r[0];
          base = 'https://' + API_HOSTS[r[1]];
        } catch (e) { last = e; token = null; continue; }
      }
      const url = base + (path_[0] === '/' ? path_ : '/' + path_);
      let status, resp;
      try {
        const r = await this.curlJson(method, url, this.headersFor(method, url, bodyBytes, token), bodyBytes, timeout);
        status = r[0]; resp = r[1];
      } catch (e) { last = e; token = null; this.clearToken(); continue; }
      if (status === 401 || status === 407 || status === 440 || status === 441 || status >= 500) {
        last = new MboxError('HTTP ' + status + ' on ' + base + path_);
        token = null;
        this.clearToken();
        continue;
      }
      if (status >= 400) throw new MboxError('HTTP ' + status + ' ' + base + path_ + ': ' + resp.slice(0, 200));
      let j = null;
      try { j = JSON.parse(resp); } catch (_) { /* ignore */ }
      if (!j || typeof j !== 'object') throw new MboxError('Non-JSON response from ' + base + path_);
      if (j.code !== undefined && j.code !== 0) {
        throw new MboxError('API error ' + j.code + ' ' + (j.message || '') + ' for ' + path_);
      }
      if (auth && token) this.saveToken(token, idx);
      return j;
    }
    throw new MboxError('All API hosts failed for ' + path_ + ': ' + (last ? last.message : 'unknown'));
  }

  get(p) { return this.requestJson('GET', p, null, true); }
  post(p, body) { return this.requestJson('POST', p, body, true); }

  tabs() { return this.get('/wefeed-mobile-bff/subject-api/bottom-tab'); }
  homeTab(tabId, page) { return this.get('/wefeed-mobile-bff/tab-operating?tabId=' + tabId + '&pageNum=' + page); }
  search(keyword, page, perPage) {
    return this.post('/wefeed-mobile-bff/subject-api/search', { keyword, page, perPage });
  }
  searchSuggest(keyword) {
    return this.get('/wefeed-mobile-bff/subject-api/search-suggest?keyword=' + encodeURIComponent(keyword));
  }
  detail(subjectId) { return this.get('/wefeed-mobile-bff/subject-api/get?subjectId=' + encodeURIComponent(String(subjectId))); }
  seasonInfo(subjectId) { return this.get('/wefeed-mobile-bff/subject-api/season-info?subjectId=' + encodeURIComponent(String(subjectId))); }
  streamCaptions(subjectId, streamId) {
    return this.get('/wefeed-mobile-bff/subject-api/get-stream-captions?subjectId=' + encodeURIComponent(String(subjectId)) + '&streamId=' + encodeURIComponent(String(streamId)));
  }
  extCaptions(subjectId, resourceId, episode) {
    return this.get('/wefeed-mobile-bff/subject-api/get-ext-captions?subjectId=' + encodeURIComponent(String(subjectId)) + '&resourceId=' + encodeURIComponent(String(resourceId)) + '&episode=' + (Number(episode) || 0));
  }

  async webPlay(subjectId, se, ep, detailPath) {
    const r = await this.ensureToken(false);
    let token = r[0];
    if (!detailPath) detailPath = base62DetailPath(subjectId);
    const q = new URLSearchParams();
    // `seep=all` + the x-fetch-thief1 header below are REQUIRED: without them the
    // H5 play endpoint only returns the 23s "old version discontinued" notice clip.
    q.set('seep', 'all');
    q.set('subjectId', String(subjectId));
    q.set('se', String(Number(se) || 0));
    q.set('ep', String(Number(ep) || 0));
    q.set('detailPath', detailPath);
    q.set('streamSignType', '1');
    q.set('supportCodecs[hevc]', '1');
    q.set('supportCodecs[h264]', '1');
    const pageUrl = DETAIL_SITE + '/movies/' + detailPath + '?id=' + encodeURIComponent(String(subjectId));
    let last = null;
    for (const host of WEB_HOSTS) {
      const url = 'https://' + host + '/wefeed-h5api-bff/subject/play?' + q.toString();
      const h = {
        'User-Agent': UA,
        'Accept': 'application/json',
        'Referer': pageUrl,
        'Accept-Language': 'en',
        'sec-ch-ua': '"Chromium";v="159", "Not/A)Brand";v="8"',
        'sec-ch-ua-mobile': '?1',
        'sec-ch-ua-platform': '"Android"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'x-client-info': JSON.stringify({ timezone: this.timezone }),
        'x-no-high-risk-restrict': '0',
        'x-request-lang': 'en',
        'x-source': '',
        'x-u-aid': uuidV4(),
        'x-vip-restrict': '0',
        'Authorization': 'Bearer ' + token,
        // NOTE: these header values end with a NON-BREAKING SPACE (U+00A0),
        // exactly as the MovieBox H5 web player sends them. Upstream returns only
        // the 23s upgrade-notice preview clip unless both seep=all and
        // x-fetch-thief1 are present.
        'x-fetc-url': 'h5sec\u00a0',
        'x-fetch-thief': 'everyday\u00a0',
        'x-fetch-thief1': 'everyday1\u00a0',
      };
      let status, resp;
      try {
        const rr = await this.curlJson('GET', url, h, null, 15);
        status = rr[0]; resp = rr[1];
      } catch (e) { last = e; continue; }
      if (status === 401 || status === 441) {
        try {
          const tr = await this.ensureToken(true);
          token = tr[0];
          h.Authorization = 'Bearer ' + token;
          const rr = await this.curlJson('GET', url, h, null, 15);
          status = rr[0]; resp = rr[1];
        } catch (e) { last = e; continue; }
      }
      if (status !== 200) { last = new MboxError('web play HTTP ' + status + ' on ' + host); continue; }
      let j = null;
      try { j = JSON.parse(resp); } catch (_) { /* ignore */ }
      if (j && j.code === 0 && j.data && typeof j.data === 'object') return j;
      last = new MboxError('web play error ' + (j ? j.code : '?') + ' ' + (j ? j.message || '' : '') + ' on ' + host);
    }
    throw new MboxError(last ? last.message : 'web play failed');
  }
}

module.exports = { MovieBoxClient, MboxError, base62DetailPath, UA, DETAIL_SITE, proxyUrl };
