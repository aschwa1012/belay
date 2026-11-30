'use strict';
require('../helpers/tmp.cjs');
// A claimed wake (a halting exception or a death under a plan, carrying a `(ref ...)`) whose submit fails for any reason but an unbound
// session is retried by the mod beside the line: 1 s, doubling, capped at 30 s, never given up while the module is loaded. The real
// core.mjs with an injected clock and injected submit and write, no sleeps.

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const MOD = `file://${path.resolve(__dirname, '../../src/mod/hooks/wake/core.mjs').split('\\').join('/')}`;
const UNBOUND = 'belay: $.prompt.submit is not available in this mode: no session is bound in this process (the REPL has not mounted)';
const DEATH = 'belay: worker coder-g3 died (exit 1). (ref 0a1b2c3d)';
const TURN = 'belay: worker coder-g3 finished turn 2.';

function harness(m, { initial = '' } = {}) {
  const s = { file: initial, writes: [], submitted: [], attempts: 0, log: [], clock: 10000, failSubmit: null, failWrite: 0 };
  s.d = m.createDelivery({
    file: 'F', initial, now: () => s.clock,
    io: {
      write: async (f, c) => { if (s.failWrite > 0) { s.failWrite -= 1; throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); } s.writes.push(c); s.file = c; },
      submit: async (t) => { s.attempts += 1; if (s.failSubmit) throw new Error(s.failSubmit); s.submitted.push(t); },
      log: (e) => s.log.push(e),
    },
  });
  return s;
}

test('R1: a claimed wake whose submit fails once is retried when due, then recorded once', async () => {
  const m = await import(MOD);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'retrying');
  assert.deepStrictEqual(s.writes, [], 'a wake that reached no session is not recorded');
  assert.strictEqual(s.attempts, 1);
  s.failSubmit = null;
  s.clock += 999;
  assert.strictEqual(await s.d.retryPending(), 1, 'one millisecond early: not submitted');
  assert.strictEqual(s.attempts, 1);
  s.clock += 1;
  assert.strictEqual(await s.d.retryPending(), 0);
  assert.deepStrictEqual(s.submitted, [DEATH]);
  assert.strictEqual(s.attempts, 2);
  assert.deepStrictEqual([...m.parseDelivered(s.file)], ['d1'], 'the file names the id once');
  assert.strictEqual(s.writes.length, 1);
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'skip');
});

test('R2: a later wake is delivered beside a claimed wake that is being retried, not behind it', async () => {
  const m = await import(MOD);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'retrying');
  s.failSubmit = null;
  assert.strictEqual(await s.d.deliver('w2', TURN), 'submitted');
  assert.deepStrictEqual(s.submitted, [TURN]);
  assert.deepStrictEqual(m.parseDelivered(s.file), new Set(['w2']));
  assert.strictEqual(s.d.retry.size, 1, 'the claimed wake still waits for its own clock');
});

test('R3: the same line delivered again during the retry adds no submit', async () => {
  const m = await import(MOD);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'retrying');
  s.failSubmit = null;
  s.clock += 60000; // overdue, but only retryPending submits it
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'retrying');
  assert.strictEqual(s.attempts, 1, 'a replayed line is not a second submit');
  assert.strictEqual(await s.d.retryPending(), 0);
  assert.strictEqual(s.attempts, 2);
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'skip', 'once it has gone out, a replay is skipped');
  assert.strictEqual(s.attempts, 2);
});

test('R4: a retry that meets "no session is bound" becomes a held wake, first in line, and the notice is the held one', async () => {
  const m = await import(MOD);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'retrying');
  s.failSubmit = UNBOUND;
  s.clock += 1000;
  assert.strictEqual(await s.d.retryPending(), 1);
  assert.strictEqual(s.d.retry.size, 0);
  assert.deepStrictEqual([...s.d.held.keys()], ['d1']);
  assert.strictEqual(await s.d.deliver('w2', TURN), 'held', 'a later wake waits behind it again');
  assert.strictEqual(m.heldNotice(s.d.held.size), 'belay: 2 wakes not delivered: Claude Code says no session is open in this window; they are sent when it is back');
  s.failSubmit = null;
  assert.strictEqual(await s.d.retryPending(), 0);
  assert.deepStrictEqual(s.submitted, [DEATH, TURN], 'in line order once the session is back');
});

test('N2: a retry refused as unbound goes first, ahead of a wake whose record write failed', async () => {
  const m = await import(MOD);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  await s.d.deliver('d1', DEATH);
  s.failSubmit = null;
  s.failWrite = 100;
  assert.strictEqual(await s.d.deliver('w2', TURN), 'write-failed', 'an ordinary wake whose record cannot be written waits first in line');
  s.failSubmit = UNBOUND;
  s.clock += 1000;
  await s.d.retryPending();
  assert.deepStrictEqual([...s.d.pending.keys()], ['d1', 'w2']);
  assert.deepStrictEqual([...s.d.held.keys()], ['d1', 'w2']);
});

test('S2: one slow retry per call: a line that arrived meanwhile is not behind every due retry', async () => {
  const m = await import(MOD);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  await s.d.deliver('d1', DEATH);
  await s.d.deliver('d2', 'belay: worker coder-g4 died (exit 1). (ref 0a1b2c3e)');
  s.clock += 1000;
  const before = s.attempts;
  assert.strictEqual(await s.d.retryPending(), 2);
  assert.strictEqual(s.attempts, before + 1, 'only the oldest due retry was submitted in this call');
  assert.strictEqual(s.d.retryDueIn(), 0, 'the other is still due, so the scheduler asks again at once, behind any line already queued');
});

test('R5: a retry that succeeds and whose record write fails writes again, and never submits again', async () => {
  const m = await import(MOD);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  await s.d.deliver('d1', DEATH);
  s.failSubmit = null;
  s.failWrite = 3;
  s.clock += 1000;
  assert.strictEqual(await s.d.retryPending(), 1, 'submitted; its record is still unwritten');
  assert.strictEqual(s.d.unrecorded.has('d1'), true);
  assert.strictEqual(await s.d.retryPending(), 1);
  assert.strictEqual(await s.d.retryPending(), 1);
  assert.strictEqual(await s.d.retryPending(), 0, 'the fourth write lands');
  assert.deepStrictEqual(s.submitted, [DEATH], 'the submit was never repeated');
  assert.deepStrictEqual(m.parseDelivered(s.file), new Set(['d1']));
});

test('R6: after a reload the replayed line is submitted again with the same ref unless the file names it', async () => {
  const m = await import(MOD);
  const first = harness(m);
  first.failSubmit = 'the turn was aborted';
  assert.strictEqual(await first.d.deliver('d1', DEATH), 'retrying'); // the module is then reloaded: the retry set is gone
  const reloaded = harness(m, { initial: first.file });
  assert.strictEqual(await reloaded.d.deliver('d1', DEATH), 'submitted');
  assert.deepStrictEqual(reloaded.submitted, [DEATH], 'the same text, so the same ref');
  const named = harness(m, { initial: reloaded.file });
  assert.strictEqual(await named.d.deliver('d1', DEATH), 'skip');
  assert.strictEqual(named.attempts, 0);
});

test('R7: the retry clock doubles from 1 s to a 30 s cap, and a held wake keeps the scheduler within 5 s', async () => {
  const m = await import(MOD);
  assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 6, 40].map(m.nextRetryMs), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  const s = harness(m);
  s.failSubmit = 'the turn was aborted';
  await s.d.deliver('d1', DEATH);
  const due = [];
  for (let i = 0; i < 6; i += 1) { due.push(s.d.retryDueIn()); s.clock += s.d.retryDueIn(); await s.d.retryPending(); }
  assert.deepStrictEqual(due, [1000, 2000, 4000, 8000, 16000, 30000], 'each failed retry waits twice as long, to the cap');
  assert.strictEqual(s.d.retry.size, 1, 'never given up');
  assert.strictEqual(m.nextPause({ backoffMs: 30000, held: 1, waiting: true, dueIn: null }), m.HELD_RETRY_MS);
  assert.ok(m.nextPause({ backoffMs: 30000, held: 2, waiting: true, dueIn: 20000 }) <= 5000);
  assert.strictEqual(m.nextPause({ backoffMs: 1000, held: 1, waiting: true, dueIn: 0 }), 1000, 'a due retry does not spin the scheduler while a wake is held');
  assert.strictEqual(m.nextPause({ backoffMs: 1000, waiting: false, dueIn: 700 }), 700, 'only a retry waits: its own due time');
  assert.strictEqual(m.nextPause({ backoffMs: 1000, waiting: false, dueIn: null }), null, 'nothing waits: nothing is scheduled');
});

test('R8: the notice names the count and the error cut to 60 bytes, clears on delivery, and the toast counts the retried wakes', async () => {
  const m = await import(MOD);
  const long = `${'x'.repeat(100)}`;
  const text = m.retryNotice(2, long);
  assert.ok(text.startsWith('belay: 2 wakes not delivered: Claude Code refused the submit ('), text);
  assert.ok(text.includes(`(${'x'.repeat(60)});`) && !text.includes('x'.repeat(61)), 'the error is cut to 60 bytes');
  assert.ok(text.includes('keeps trying, waiting longer each time (up to 30 s)') && text.endsWith('check on the run yourself'));
  assert.ok(m.retryNotice(1, 'e').includes('1 wake not delivered'));
  assert.strictEqual(m.retryNotice(0, 'e'), '');
  const s = harness(m);
  s.failSubmit = long;
  await s.d.deliver('d1', DEATH);
  assert.strictEqual(s.d.retryError(), long);
  s.failSubmit = null;
  s.clock += 5000;
  await s.d.retryPending();
  assert.strictEqual(s.d.retry.size, 0, 'cleared on delivery');
  assert.strictEqual(s.d.retryError(), null);
  assert.deepStrictEqual(s.d.takeReleased(), { n: 0, longestMs: 0 }, 'a retried wake was never held, so it is not counted as held');
  assert.deepStrictEqual(s.d.takeRetried(), { n: 1, longestMs: 5000 }, 'the toast counts the retried wake and how long it waited');
  const toast = m.retriedNotice(1, 5000);
  assert.ok(!/held|no session/.test(toast), toast);
  assert.strictEqual(toast, 'belay: 1 wake could not be submitted at first and went out after retrying for up to 5 s');
  assert.ok(!/every 30 s/.test(text), 'the clock is not 30 s from the first retry');
});
// The scheduler of index.ts, on a fake clock: the same calls (nextPause, createTimerPlan) around the real delivery.
async function world(m, submit) {
  const w = { t: 0, timers: [], got: [], unbound: false, mode: {} };
  const d = m.createDelivery({ file: 'F', now: () => w.t, io: { write: async () => {}, log: () => {}, submit: async (text) => { if (w.unbound) throw new Error(UNBOUND); if (w.slow && w.mode[text]) { await new Promise((r) => w.timers.push({ at: w.t + w.slow, fn: r })); throw new Error('timed out'); } if (w.mode[text]) throw new Error('the turn was aborted'); w.got.push([w.t, text]); } } });
  const timer = m.createTimerPlan();
  let chain = Promise.resolve();
  let retryMs = 1000;
  const waiting = () => d.pending.size > 0 || d.unrecorded.size > 0;
  const schedule = () => {
    const next = timer.plan(w.t, m.nextPause({ backoffMs: retryMs, held: d.held.size, waiting: waiting(), dueIn: d.retryDueIn() }));
    if (!next) return;
    w.timers.push({ at: w.t + next.ms, fn: () => {
      if (!timer.fire(next.gen)) return;
      chain = chain.then(() => d.retryPending()).then(() => undefined, () => undefined).then(() => { timer.done(); retryMs = waiting() ? Math.min(retryMs * 2, d.held.size ? m.HELD_RETRY_MS : 30000) : 1000; schedule(); });
    } });
  };
  w.line = (id, text) => { chain = chain.then(() => d.deliver(id, text)).then(() => undefined, () => undefined).then(schedule); };
  const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise((r) => setImmediate(r)); };
  w.until = async (T) => {
    for (;;) { await settle(); w.timers.sort((a, b) => a.at - b.at); const n = w.timers[0]; if (!n || n.at > T) break; w.timers.shift(); w.t = n.at; n.fn(); }
    w.t = T; await settle();
  };
  return w;
}

test('B1: a wake held after many failed retries goes out as fast as a held wake does without them', async () => {
  const m = await import(MOD);
  for (let k = 0; k < 14; k += 1) { // every phase of the retry clock, since the armed timer's remaining time depends on it
    const w = await world(m);
    const t0 = 100000 + k * 2300;
    w.mode[DEATH] = true;
    w.line('d1', DEATH);
    await w.until(t0); // d1 has failed many times: its next retry may be far off
    w.unbound = true;
    w.line('w2', TURN);
    await w.until(t0 + 500);
    w.unbound = false; // the session is back half a second later
    await w.until(t0 + 200000);
    const got = w.got.find((x) => x[1] === TURN);
    assert.ok(got, 'the held wake was delivered');
    assert.ok(got[0] - (t0 + 500) <= m.HELD_RETRY_MS + 1000, `phase ${k}: delivered ${got[0] - (t0 + 500)} ms after the session came back`);
  }
});

test('B1: a second failed wake keeps its own 1 s clock while an older retry waits long', async () => {
  const m = await import(MOD);
  const DEATH2 = 'belay: worker coder-g4 died (exit 1). (ref 0a1b2c3e)';
  for (let k = 0; k < 14; k += 1) {
    const w = await world(m);
    const t0 = 100000 + k * 2300;
    w.mode[DEATH] = true;
    w.line('d1', DEATH);
    await w.until(t0);
    w.mode[DEATH2] = true;
    w.line('d2', DEATH2);
    await w.until(t0 + 1);
    delete w.mode[DEATH2]; // it would succeed now
    await w.until(t0 + 200000);
    const got = w.got.find((x) => x[1] === DEATH2);
    assert.ok(got, 'the second wake was delivered');
    assert.ok(got[0] - t0 <= 1100, `phase ${k}: delivered ${got[0] - t0} ms after it failed`);
  }
});

test('B1: the timer plan keeps an earlier timer, re-arms for a sooner one, and the replaced timer does nothing', async () => {
  const m = await import(MOD);
  const p = m.createTimerPlan();
  assert.strictEqual(p.plan(0, null), null);
  const a = p.plan(0, 30000);
  assert.deepStrictEqual(a, { gen: 1, ms: 30000 });
  assert.strictEqual(p.plan(10, 30000), null, 'a later timer is not armed');
  const b = p.plan(10, 1000);
  assert.deepStrictEqual(b, { gen: 2, ms: 1000 }, 'a sooner pause re-arms');
  assert.strictEqual(p.fire(a.gen), false, 'the replaced timer does nothing');
  assert.strictEqual(p.fire(b.gen), true);
  assert.strictEqual(p.fire(b.gen), false, 'a timer fires once');
  assert.ok(p.plan(2000, 5000), 'after it fired, a new one can be armed');
});
test('S2: three wakes whose submit rejects slowly never put a later line behind more than one slow submit', async () => {
  const m = await import(MOD);
  const w = await world(m);
  w.slow = 20000;
  const deaths = [1, 2, 3].map((n) => `belay: worker coder-g${n} died (exit 1). (ref 0a1b2c3${n})`);
  deaths.forEach((d, i) => { w.mode[d] = true; w.line(`d${i}`, d); });
  const sent = {};
  for (let i = 1; i <= 40; i += 1) {
    await w.until(i * 10000);
    const t = `belay: worker coder-g9 finished turn ${i}.`;
    sent[t] = w.t;
    w.line(`t${i}`, t);
  }
  await w.until(600000);
  const all = w.got.filter((x) => sent[x[1]] != null);
  assert.strictEqual(all.length, 40, 'every later line was delivered');
  // the three first attempts themselves block the chain for three slow submits, as on the base; after that the lag must stay bounded
  const lags = all.filter((x) => sent[x[1]] >= 3 * w.slow + 10000).map((x) => x[0] - sent[x[1]]);
  assert.ok(lags.length >= 30);
  assert.ok(Math.max(...lags) <= w.slow, `a later line waited ${Math.max(...lags)} ms: more than one slow submit`);
});

test('S2: the timer plan refuses a second queued retry until the first is done, then plans again', async () => {
  const m = await import(MOD);
  const p = m.createTimerPlan();
  const a = p.plan(0, 0);
  assert.strictEqual(p.fire(a.gen), true, 'the first retry is queued');
  const b = p.plan(1, 0);
  assert.ok(b, 'another timer may be armed meanwhile');
  assert.strictEqual(p.fire(b.gen), false, 'but it queues no second retry while the first is on the chain');
  p.done();
  const c = p.plan(2, 0);
  assert.strictEqual(p.fire(c.gen), true, 'once the first is done, the next is queued');
});