'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// The owner's loopback secret: a bound owner writes it beside its lock, a loopback connection must open with it before any operator
// claim is checked, and it goes with the lock. It stands beside the process check; the check itself is covered in operator-check.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup } = require('./helpers.cjs');
const { Owner } = core('owner.cjs');
const TCP = core('owner-tcp.cjs');

const NL = '\n';
const op = { role: 'operator', run_id: 'run-secret', pid: process.pid };
const write = (id) => JSON.stringify({ id, method: 'memory.store', params: { text: 'claimed as the operator', embed: false, caller: op } }) + NL;
const hello = (secret) => JSON.stringify({ method: 'hello', secret }) + NL;

// Sends the text on one loopback connection; resolves with the answers once `want` arrived or the owner closed.
function converse(port, text, want) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const answers = []; let buf = ''; let closedByServer = false; let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(t); try { s.destroy(); } catch { /* gone */ } resolve({ answers, closedByServer }); };
    const t = setTimeout(finish, 30000);
    s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf(NL)) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) answers.push(JSON.parse(l)); } if (answers.length >= want) finish(); });
    s.on('end', () => { closedByServer = true; finish(); });
    s.on('close', finish); s.on('error', finish);
    s.on('connect', () => s.write(text));
  });
}

async function withOwner(mode, opts, fn) {
  const dir = sandbox();
  const o = new Owner(dir, { embed: false, mode, ...opts });
  await o.start();
  try { return await fn(o, dir); } finally { await o.stop().catch(() => {}); cleanup(dir); }
}
const rows = (o) => o.store.db.prepare("SELECT COUNT(*) AS n FROM memory_entries WHERE text LIKE 'claimed as%'").get().n;

test('a bound owner writes its secret beside the lock and it goes with the lock; a claimed owner writes none', async () => {
  let file;
  await withOwner('bound', {}, async (o, dir) => {
    file = path.join(dir, 'owner.lock', TCP.SECRET_FILE);
    assert.match(fs.readFileSync(file, 'utf8'), /^[0-9a-f]{64}$/);
    assert.strictEqual(TCP.readSecret(dir), o.tcpSecret);
  });
  assert.strictEqual(fs.existsSync(file), false, 'gone after stop');
  await withOwner('claimed', {}, async (o, dir) => {
    assert.strictEqual(fs.existsSync(path.join(dir, 'owner.lock', TCP.SECRET_FILE)), false);
    assert.strictEqual(TCP.readSecret(dir), null);
  });
});

test('an operator claim on a connection that did not open with the secret is refused before the process check is asked', async () => {
  let asked = 0;
  await withOwner('bound', { operatorCheck: async () => { asked++; return { ok: true, via: 'peer', peer: { pid: process.pid } }; } }, async (o) => {
    const r = await converse(o.tcpPort, write(1), 1);
    assert.strictEqual(r.answers[0].error.code, 'E_UNBOUND');
    assert.strictEqual(r.answers[0].error.detail.reason, 'operator_secret');
    // the remedy holds for the CLI too: it names the file the client reads, by its path in this owner's data directory
    assert.ok(r.answers[0].error.message.includes(`${String(o.dataDir).replace(/\\/g, '/')}/owner.lock/tcp.secret`), r.answers[0].error.message);
    assert.match(r.answers[0].error.message, /could not read that file/);
    assert.strictEqual(asked, 0, 'the process check was not asked');
    assert.strictEqual(rows(o), 0);
  });
});

test('a wrong secret, and a hello sent after another line, each get one E_UNBOUND and a closed connection with nothing served', async () => {
  let asked = 0;
  await withOwner('bound', { operatorCheck: async () => { asked++; return { ok: true, via: 'peer', peer: { pid: process.pid } }; } }, async (o) => {
    const wrong = await converse(o.tcpPort, hello('0'.repeat(64)) + write(2), 2);
    assert.strictEqual(wrong.answers.length, 1, JSON.stringify(wrong.answers));
    assert.strictEqual(wrong.answers[0].error.code, 'E_UNBOUND');
    assert.strictEqual(wrong.closedByServer, true);
    const late = await converse(o.tcpPort, JSON.stringify({ id: 3, method: 'ping', params: {} }) + NL + hello(o.tcpSecret) + write(4), 3);
    assert.ok(late.answers.find((a) => a.error && a.error.detail && a.error.detail.reason === 'operator_secret'), JSON.stringify(late.answers));
    assert.strictEqual(late.answers.find((a) => a.id === 4), undefined, 'the write after a late hello was not served');
    assert.strictEqual(late.closedByServer, true);
    assert.strictEqual(asked, 0);
    assert.strictEqual(rows(o), 0);
  });
});

test('the right secret as the first line lets the process check answer, and the claim is served when it vouches', async () => {
  let asked = 0;
  await withOwner('bound', { operatorCheck: async () => { asked++; return { ok: true, via: 'peer', peer: { pid: process.pid } }; } }, async (o) => {
    const r = await converse(o.tcpPort, hello(o.tcpSecret) + write(5), 1);
    assert.ok(r.answers[0].result && r.answers[0].result.id, JSON.stringify(r.answers));
    assert.strictEqual(r.answers[0].result.written_by, 'operator');
    assert.strictEqual(asked, 1, 'the secret does not replace the process check');
  });
  await withOwner('bound', { operatorCheck: async () => ({ ok: false, reason: 'refused by the process check' }) }, async (o) => {
    const r = await converse(o.tcpPort, hello(o.tcpSecret) + write(6), 1);
    assert.strictEqual(r.answers[0].error.code, 'E_UNBOUND');
    assert.strictEqual(r.answers[0].error.detail.reason, 'operator_check', 'the secret alone grants nothing');
  });
});
