'use strict';
// Read-only LAN server. Videos are addressed by library id, never by path.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css',
  '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg' };
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const MAX_TRANSCODES = 3;
const MAX_FAILS = 8;
const LOCK_MS = 5 * 60 * 1000;

const newCode = () => String(crypto.randomInt(0, 1e8)).padStart(8, '0');

/** Library as the browser sees it: folders relative to their location, no disk paths. */
function publicLibrary(state) {
  const roots = new Map(state.locations.map((l) => [l.id, l]));
  return {
    locations: state.locations.map(({ id, name, status }) => ({ id, name, status })),
    tags: state.tags,
    searches: state.searches,
    playlists: state.playlists,
    videos: state.videos.filter((v) => !v.missing).map(({ path: file, error, ...v }) => {
      const root = roots.get(v.locationId)?.path || path.dirname(file);
      const folder = path.relative(root, path.dirname(file)).split(path.sep).join('/');
      // `path` is what search and path filters match against.
      return { ...v, folder, path: [roots.get(v.locationId)?.name, folder, v.name].filter(Boolean).join('/') };
    }),
  };
}

function sendFile(req, res, file, cache = 'no-cache') {
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return reply(res, 404, 'Not found');
    const headers = { ...SECURITY, 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes', 'Cache-Control': cache };
    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else start = Math.max(0, stat.size - Number(range[2]));
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = Math.max(0, end - start + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || !stat.size) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
}

function reply(res, status, body, headers = {}) {
  const json = typeof body !== 'string';
  res.writeHead(status, { ...SECURITY, 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}

function createServer(host, getCode) {
  const sessions = new Set();
  const failures = new Map(); // ip -> { count, until }
  const transcodes = new Set();

  // Everything under /app is the web client; shared UI files come from the host.
  const staticFiles = new Map([
    ['/', path.join(__dirname, 'web', 'index.html')],
    ['/app.js', path.join(__dirname, 'web', 'app.js')],
    ['/style.css', path.join(__dirname, 'web', 'style.css')],
    ['/query.js', path.join(host.coreDir, 'query.js')],
    ['/icons.js', path.join(host.rendererDir, 'icons.js')],
    ...['lottie_light.min.js', 'icon-data.js', 'jakarta-400.woff2', 'jakarta-600.woff2', 'jakarta-700.woff2']
      .map((f) => [`/vendor/${f}`, path.join(host.rendererDir, 'vendor', f)]),
  ]);

  const signedIn = (req) => {
    const match = /(?:^|;\s*)cmo=([a-f0-9]{48})/.exec(req.headers.cookie || '');
    return Boolean(match) && sessions.has(match[1]);
  };

  function login(req, res) {
    const ip = req.socket.remoteAddress;
    const record = failures.get(ip) || { count: 0, until: 0 };
    if (record.until > Date.now()) return reply(res, 429, { error: 'Too many attempts. Wait 5 minutes.' });
    // JSON only: a cross-site form cannot send this content type without a preflight.
    if (!String(req.headers['content-type']).startsWith('application/json')) return reply(res, 415, { error: 'JSON only' });
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 1000) req.destroy(); });
    req.on('end', () => {
      let given = '';
      try { given = String(JSON.parse(body).code); } catch { /* wrong code */ }
      const hash = (s) => crypto.createHash('sha256').update(s).digest();
      if (!crypto.timingSafeEqual(hash(given), hash(getCode()))) {
        record.count++;
        if (record.count >= MAX_FAILS) Object.assign(record, { count: 0, until: Date.now() + LOCK_MS });
        failures.set(ip, record);
        return reply(res, 401, { error: 'Wrong access code' });
      }
      failures.delete(ip);
      const token = crypto.randomBytes(24).toString('hex');
      sessions.add(token);
      reply(res, 200, { ok: true }, { 'Set-Cookie': `cmo=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
    });
  }

  /** For formats the browser cannot decode: H.264/AAC fragmented MP4, made on the fly. */
  function transcode(req, res, file, startSeconds) {
    if (transcodes.size >= MAX_TRANSCODES) return reply(res, 503, 'Too many streams are converting');
    res.writeHead(200, { ...SECURITY, 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') return res.end();
    const child = spawn(host.ffmpeg, ['-v', 'error', '-ss', String(startSeconds), '-i', file,
      '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-vf', "scale='min(1920,iw)':-2", '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    transcodes.add(child);
    const done = () => { transcodes.delete(child); child.kill('SIGKILL'); };
    child.on('error', () => { done(); res.destroy(); });
    child.on('exit', () => transcodes.delete(child));
    res.on('close', done);
    child.stdout.pipe(res);
  }

  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://server');
      if (req.method === 'POST' && url.pathname === '/api/login') return login(req, res);
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Method not allowed');
      if (staticFiles.has(url.pathname)) return sendFile(req, res, staticFiles.get(url.pathname));
      if (!signedIn(req)) return reply(res, 401, { error: 'Sign in first' });
      if (url.pathname === '/api/library') return reply(res, 200, publicLibrary(host.getState()));

      const match = /^\/(video|transcode|poster|sprite)\/(\d+)$/.exec(url.pathname);
      if (!match) return reply(res, 404, 'Not found');
      const [, kind, id] = match;
      if (kind === 'poster' || kind === 'sprite') return sendFile(req, res, host.thumbPath(Number(id), kind), 'private, max-age=86400');
      const file = host.videoPath(Number(id));
      if (!file || !fs.existsSync(file)) return reply(res, 404, 'Not found');
      if (kind === 'video') return sendFile(req, res, file);
      return transcode(req, res, file, Math.max(0, Number(url.searchParams.get('start')) || 0));
    } catch (e) {
      console.error('Streaming:', e.message);
      if (!res.headersSent) reply(res, 500, 'Server error');
      else res.destroy();
    }
  });

  server.shutdown = () => {
    transcodes.forEach((c) => c.kill('SIGKILL'));
    server.close();
    server.closeAllConnections();
  };
  return server;
}

module.exports = { createServer, newCode, publicLibrary };
