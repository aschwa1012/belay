'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// A stopping owner: a write that meets it waits for it to finish and goes to the next owner, its ping is not liveness, and a run
// control that arrives after stop() began is refused and never runs. Deterministic: stop() is held by a promise the test releases.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Owner } = require('../../src/core/owner.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { ping } = require('../../src/core/ping.cjs');
const { sandbox, cleanup, callerFor } = require('./helpers.cjs');

async function started(t, opts = {}) {
  const dir = sandbox();
  const owner = new Owner(dir, { embed: false, ...opts });
  const info = await owner.start();
  t.after(async () => { try { await owner.stop(); } catch { /* stopped */ } cleanup(dir); });
  return { dir, owner, info };
}

async function dial(info) {
  const sock = net.connect(info.pipe);
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  sock.setEncoding('utf8');
  return sock;
}

function oneLine(sock, request) {
  return new Promise((res) => {
    let got = '';
    sock.on('data', (d) => { got += d; const i = got.indexOf('\n'); if (i >= 0) res(got.slice(0, i)); });
    sock.write(JSON.stringify(request) + '\n');
  });
}

test('a write refused twice by a stopping owner waits for it to finish and is committed once by the next owner', async (t) => {
  const { dir, owner } = await started(t);
  const c = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: 'r-stopping-wait' }), embed: false });
  t.after(async () => { try { await c.shutdownOwner(); } catch { /* none */ } try { await c.close(); } catch { /* closed */ } });
  await c.task.create({ spec: 'warm-up: connected to the first owner' });
  let release;
  owner.inFlightControls.add(new Promise((res) => { release = res; }));
  const refuse = owner._refuse.bind(owner);
  let refused = 0;
  // The stop is held past the first refusal: a client that re-dials the same stopping owner meets a second refusal at once and fails.
  // The hold ends on that second refusal, which a client that re-dials gets within one round trip. The fixed client never causes
  // one; its wait ends only when the hold does, so a backstop timer (far above a round trip, and never what the verdict turns on
  // in the failing direction) lets the held stop finish.
  let timer = null;
  owner._refuse = (conn, req, why) => {
    refused++; refuse(conn, req, why);
    if (refused >= 2) release(); else timer = setTimeout(release, 2000);
  };
  const stopping = owner.stop();
  const made = await c.task.create({ spec: 'raced a slow stop' });
  clearTimeout(timer);
  await stopping;
  assert.ok(made.id, 'the write was committed by the next owner');
  assert.equal(refused, 1, 'the stopping owner refused the call once; the client did not dial it again');
  const tasks = (await c.task.list({})).tasks || [];
  assert.equal(tasks.filter((x) => x.spec === 'raced a slow stop').length, 1, 'committed exactly once');
});

test('a stopping owner does not answer a ping as a serving one', async (t) => {
  const { dir, owner } = await started(t);
  let release;
  owner.inFlightControls.add(new Promise((res) => { release = res; }));
  const stopping = owner.stop();
  const p = await ping(dir, 1000);
  release();
  await stopping;
  assert.equal(p.ok, false);
  assert.equal(p.code, 'E_OWNER_STOPPING');
});

test('a call refused by a stopping owner names that owner by pid and lock token, for the engine and bind paths', async (t) => {
  const { owner, info } = await started(t);
  const sock = await dial(info);
  let releaseCalls;
  owner.inFlightCalls.add(new Promise((res) => { releaseCalls = res; }));
  const stopping = owner.stop();
  const caller = { role: 'operator', pid: process.pid };
  const engine = JSON.parse(await oneLine(sock, { id: 1, method: 'task.list', params: { caller } }));
  const bind = JSON.parse(await oneLine(sock, { id: 2, method: 'bind.status', params: { bind_id: 'x', caller } }));
  sock.destroy();
  releaseCalls();
  await stopping;
  for (const reply of [engine, bind]) {
    assert.equal(reply.error.code, 'E_OWNER_LOST');
    assert.equal(reply.error.detail.owner_stopping, true);
    assert.equal(reply.error.detail.owner_pid, process.pid);
    assert.equal(reply.error.detail.owner_token, owner.lockToken);
  }
  assert.ok(owner.lockToken, 'the owner had a lock token to name');
});

test('a run control that arrives after stop() began is refused E_OWNER_STOPPING and has no effect', async (t) => {
  let effect = 0;
  const { owner, info } = await started(t, { controls: { 'run.pause': async () => { effect++; return { ok: true }; } } });
  const sock = await dial(info);
  let releaseCalls;
  owner.inFlightCalls.add(new Promise((res) => { releaseCalls = res; })); // holds stop() in its in-flight-calls wait
  const stopping = owner.stop();
  const line = await oneLine(sock, { id: 1, method: 'run.pause', params: { caller: { role: 'operator', pid: process.pid } } });
  sock.destroy();
  releaseCalls();
  await stopping;
  const reply = JSON.parse(line);
  assert.equal(reply.error.code, 'E_OWNER_STOPPING');
  assert.equal(reply.error.detail.sent, false);
  assert.equal(effect, 0, 'the refused control did not run');
});

test('E_OWNER_STOPPING is a listed code, so a CoreError built from the refusal keeps it', () => {
  const { CODES, err } = require('../../src/core/errors.cjs');
  assert.ok(CODES.has('E_OWNER_STOPPING'), 'the code list names E_OWNER_STOPPING');
  const e = err('E_OWNER_STOPPING', 'the store owner is stopping, so run.stop was not run', { method: 'run.stop', sent: false, owner_stopping: true });
  assert.equal(e.code, 'E_OWNER_STOPPING');
  assert.equal(e.message, 'the store owner is stopping, so run.stop was not run');
});

test('a run control sent through the client to a stopping owner fails E_OWNER_STOPPING and has no effect', async (t) => {
  let effect = 0;
  const { dir, owner } = await started(t, { controls: { 'run.pause': async () => { effect++; return { ok: true }; } } });
  const c = await openCore({ dataDir: dir, caller: callerFor('operator'), embed: false });
  t.after(async () => { try { await c.close(); } catch { /* closed */ } });
  let release;
  owner.inFlightCalls.add(new Promise((res) => { release = res; })); // holds stop() open
  const stopping = owner.stop();
  let failure = null;
  try { await c.control('run.pause', {}); } catch (e) { failure = e; }
  release();
  await stopping;
  assert.ok(failure, 'the control was refused');
  assert.equal(failure.code, 'E_OWNER_STOPPING', failure.message);
  assert.equal(failure.detail.sent, false);
  assert.equal(effect, 0, 'the refused control did not run');
});
