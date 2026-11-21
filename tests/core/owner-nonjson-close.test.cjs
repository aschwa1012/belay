'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// A peer that writes a line that is not JSON is not a belay client (an HTTP request, say). The owner answers once and closes, so a
// JSON line placed after such a preamble is never parsed or run. The adapter's control pipe has the same handler and the same rule.

const { test } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { core, sandbox, cleanup } = require('./helpers.cjs');
const { Owner } = core('owner.cjs');
const { createWorkerControl } = require('../../src/run/control.cjs');

const NL = '\n'; const CR = '\r';
const op = { role: 'operator', run_id: 'run-nonjson', pid: process.pid };
const line = (id, method, params) => JSON.stringify({ id, method, params }) + NL;

// Writes the chunks on one connection, each after the one before it flushed, and resolves when the server closes the connection.
function converse(target, chunks, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const s = net.connect(target);
    const answers = []; let buf = ''; let closedByServer = false; let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(t); try { s.destroy(); } catch { /* gone */ } resolve({ answers, closedByServer }); };
    const t = setTimeout(finish, timeoutMs);
    s.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf(NL)) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) answers.push(JSON.parse(l)); } });
    s.on('end', () => { closedByServer = true; finish(); });
    s.on('close', finish);
    s.on('error', finish);
    s.on('connect', () => { const next = (i) => { if (i < chunks.length && !s.destroyed) s.write(chunks[i], () => next(i + 1)); }; next(0); });
  });
}

function preamble(port, body) {
  return ['POST / HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Content-Type: text/plain', `Content-Length: ${Buffer.byteLength(body)}`, ''].map((h) => h + CR + NL).join('');
}

async function withOwner(mode, fn) {
  const dir = sandbox();
  const o = new Owner(dir, { embed: false, mode });
  await o.start();
  try { return await fn(o); } finally { await o.stop().catch(() => {}); cleanup(dir); }
}

for (const [label, mode, target] of [
  ['a claimed owner on its pipe', 'claimed', (o) => o.pipe],
  ['a bound owner on its loopback port', 'bound', (o) => ({ host: '127.0.0.1', port: o.tcpPort })],
]) {
  for (const split of [false, true]) {
    test(`${label}: an HTTP preamble then a JSON write, ${split ? 'in two chunks' : 'in one chunk'}, gets one E_ARGS and a closed connection`, { timeout: 60000 }, async () => {
      await withOwner(mode, async (o) => {
        const body = line(7, 'memory.store', { text: 'written after a preamble', embed: false, caller: op });
        const http = preamble(o.tcpPort || 0, body);
        const calls = o.counters.calls;
        const r = await converse(target(o), split ? [http, body] : [http + body]);
        assert.strictEqual(r.closedByServer, true, 'the owner closed the connection');
        assert.strictEqual(r.answers.length, 1, JSON.stringify(r.answers));
        assert.strictEqual(r.answers[0].id, null);
        assert.strictEqual(r.answers[0].error.code, 'E_ARGS');
        assert.match(r.answers[0].error.message, /connection is closed/);
        assert.strictEqual(o.counters.calls, calls, 'no request was dispatched, so nothing was written');
      });
    });
  }
}

test('a read placed after the bad line is not served either, and the owner keeps serving other connections', { timeout: 60000 }, async () => {
  await withOwner('claimed', async (o) => {
    const r = await converse(o.pipe, ['not json' + NL + line(2, 'status.get', { caller: { role: 'worker', run_id: 'run-nonjson' } })]);
    assert.ok(r.answers.find((a) => a.id === null && a.error.code === 'E_ARGS'));
    assert.strictEqual(r.answers.find((a) => a.id === 2), undefined, 'the line after the bad one was not served');
    assert.strictEqual(r.closedByServer, true);
    const again = await new Promise((resolve) => {
      const s = net.connect(o.pipe); let buf = '';
      s.on('data', (d) => { buf += d; if (buf.includes(NL)) { s.destroy(); resolve(JSON.parse(buf.slice(0, buf.indexOf(NL)))); } });
      s.on('error', () => resolve(null));
      s.on('connect', () => s.write(line(3, 'status.get', { caller: { role: 'worker', run_id: 'run-nonjson' } })));
    });
    assert.ok(again && again.id === 3, 'a new connection is served');
  });
});

test('the adapter control pipe closes at a line that is not JSON and runs nothing after it', { timeout: 60000 }, async () => {
  const dir = sandbox();
  const called = [];
  const manager = new Proxy({}, { get: (_t, name) => async (p) => { called.push([name, p]); return { ok: true }; } });
  const control = createWorkerControl({ dataDir: dir, manager, redeem: null });
  const { pipe } = await control.listen();
  try {
    const r = await converse(pipe, ['GET / HTTP/1.1' + CR + NL, line(9, 'worker.stop', { worker_id: 'w1', caller: op })]);
    assert.strictEqual(r.closedByServer, true);
    assert.strictEqual(r.answers.length, 1, JSON.stringify(r.answers));
    assert.strictEqual(r.answers[0].error.code, 'E_ARGS');
    assert.deepStrictEqual(called, [], 'no manager method ran');
  } finally { await control.close(); cleanup(dir); }
});
