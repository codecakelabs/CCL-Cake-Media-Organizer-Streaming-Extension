'use strict';
// Extension entry point. The host passes read-only access to the library.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('./server');
const { createUsers } = require('./users');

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
  let error = null;

  const status = () => ({
    running: Boolean(server),
    users: users.count(),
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
      next.listen(config.port, '0.0.0.0', () => { server = next; resolve(status()); });
    });
  }

  function close() {
    server?.shutdown();
    server = null;
  }

  const api = {
    status,
    start() { config.enabled = true; save(); return listen(); },
    stop() { config.enabled = false; save(); close(); return status(); },
    dispose: close,
    ready: Promise.resolve(),
  };
  if (config.enabled) api.ready = listen();
  return api;
};
