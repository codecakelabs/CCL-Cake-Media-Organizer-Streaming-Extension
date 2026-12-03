'use strict';
// Read-only LAN server. Videos are addressed by library id, never by path.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { canSee, publicUser } = require('./users');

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

/** Folder of a video relative to its location, with forward slashes. */
function folderOf(video, root) {
  return path.relative(root || path.dirname(video.path), path.dirname(video.path)).split(path.sep).join('/');
}

/** Library as this user sees it: only their folders, and no disk paths. */
function publicLibrary(state, user) {
  const roots = new Map(state.locations.map((l) => [l.id, l]));
  const admin = user.role === 'admin';
  const videos = state.videos.filter((v) => !v.missing).flatMap((video) => {
    const folder = folderOf(video, roots.get(video.locationId)?.path);
    if (!canSee(user, video.locationId, folder)) return [];
    const { path: file, error, ...v } = video;
    // `path` is what search and path filters match against.
    return [{ ...v, folder, path: [roots.get(v.locationId)?.name, folder, v.name].filter(Boolean).join('/') }];
  });

  // Names of tags, playlists and locations must not reveal hidden folders.
  const ids = new Set(videos.map((v) => v.id));
  const places = new Set(videos.map((v) => v.locationId));
  const tagsById = new Map(state.tags.map((t) => [t.id, t]));
  const used = new Set();
  for (const v of videos) {
    for (const id of v.tags) {
      for (let tag = tagsById.get(id); tag && !used.has(tag.id); tag = tagsById.get(tag.parentId)) used.add(tag.id);
    }
  }
  return {
    user: publicUser(user),
    locations: state.locations.filter((l) => admin || places.has(l.id)).map(({ id, name, status }) => ({ id, name, status })),
    tags: state.tags.filter((t) => admin || used.has(t.id)),
    // Saved searches are free text written by the owner, so only admins get them.
    searches: admin ? state.searches : [],
    // Users get the playlists an admin ticked, limited to videos in their folders.
    playlists: state.playlists.filter((p) => admin || user.playlists?.includes(p.id))
      .map((p) => ({ ...p, items: p.items.filter((i) => ids.has(i.videoId)) }))
      .filter((p) => admin || p.items.length),
    videos,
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

/** Only this computer, reached by a local name (which also defeats DNS rebinding). */
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '');

const failure = (status, message) => Object.assign(new Error(message), { status });

function readJson(req) {
  // JSON only: a cross-site form cannot send this content type without a preflight.
  if (!String(req.headers['content-type']).startsWith('application/json')) return Promise.reject(failure(415, 'JSON only'));
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 100000) req.destroy(); });
    req.on('error', reject);
    req.on('end', () => {
      try { resolve({ ...JSON.parse(body) }); } catch { reject(failure(400, 'Invalid request')); }
    });
  });
}

function createServer(host, users) {
  const sessions = new Map(); // token -> user id
  const failures = new Map(); // ip -> { count, until }
  const transcodes = new Set();

  // Everything under /app is the web client; shared UI files come from the host.
  const staticFiles = new Map([
    ['/', path.join(__dirname, 'web', 'index.html')],
    ['/app.js', path.join(__dirname, 'web', 'app.js')],
    ['/admin.js', path.join(__dirname, 'web', 'admin.js')],
    ['/style.css', path.join(__dirname, 'web', 'style.css')],
    ['/query.js', path.join(host.coreDir, 'query.js')],
    ['/icons.js', path.join(host.rendererDir, 'icons.js')],
    ...['lottie_light.min.js', 'icon-data.js', 'jakarta-400.woff2', 'jakarta-600.woff2', 'jakarta-700.woff2']
      .map((f) => [`/vendor/${f}`, path.join(host.rendererDir, 'vendor', f)]),
  ]);

  const tokenOf = (req) => /(?:^|;\s*)cmo=([a-f0-9]{48})/.exec(req.headers.cookie || '')?.[1];
  // Looked up on every request, so deleting or editing a user applies at once.
  const currentUser = (req) => users.byId(sessions.get(tokenOf(req)));
  const signOut = (userId, keep) => sessions.forEach((id, t) => { if (id === userId && t !== keep) sessions.delete(t); });

  function startSession(res, user) {
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, user.id);
    reply(res, 200, { ok: true }, { 'Set-Cookie': `cmo=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
  }

  async function login(req, res, body) {
    const ip = req.socket.remoteAddress;
    const record = failures.get(ip) || { count: 0, until: 0 };
    if (record.until > Date.now()) return reply(res, 429, { error: 'Too many attempts. Wait 5 minutes.' });
    // Counted before the slow password check, so parallel guesses cannot slip past.
    record.count++;
    if (record.count >= MAX_FAILS) Object.assign(record, { count: 0, until: Date.now() + LOCK_MS });
    failures.set(ip, record);
    const user = await users.verify(body.name, body.password);
    if (!user) return reply(res, 401, { error: 'Wrong name or password' });
    failures.delete(ip);
    startSession(res, user);
  }

  let settingUp = false;
  async function setup(req, res, body) {
    if (users.count() || settingUp) return reply(res, 409, { error: 'An admin already exists.' });
    if (!isLocal(req)) return reply(res, 403, { error: 'Create the first admin on the computer running the app.' });
    settingUp = true;
    try { startSession(res, await users.put({ name: body.name, password: body.password, role: 'admin' })); }
    finally { settingUp = false; }
  }

  async function post(req, res, route) {
    const body = await readJson(req);
    if (route === '/api/setup') return setup(req, res, body);
    if (route === '/api/login') return login(req, res, body);
    if (route === '/api/logout') { sessions.delete(tokenOf(req)); return reply(res, 200, { ok: true }); }
    const user = currentUser(req);
    if (!user) return reply(res, 401, { error: 'Sign in first' });
    if (user.role !== 'admin') return reply(res, 403, { error: 'Admins only' });
    if (route === '/api/users') {
      const saved = await users.put(body);
      // A new password signs that account out everywhere else.
      if (body.password) signOut(saved.id, tokenOf(req));
    } else if (route === '/api/users/delete') {
      users.remove(body.id);
      signOut(body.id);
    } else return reply(res, 404, { error: 'Not found' });
    reply(res, 200, { ok: true });
  }

  // A page asks for many thumbnails at once; do not read the whole library for each.
  let cache = { at: 0, files: new Map() };
  function allowed(user, id) {
    if (user.role === 'admin') return true;
    if (Date.now() - cache.at > 2000) {
      const state = host.getState();
      const roots = new Map(state.locations.map((l) => [l.id, l.path]));
      cache = { at: Date.now(), files: new Map(state.videos.map((v) => [v.id, [v.locationId, folderOf(v, roots.get(v.locationId))]])) };
    }
    const file = cache.files.get(id);
    return Boolean(file) && canSee(user, ...file);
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
    const fail = (e) => {
      if (!e.status) console.error('Streaming:', e.message);
      if (res.headersSent) return res.destroy();
      reply(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    };
    try {
      const url = new URL(req.url, 'http://server');
      if (req.method === 'POST') return void post(req, res, url.pathname).catch(fail);
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405, 'Method not allowed');
      if (staticFiles.has(url.pathname)) return sendFile(req, res, staticFiles.get(url.pathname));
      const user = currentUser(req);
      if (!user) return reply(res, 401, { error: 'Sign in first', setup: !users.count(), local: isLocal(req) });
      if (url.pathname === '/api/library') return reply(res, 200, publicLibrary(host.getState(), user));
      if (url.pathname === '/api/users') {
        return user.role === 'admin' ? reply(res, 200, users.all()) : reply(res, 403, { error: 'Admins only' });
      }

      const match = /^\/(video|transcode|poster|sprite)\/(\d+)$/.exec(url.pathname);
      if (!match) return reply(res, 404, 'Not found');
      const [, kind, id] = match;
      // The same answer as a missing video, so hidden ids cannot be probed.
      if (!allowed(user, Number(id))) return reply(res, 404, 'Not found');
      if (kind === 'poster' || kind === 'sprite') return sendFile(req, res, host.thumbPath(Number(id), kind), 'private, no-cache');
      const file = host.videoPath(Number(id));
      if (!file || !fs.existsSync(file)) return reply(res, 404, 'Not found');
      if (kind === 'video') return sendFile(req, res, file);
      return transcode(req, res, file, Math.max(0, Number(url.searchParams.get('start')) || 0));
    } catch (e) {
      fail(e);
    }
  });

  server.signOut = signOut;
  server.shutdown = () => {
    transcodes.forEach((c) => c.kill('SIGKILL'));
    server.close();
    server.closeAllConnections();
  };
  return server;
}

module.exports = { createServer, publicLibrary, folderOf };
