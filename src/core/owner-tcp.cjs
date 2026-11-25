'use strict';
// owner-tcp.cjs — ADR 0045 decision 4: the loopback listener a `bound` owner serves its operator on. A named pipe does not tell the
// owner which process dialled it; a loopback TCP connection does (operator-check.cjs reads the connection table). The listener binds
// 127.0.0.1 on an ephemeral port that owner.lock publishes beside the pipe. It speaks the same protocol as the pipe and reaches the
// same dispatcher; the only difference is the transport mark on each connection, which is the one thing the operator check requires.

const net = require('node:net');

// -> Promise<net.Server>, listening. `owner._conn` is the pipe's own connection handler.
function listenTcp(owner) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((c) => { c.belayTransport = 'tcp'; owner._conn(c); });
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => { server.removeListener('error', reject); server.on('error', () => { /* a listener that fails after listening cannot be repaired */ }); resolve(server); });
  });
}

// The per-owner secret: 32 random bytes in `<lock dir>/tcp.secret`, written before the owner is marked listening and removed with the
// lock. A loopback peer shows it can read the data directory by sending it as its first line; without that no operator claim on the
// connection is checked at all. It is beside the process check, never in its place: a worker runs as the same user and can read the file.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const SECRET_FILE = 'tcp.secret';

function writeSecret(lockDir) {
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(lockDir, SECRET_FILE), secret, { mode: 0o600 });
  return secret;
}

// Read-only, for the client: null when there is none to read.
function readSecret(dataDir) {
  try { const s = fs.readFileSync(path.join(dataDir, 'owner.lock', SECRET_FILE), 'utf8').trim(); return /^[0-9a-f]{64}$/.test(s) ? s : null; } catch { return null; }
}

// `{"method":"hello","secret":"<hex>"}` as the first line of a loopback connection. Right: the connection is marked and nothing is
// answered. Wrong, repeated, or sent after another line: one E_UNBOUND line and the connection closes.
function hello(owner, c, req) {
  const want = owner.tcpSecret; const got = req && req.secret;
  const ok = !c.belaySeenRequest && !c.belayAuthed && typeof want === 'string' && typeof got === 'string' && got.length === want.length
    && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (ok) { c.belayAuthed = true; return; }
  c.belayNotJson = true; // the connection handler's closing mark: nothing later on this connection is parsed or run
  const why = { id: req && req.id !== undefined ? req.id : null, error: { code: 'E_UNBOUND', message: 'the hello on the owner\'s loopback port was refused: it must be the first line and carry the secret in owner.lock/tcp.secret of this data directory; the connection is closed', detail: { reason: 'operator_secret' } } };
  if (!c.destroyed) c.end(JSON.stringify(why) + '\n', () => c.destroy());
}

module.exports = { listenTcp, writeSecret, readSecret, hello, SECRET_FILE };
