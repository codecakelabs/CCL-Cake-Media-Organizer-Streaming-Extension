'use strict';
// Extension entry point. The host passes read-only access to the library.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer, folderOf } = require('./server');
const { createUsers } = require('./users');
const { createDiscovery, DISCOVERY_PORT } = require('./discovery');

const DEFAULT_PORT = 8096;

/** IPv4 addresses other devices on the local network can use. */
const addresses = (port) => Object.values(os.networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => `http://${i.address}:${port}`);

exports.activate = (host) => {
  const file = path.join(host.dataDir, 'streaming.json');
  let config = {};
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  config = { enabled: false, port: DEFAULT_PORT, users: [], ...config };
  delete config.code; // the shared access code of 1.0
  const save = () => fs.writeFileSync(file, JSON.stringify(config, null, 2));
  save();
  const users = createUsers(config.users, save);

  let server = null;
  let discovery = null;
  let error = null;

  const status = () => ({
    running: Boolean(server),
    discoveryPort: discovery?.port() ?? null,
    users: users.count(),
    manage: true, // accounts can be edited from the desktop app
    urls: server ? addresses(server.address().port) : [],
    localUrl: server ? `http://localhost:${server.address().port}` : null,
    error,
  });

  function listen() {
    if (server) return Promise.resolve(status());
    error = null;
    const next = createServer(host, users);
    return new Promise((resolve) => {
      next.once('error', (e) => {
        error = e.code === 'EADDRINUSE' ? `Port ${config.port} is already in use.` : e.message;
        resolve(status());
      });
      next.listen(config.port, '0.0.0.0', async () => {
        server = next;
        discovery = createDiscovery(server.address().port, config.discoveryPort ?? DISCOVERY_PORT);
        await discovery.ready;
        resolve(status());
      });
    });
  }

  function close() {
    discovery?.close();
    discovery = null;
    server?.shutdown();
    server = null;
  }

  const api = {
    status,
    start() { config.enabled = true; save(); return listen(); },
    stop() { config.enabled = false; save(); close(); return status(); },
    /** Accounts, plus every playlist and folder holding videos, for the desktop app. */
    accounts() {
      const { locations, videos, playlists } = host.getState();
      const folders = locations.flatMap((l) => {
        const paths = new Set(['']);
        for (const v of videos.filter((x) => x.locationId === l.id && !x.missing)) {
          const parts = folderOf(v, l.path).split('/').filter(Boolean);
          parts.forEach((_, i) => paths.add(parts.slice(0, i + 1).join('/')));
        }
        return [...paths].sort().map((p) => ({ locationId: l.id, location: l.name, path: p }));
      });
      return { users: users.all(), folders, playlists: playlists.map(({ id, name }) => ({ id, name })) };
    },
    async saveUser(input) {
      const saved = await users.put(input);
      if (input.password) server?.signOut(saved.id);
    },
    removeUser(id) {
      users.remove(id);
      server?.signOut(id);
    },
    dispose: close,
    ready: Promise.resolve(),
  };
  if (config.enabled) api.ready = listen();
  return api;
};
