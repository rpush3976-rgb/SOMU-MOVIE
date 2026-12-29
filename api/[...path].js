'use strict';
// Vercel serverless entry: /api/* → this catch-all function.
const { handleApi } = require('../lib/api');

module.exports = async (req, res) => {
  let pathname = '/';
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    pathname = u.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
  } catch (_) { /* keep default */ }
  const path = '/' + pathname;
  await handleApi(path === '/' ? '/health' : path, req, res);
};

// Long enough for media proxying / Telegram uploads (Vercel Hobby allows 300s).
module.exports.config = { maxDuration: 300 };
