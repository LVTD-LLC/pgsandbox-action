'use strict';
// Runs detached for the rest of the job: a loopback port that relays PostgreSQL
// bytes to the database over an authenticated WebSocket. It holds a token for
// this one database, never the account API key.
const net = require('node:net');
const fs = require('node:fs');

const FRAME = 65536; // the service rejects larger frames

function relay(socket, url, token) {
  let ws;
  try {
    ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + token } });
  } catch {
    socket.destroy();
    return;
  }
  ws.binaryType = 'arraybuffer';
  const pending = [];
  let open = false;
  const send = (chunk) => {
    for (let offset = 0; offset < chunk.length; offset += FRAME) ws.send(chunk.subarray(offset, offset + FRAME));
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      socket.pause();
      const timer = setInterval(() => {
        if (ws.bufferedAmount < 1024 * 1024 || ws.readyState !== WebSocket.OPEN) {
          clearInterval(timer);
          socket.resume();
        }
      }, 10);
    }
  };
  socket.on('data', (chunk) => (open ? send(chunk) : pending.push(chunk)));
  ws.addEventListener('open', () => {
    open = true;
    for (const chunk of pending.splice(0)) send(chunk);
  });
  ws.addEventListener('message', (event) => {
    if (typeof event.data === 'string') return ws.close();
    socket.write(Buffer.from(event.data));
  });
  const end = () => {
    socket.destroy();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  };
  ws.addEventListener('close', end);
  ws.addEventListener('error', end);
  socket.on('close', end);
  socket.on('error', end);
}

function start({ url, token, expiresAt }, ready) {
  const server = net.createServer((socket) => relay(socket, url, token));
  server.listen(0, '127.0.0.1', () => ready(server.address().port));
  // The database is gone at expiresAt; so is any reason to keep listening.
  const left = expiresAt * 1000 - Date.now() + 5000;
  setTimeout(() => process.exit(0), Math.max(1000, Math.min(left, 2 ** 31 - 1))).unref();
  return server;
}

module.exports = { start };

if (require.main === module) {
  let input = '';
  process.stdin.on('data', (chunk) => (input += chunk));
  process.stdin.on('end', () => {
    const config = JSON.parse(input);
    start(config, (port) => {
      fs.writeFileSync(config.portFile + '.tmp', String(port));
      fs.renameSync(config.portFile + '.tmp', config.portFile);
    });
  });
  process.on('SIGTERM', () => process.exit(0));
}
