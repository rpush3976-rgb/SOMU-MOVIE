'use strict';
// Local dev harness that mimics Vercel: static files + /api/* → serverless handler.
const http = require('http');
const fs = require('fs');
const path = require('path');
const handler = require('../api/[...path].js');

const root = path.resolve(__dirname, '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url || '/', 'http://localhost'); }
  catch (_) { res.statusCode = 400; return res.end('bad request'); }

  if (u.pathname === '/api' || u.pathname.startsWith('/api/')) {
    try { await handler(req, res); }
    catch (e) { res.statusCode = 500; res.end(JSON.stringify({ error: String((e && e.message) || e) })); }
    return;
  }

  let rel = u.pathname === '/' ? '/index.html' : u.pathname;
  let file = path.resolve(root, '.' + rel);
  if (!file.startsWith(root + path.sep) && file !== root) { res.statusCode = 403; return res.end('forbidden'); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
  if (!fs.existsSync(file)) { res.statusCode = 404; return res.end('not found'); }
  res.setHeader('Content-Type', TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});

const port = Number(process.env.PORT || 8091);
server.listen(port, '127.0.0.1', () => console.log('SOMU local harness on http://127.0.0.1:' + port));
