'use strict';
// Minimal HTTP(S) transport with optional CONNECT proxy tunnel.
// Node built-ins only — no npm dependencies (Vercel-friendly).
const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const path = require('path');

// Proxy resolution: env MOVIEBOX_PROXY first, then ./proxy.txt (first line).
function proxyUrl() {
  let p = String(process.env.MOVIEBOX_PROXY || '').trim();
  if (p) return p;
  try {
    const f = path.join(process.cwd(), 'proxy.txt');
    if (fs.existsSync(f)) {
      const line = fs.readFileSync(f, 'utf8').split(/\r?\n/)[0].trim();
      if (line && line[0] !== '#') return line;
    }
  } catch (_) { /* ignore */ }
  return '';
}

// Open a CONNECT tunnel to host:port through an HTTP proxy.
function tunnel(proxy, host, port) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(proxy.includes('://') ? proxy : 'http://' + proxy); }
    catch (e) { return reject(new Error('bad proxy url')); }
    const headers = { Host: host + ':' + port };
    if (u.username) {
      const user = decodeURIComponent(u.username);
      const pass = decodeURIComponent(u.password || '');
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
    }
    const req = http.request({
      host: u.hostname,
      port: Number(u.port) || 80,
      method: 'CONNECT',
      path: host + ':' + port,
      headers,
      timeout: 15000,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error('proxy CONNECT ' + res.statusCode));
      }
      resolve(socket);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('proxy timeout')); });
    req.end();
  });
}

// https.request-compatible createConnection that goes through the tunnel.
function tunnelCreateConnection(proxy) {
  let pending = 0;
  return function (options, callback) {
    const host = options.servername || options.host;
    const port = Number(options.port) || 443;
    let called = false;
    const once = (err, sock) => {
      if (called) return;
      called = true;
      callback(err, sock);
    };
    pending++;
    tunnel(proxy, host, port).then((socket) => {
      const s = tls.connect({ socket, servername: host, rejectUnauthorized: true });
      s.once('error', (e) => once(e));
      s.once('secureConnect', () => { s.removeAllListeners('error'); once(null, s); });
    }, (e) => once(e));
  };
}

// One HTTP round trip. Resolves with the incoming message (stream).
function requestOnce(urlStr, opts) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const secure = u.protocol === 'https:';
    const mod = secure ? https : http;
    const headers = Object.assign({ Connection: 'close' }, opts.headers || {});
    headers.Host = u.host;
    const body = opts.body;
    if (body != null && headers['Content-Length'] == null) {
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const ropts = {
      method: opts.method || 'GET',
      host: u.hostname,
      port: Number(u.port) || (secure ? 443 : 80),
      path: u.pathname + u.search,
      headers,
      timeout: opts.timeout == null ? 30000 : opts.timeout,
      rejectUnauthorized: true,
    };
    const proxy = opts.proxy === undefined ? proxyUrl() : opts.proxy;
    if (proxy && secure) ropts.createConnection = tunnelCreateConnection(proxy);
    let req;
    try { req = mod.request(ropts, (res) => resolve(res)); }
    catch (e) { return reject(e); }
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body != null) req.write(body);
    req.end();
  });
}

const REDIRECTS = [301, 302, 303, 307, 308];

// Follow redirects manually so each hop can be validated (host allowlist).
// opts: { method, headers, body, timeout, maxRedirects, validate(url), proxy }
async function follow(urlStr, opts) {
  const max = opts.maxRedirects || 0;
  let current = urlStr;
  for (let hop = 0; hop <= max; hop++) {
    const res = await requestOnce(current, opts);
    const status = res.statusCode;
    const loc = res.headers.location;
    if (REDIRECTS.indexOf(status) !== -1 && loc && hop < max) {
      res.resume(); // drain
      let next;
      try { next = new URL(loc, current).toString(); }
      catch (e) { throw new Error('bad redirect'); }
      if (opts.validate) opts.validate(next); // may throw
      current = next;
      continue;
    }
    return { status, headers: res.headers, stream: res, url: current };
  }
  throw new Error('too many redirects');
}

// Buffer the whole response body (JSON, images, subtitles).
async function requestBuffer(urlStr, opts) {
  const r = await follow(urlStr, opts);
  const chunks = [];
  for await (const c of r.stream) chunks.push(c);
  return { status: r.status, headers: r.headers, body: Buffer.concat(chunks), url: r.url };
}

module.exports = { proxyUrl, requestOnce, follow, requestBuffer };
