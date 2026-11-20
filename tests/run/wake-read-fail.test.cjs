'use strict';
require('../helpers/tmp.cjs');
// wake-read-fail.test.cjs -- when belay cannot read its own store, the interactive publisher says so (silent-stall audit C4, B7). Fault injection: a core whose
// calls reject or never answer, an injected clock, no sleeping; the wake is delivered while every call still fails.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { startWakePublisher, wakePipeName } = require('../../src/run/wake-pipe.cjs');
const { cleanup } = require('../core/helpers.cjs');

const RUN = 'r1';
const fwd = (p) => String(p).split(path.sep).join('/');
const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
const BORN = Date.now();
const PLAN = { build: null, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const task = { id: 't1', seq: 1, run_id: RUN, state: 'open', policy: PLAN, depends_on: [], repairs: null, lease: null, review: null, integration: null, handoff: null, results: null, written_at: BORN };
const WEDGED = 'owner pipe wedged at some-location';

// A core whose reads work until `down.all` (every call rejects with E_PIPE), `down.hang` (worker.list never answers) or `down.only` names one failing call.
function harness(label, readBound = null, asClass = false) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `read-fail-${label}-`));
  const dataDir = fwd(path.join(base, 'data')); fs.mkdirSync(dataDir);
  const down = { all: false, hang: false, only: null };
  const guard = (name, v) => async () => {
    if (down.all || down.only === name) throw Object.assign(new Error(WEDGED), { code: 'E_PIPE' });
    if (down.hang && name === 'worker.list') return new Promise(() => {});
    return v;
  };
  const parts = {
    worker: { list: guard('worker.list', { workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: 0, mid_turn: 0, pid: process.pid, pid_alive: true }] }) },
    run: { get: guard('run.get', { run: { id: RUN } }) },
    task: { list: guard('task.list', { tasks: [task] }) },
    policy: { list: guard('policy.list', { rows: [] }) },
  };
  // The real Core is a class instance (src/core/index.cjs) whose namespaces are plain objects set in its constructor.
  class FakeCore { constructor() { Object.assign(this, parts); } harness() { return this; } }
  const core = asClass ? new FakeCore() : parts;
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const pub = startWakePublisher({ core, runId: RUN, dataDir, pipeName: wakePipeName(dataDir, RUN, label), pollMs: 5, now, deliveredFile: `${fwd(base)}/delivered.jsonl`, ...(readBound ? { readBound } : {}) });
  const outages = () => pub.receipt().filter((r) => r.event === 'read_outage');
  const afterPolls = (k) => { const n = pub.stats().polls; return until(() => pub.stats().polls >= n + k); };
  return { pub, down, clock, outages, afterPolls, end: async () => { await pub.stop(); cleanup(base); } };
}

test('reads failing past the threshold give exactly one wake, though every core call still fails', async () => {
  const h = harness('one');
  try {
    await h.pub.listening;
    h.down.all = true;
    assert.ok(await h.afterPolls(3));
    assert.strictEqual(h.outages().length, 0, 'inside the threshold nothing');
    h.clock.skew = 130000;
    assert.ok(await until(() => h.outages().length >= 1), 'the wake');
    assert.ok(await h.afterPolls(8));
    assert.strictEqual(h.outages().length, 1, 'once');
    const rec = h.outages()[0];
    assert.match(rec.worker_id, /^read-outage:r1:\d+$/);
    assert.ok(rec.bytes <= 221, `${rec.bytes} bytes`);
  } finally { await h.end(); }
});

test('the wake text names the failing call and its code and carries no message or path', async () => {
  const h = harness('text');
  const lines = [];
  try {
    await h.pub.listening;
    const sock = net.connect(h.pub.pipeName);
    sock.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
    h.down.all = true;
    assert.ok(await h.afterPolls(2));
    h.clock.skew = 130000;
    assert.ok(await until(() => lines.some((l) => l.includes('cannot read its store'))), lines.join('|'));
    const w = JSON.parse(lines.find((l) => l.includes('cannot read its store')));
    assert.match(w.text, /cannot read its store for 13\ds/);
    assert.ok(w.text.includes('worker.list E_PIPE'), w.text);
    assert.ok(!w.text.includes(WEDGED), 'no message, no path');
    assert.ok(Buffer.byteLength(w.text) <= 221);
    sock.destroy();
  } finally { await h.end(); }
});

test('a short blip is not an outage: reads that recover before the threshold give no wake', async () => {
  const h = harness('blip');
  try {
    await h.pub.listening;
    h.down.all = true;
    assert.ok(await h.afterPolls(4));
    h.down.all = false;
    assert.ok(await h.afterPolls(4));
    h.clock.skew = 130000; // long after the blip: it ended the outage
    assert.ok(await h.afterPolls(8));
    assert.strictEqual(h.outages().length, 0);
  } finally { await h.end(); }
});

test('recovery, then a second outage: a second wake with a new id; nothing says the reads are back', async () => {
  const h = harness('twice');
  try {
    await h.pub.listening;
    h.down.all = true; assert.ok(await h.afterPolls(2));
    h.clock.skew = 130000;
    assert.ok(await until(() => h.outages().length === 1));
    h.down.all = false; assert.ok(await h.afterPolls(4));
    assert.strictEqual(h.outages().length, 1, 'recovery adds no wake');
    h.down.all = true; assert.ok(await h.afterPolls(2));
    h.clock.skew = 300000;
    assert.ok(await until(() => h.outages().length === 2), 'the second outage');
    const [a, b] = h.outages().map((r) => r.worker_id);
    assert.notStrictEqual(a, b);
  } finally { await h.end(); }
});

test('a read that never answers is an outage too, bounded', async () => {
  const h = harness('hang', { ms: 50, after: (ms, fn) => setImmediate(fn), cancel: (t) => clearImmediate(t) });
  try {
    await h.pub.listening;
    h.down.hang = true;
    assert.ok(await h.afterPolls(3), 'the polls go on though a read hangs');
    h.clock.skew = 130000;
    assert.ok(await until(() => h.outages().length >= 1));
  } finally { await h.end(); }
});

test('one failing read among working ones is an outage, and the reminders follow the stall schedule', async () => {
  const h = harness('only');
  try {
    await h.pub.listening;
    assert.ok(await h.afterPolls(3));
    h.down.only = 'run.get';
    assert.ok(await h.afterPolls(3));
    h.clock.skew = 130000;
    assert.ok(await until(() => h.outages().length >= 1), JSON.stringify(h.pub.stats()));
    assert.ok(await h.afterPolls(6));
    assert.strictEqual(h.outages().length, 1, 'not again every poll');
    h.clock.skew = 250000; // 4 minutes into the outage: the next mark
    assert.ok(await until(() => h.outages().length === 2));
    assert.match(h.outages()[1].worker_id, /:r1$/);
  } finally { await h.end(); }
});

test('the real core is a class instance: its failing reads are seen and wake all the same', async () => {
  const h = harness('class', null, true);
  try {
    await h.pub.listening;
    h.down.all = true;
    assert.ok(await h.afterPolls(3));
    h.clock.skew = 130000;
    assert.ok(await until(() => h.outages().length >= 1), 'a class-instance core is observed');
    assert.ok(await h.afterPolls(6));
    assert.strictEqual(h.outages().length, 1);
  } finally { await h.end(); }
});
