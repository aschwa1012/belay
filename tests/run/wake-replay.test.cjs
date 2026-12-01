'use strict';
require('../helpers/tmp.cjs');
// A claimed wake (a worker death under a plan) the mod's delivered-wakes file does not name is replayed to every client that connects, even
// after later wakes have pushed its line out of the publisher's retained set. One the file names is not. A replay happens on connect only.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { startWakePublisher, wakePipeName } = require('../../src/run/wake-pipe.cjs');
const D = require('../../src/run/run-digest.cjs');

const runId = 'run-replay';
const WID = 'coder-1';
const NL = String.fromCharCode(10);
const REF = / \(ref ([0-9a-f]{8})\)$/;
const BOUND = 30000; // wake-pipe.cjs DELIVERY_BOUND_MS
const RETAIN = 200; // wake-pipe.cjs RETAIN_MAX
const until = async (f) => { for (let i = 0; i < 400; i += 1) { if (await f()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

async function setup(tag) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `wrep-${tag}-`));
  const dataDir = path.join(base, 'data').replaceAll(path.sep, '/'); fs.mkdirSync(dataDir);
  const deliveredFile = `${base.replaceAll(path.sep, '/')}/wakes-delivered.jsonl`;
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const t0 = now();
  const extra = []; // routine wakes the budget watcher hands the publisher on its next poll
  const core = {
    worker: { list: async () => ({ workers: [{ id: WID, run_id: runId, state: 'dead', turns: 1, pid: 999991, pid_created: '133000000000000002', exited_at: t0 + 60000, exit_code: 1 }] }) },
    run: { get: async () => ({ run: { id: runId, policy_default: { review: true } } }) },
    task: { list: async () => ({ tasks: [] }) },
    policy: { list: async () => ({ rows: [] }) },
  };
  const budgetWake = { takeWakes: () => extra.splice(0) };
  const pipe = wakePipeName(dataDir, runId, `n-${tag}`);
  const pub = startWakePublisher({ core, runId, dataDir, pipeName: pipe, pollMs: 20, now, deliveredFile, budgetWake });
  await pub.listening;
  const push = async (n, tag = 'routine') => {
    const before = pub.stats().published;
    for (let i = 0; i < n; i += 1) extra.push({ id: `${runId}:${tag}:${i}`, text: `${tag} ${i}` });
    assert.ok(await until(() => pub.stats().published >= before + n), 'the routine wakes were published');
  };
  return { base, dataDir, deliveredFile, clock, pub, pipe, push };
}

// Connects and reads the replay up to the heartbeat the publisher sends last on connect. With `until` set the connection stays open and
// `lines` keeps filling; call `close` when done.
function replay(pipe, { until: stop = null } = {}) {
  return new Promise((resolve, reject) => {
    const c = net.connect(pipe); let buf = ''; const lines = [];
    const timer = setTimeout(() => { c.destroy(); reject(new Error('no heartbeat ended the replay within 60 s')); }, 60000);
    c.on('error', (e) => { clearTimeout(timer); reject(e); });
    c.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf(NL)) >= 0) {
        const o = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (o.hb != null) { if (!stop) { clearTimeout(timer); c.destroy(); resolve({ lines }); return; } resolve({ lines, close: () => { clearTimeout(timer); c.destroy(); } }); continue; }
        lines.push(o);
      }
    });
  });
}
const death = (lines) => lines.filter((o) => REF.test(o.text));
const cleanup = async (s) => { await s.pub.stop(); fs.rmSync(s.base, { recursive: true, force: true }); };

async function publishedDeath(s) {
  assert.ok(await until(() => s.pub.stats().published >= 1), 'the death was published');
}

test('a claimed wake pushed out of the retained set is replayed once to a client that connects, first in the replay', async () => {
  const s = await setup('cap');
  try {
    await publishedDeath(s);
    await s.push(RETAIN + 5);
    assert.strictEqual(s.pub.stats().retained, RETAIN, 'the retained set is full: the death line is no longer in it');
    const r = await replay(s.pipe);
    assert.strictEqual(death(r.lines).length, 1, 'the death is replayed exactly once');
    assert.strictEqual(r.lines[0].id, death(r.lines)[0].id, 'it is older than every retained line, so it comes first');
    assert.strictEqual(r.lines.length, RETAIN + 1);
  } finally { await cleanup(s); }
});

test('a claimed wake the delivered file names is not replayed once it has left the retained set', async () => {
  const s = await setup('named');
  try {
    await publishedDeath(s);
    const first = await replay(s.pipe);
    const id = death(first.lines)[0].id;
    assert.strictEqual(first.lines.filter((o) => o.id === id).length, 1, 'a claimed wake still in the retained set is sent once, not again ahead of it');
    assert.strictEqual(first.lines.findIndex((o) => o.id === id), first.lines.length - 1, 'it is sent at its retained position, the newest line retained so far');
    await s.push(RETAIN + 5);
    fs.writeFileSync(s.deliveredFile, `${JSON.stringify({ id, at: 1 })}${NL}`);
    const r = await replay(s.pipe);
    assert.strictEqual(death(r.lines).length, 0, 'a delivered wake is not sent again');
    assert.strictEqual(r.lines.length, RETAIN);
  } finally { await cleanup(s); }
});

test('the replay happens on connect only: polls past the delivery bound do not send it again', async () => {
  const s = await setup('once');
  try {
    await publishedDeath(s);
    await s.push(RETAIN + 5);
    const r = await replay(s.pipe, { until: true });
    assert.strictEqual(death(r.lines).length, 1);
    s.clock.skew = BOUND + 5000; // the claim is released at the bound; the line must still not be sent to a connected client again
    const p0 = s.pub.stats().polls;
    assert.ok(await until(() => s.pub.stats().polls >= p0 + 5), 'five polls ran past the bound');
    await s.push(1, 'late');
    assert.ok(await until(() => r.lines.some((o) => o.text === 'late 0')), 'a later wake reached the connected client, so every poll before it has been sent');
    assert.strictEqual(death(r.lines).length, 1, 'the connected client was sent the death once, not on every poll');
    assert.strictEqual(s.pub.stats().replayed, 1);
    r.close();
    const again = await replay(s.pipe); // a later connection is still owed it: the file never named it
    assert.strictEqual(death(again.lines).length, 1, 'a new client is replayed it again, once');
  } finally { await cleanup(s); }
});

test('an unreadable or half-written delivered file replays the wake once per connection and loses nothing', async () => {
  const s = await setup('torn');
  try {
    await publishedDeath(s);
    await s.push(RETAIN + 5);
    fs.mkdirSync(s.deliveredFile); // unreadable: reading it throws EISDIR
    const a = await replay(s.pipe);
    assert.strictEqual(death(a.lines).length, 1, 'an unreadable file names nothing: the wake is replayed, not lost');
    fs.rmSync(s.deliveredFile, { recursive: true });
    const id = death(a.lines)[0].id;
    fs.writeFileSync(s.deliveredFile, `{"id":"${id.slice(0, 12)}`); // torn mid-line: it names nothing
    const b = await replay(s.pipe);
    assert.strictEqual(death(b.lines).length, 1, 'a torn line names nothing: replayed once, no storm');
    fs.writeFileSync(s.deliveredFile, `{"id":"${id.slice(0, 12)}${NL}${JSON.stringify({ id, at: 1 })}${NL}`); // the whole line lands after the torn one
    const c = await replay(s.pipe);
    assert.strictEqual(death(c.lines).length, 0, 'once the file names it, it is not replayed');
  } finally { await cleanup(s); }
});

// A claim this publisher gave back at the bound and worker_wait took again was returned to the orchestrator: a past-cap line is not replayed
// while that claim stands, and is replayed if it is given back.
async function releasedPastCap(tag) {
  const s = await setup(tag);
  await publishedDeath(s);
  s.clock.skew = BOUND + 5000;
  assert.ok(await until(() => s.pub.stats().released.length >= 1), 'the claim was released at the bound');
  const uid = s.pub.stats().released[0].uid;
  await s.push(RETAIN + 5);
  return { s, uid };
}

test('a released claim that worker_wait took again is not replayed past the cap, and is once that claim is given back', async () => {
  const { s, uid } = await releasedPastCap('waited');
  try {
    assert.strictEqual(D.claimException({ dataDir: s.dataDir, runId, uid, record: { via: 'wait' }, claimant: { pid: 1 } }), true, 'worker_wait takes the released claim');
    const a = await replay(s.pipe);
    assert.strictEqual(death(a.lines).length, 0, 'the orchestrator already has it: no second delivery');
    assert.strictEqual(s.pub.stats().replayed, 0);
    D.release({ dataDir: s.dataDir, runId, uids: [uid] }); // the wait's claim is given back
    const b = await replay(s.pipe);
    assert.strictEqual(death(b.lines).length, 1, 'kept, not dropped: replayed once nobody holds it');
    assert.strictEqual(s.pub.stats().replayed, 1);
  } finally { await cleanup(s); }
});

test('a released claim nobody took again is still replayed past the cap', async () => {
  const { s } = await releasedPastCap('untaken');
  try {
    const a = await replay(s.pipe);
    assert.strictEqual(death(a.lines).length, 1, 'no loss: the mod may still submit it');
    assert.strictEqual(s.pub.stats().replayed, 1);
  } finally { await cleanup(s); }
});
