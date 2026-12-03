'use strict';
// Lets the Android app find this computer: answers a UDP broadcast with the web port.
const dgram = require('node:dgram');
const os = require('node:os');

const DISCOVERY_PORT = 8097;
const REQUEST = 'CMO-DISCOVER-1';
// Loopback, private and link-local ranges: never answer the wider internet.
const LOCAL = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;

function createDiscovery(webPort, port = DISCOVERY_PORT) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const answer = Buffer.from(JSON.stringify({ app: 'cake-media-organizer', name: os.hostname(), port: webPort }));
  let bound = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    bound = null;
    socket.close();
  };
  const ready = new Promise((resolve) => {
    // Discovery is a convenience: streaming still works without it.
    socket.on('error', (e) => { console.error('Streaming discovery:', e.message); close(); resolve(); });
    socket.bind(port, () => { bound = socket.address().port; resolve(); });
  });
  socket.on('message', (message, from) => {
    if (message.toString() === REQUEST && LOCAL.test(from.address)) socket.send(answer, from.port, from.address, () => {});
  });
  return { ready, close, port: () => bound };
}

module.exports = { createDiscovery, DISCOVERY_PORT };
