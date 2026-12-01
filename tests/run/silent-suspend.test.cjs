'use strict';
require('../helpers/tmp.cjs');
// silent-suspend.test.cjs â€” a host that slept is not a model that hung. The run manager's poll feeds an awake clock; the silent check counts awake time
// only. Every clock and every poll tick is injected: nothing here sleeps. Each case is also its opposite: a worker that really is silent is marked at
// exactly the same time as without the clock, a worker that died during a sleep is still the death detector's, and repeated sleeps cannot postpone a
// real silence for ever.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SW = require('../../src/run/silent-worker.cjs');
const PS = require('../../src/run/policy-silent.cjs');
const { createAwakeClock, JUMP_MS, MAX_KEPT } = require('../../src/run/awake-clock.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const MS = SW.DEFAULT_MS;
const T0 = 1_800_000_000_000;
const MIN = 60000;
const alive = () => true;
// A worker as the run manager holds it, waiting on the model after a tool result at T0.
const waiting = () => {
  const w = { id: 'w1', substrate: 'claude-code', child: {}, settled: false, state: 'running', readyAt: T0 - 60000, pid: 4242, queue: Promise.resolve(), lastEventAt: T0 };
  SW.reset(w); SW.begin(w, T0 - 5000); SW.note(w, { kind: 'tool_use', at: T0 - 4000 }); SW.note(w, { kind: 'tool_result', at: T0 });
  return w;
};
const ctxOf = (awake) => { const writes = []; return { writes, silentAfterMs: undefined, awake, core: { run: { get: async () => ({ run: {} }) } }, writeRow: async (w) => { writes.push(w.id); return {}; } }; };
// The poll fires once a second up to `until`, the way the manager's setInterval does.
const pollTo = (awake, from, until) => { for (let t = from; t <= until; t += 1000) awake.tick(t); };

test('a 30-minute sleep: the worker waiting on the model is not marked silent, and the plan has no restart to make', async () => {
  const awake = createAwakeClock();
  const w = waiting(); const ctx = ctxOf(awake);
  pollTo(awake, T0, T0 + 2000);
  const wake = T0 + 30 * MIN;
  assert.strictEqual(awake.tick(wake), 30 * MIN - 2000, 'the gap is reported as a suspend');
  assert.strictEqual(await SW.check(w, ctx, wake + 1000, alive), null, 'first poll after the wake');
  assert.deepStrictEqual(ctx.writes, [], 'no row written');
  assert.strictEqual(SW.rowFields(w, 'running').silent_since, null);
  // the plan reads the row: nothing silent, so no restart_silent step is due
  const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' };
  const x = { id: 'X', run_id: 'r', state: 'assigned', policy: PLAN, policy_rev: 1, lease: { id: 'L1', holder: 'b1', holder_role: 'worker' }, depends_on: [] };
  const steps = [{ seq: 1, run_id: 'r', step: 'build', task_id: 'X', outcome: 'done', worker_id: 'b1', row_ref: 'lease:L1' }];
  const row = { id: 'b1', run_id: 'r', state: 'running', pid: 4242, pid_alive: true, silent_since: null, task_id: 'X', seq: 7 };
  assert.strictEqual(PS.due(x, PLAN, 1, { runId: 'r', steps, workers: [row] }, 'X'), null);
  // control: the same row marked silent is due, so the null above is the fix and not an artefact of the shape
  assert.ok(PS.due(x, PLAN, 1, { runId: 'r', steps, workers: [{ ...row, silent_since: T0 }] }, 'X'));
  // and without the awake clock (what the wall clock alone says) the same worker IS marked: the cause
  const bare = ctxOf(null); const w2 = waiting();
  assert.ok(await SW.check(w2, bare, wake + 1000, alive), 'wall clock alone: marked silent');
});

test('a worker that is really silent is marked at exactly the same moment with or without the clock', async () => {
  const awake = createAwakeClock();
  const a = waiting(); const b = waiting();
  const withClock = ctxOf(awake); const without = ctxOf(null);
  pollTo(awake, T0, T0 + MS - 1000);
  assert.strictEqual(await SW.check(a, withClock, T0 + MS - 1, alive), null);
  assert.strictEqual(await SW.check(b, without, T0 + MS - 1, alive), null);
  const x = await SW.check(a, withClock, T0 + MS, alive);
  const y = await SW.check(b, without, T0 + MS, alive);
  assert.deepStrictEqual([x.since, x.kind, x.at], [y.since, y.kind, y.at]);
  assert.strictEqual(x.at, T0 + MS);
  assert.deepStrictEqual(awake.intervals(), [], 'a steady poll records no suspend');
});

test('the threshold in numbers: 1 s polls, JUMP_MS 60 s', () => {
  assert.strictEqual(JUMP_MS, 60000);
  const awake = createAwakeClock();
  let t = T0; awake.tick(t);
  for (const gap of [1000, 5000, 30000, 59000, 60000]) { t += gap; assert.strictEqual(awake.tick(t), 0, `${gap} ms late is a busy host`); }
  assert.deepStrictEqual(awake.intervals(), []);
  t += 60001; assert.strictEqual(awake.tick(t), 60001, 'over a minute is a suspend');
  assert.strictEqual(awake.intervals().length, 1);
});

test('a worker killed at the jump is recorded dead on that pass and never marked silent (the real manager, the wall clock moved 30 minutes)', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-suspend-dead-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  const gate = path.join(d, 'answer.gate').replace(/\\/g, '/');
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  t.after(() => { delete process.env.FAKE_ANSWER_GATE_FILE; });
  const core = createFakeCore();
  const fake = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
  const m = createRunManager({ core, dataDir: d.replace(/\\/g, '/'), runId: 'run-suspend-dead', silentAfterMs: 20 * MIN, paths: { claudeExe: fake, codexExe: fake, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  t.after(() => { fs.writeFileSync(gate, ''); return m.shutdown(); });
  await m.spawn({ substrate: 'claude-code', worktree: path.join(d, 'wt').replace(/\\/g, '/'), prompt: 'hello', worker_id: 'w1' });
  const w = m._worker('w1');
  const realNow = Date.now; let offset = 0;
  t.mock.method(Date, 'now', () => realNow() + offset); // a sleep: the wall clock jumps, the poll's own timer does not
  let ticks = 0;
  const real = w.ctx.awake.tick.bind(w.ctx.awake);
  w.ctx.awake.tick = (...a) => { ticks += 1; return real(...a); };
  // A stalled host can fire this wait's own timer before the poll's overdue one: after the deadline, let pending timers run and look once more.
  const until = async (cond, ms = 60000) => { const end = realNow() + ms; while (realNow() < end && !cond()) await new Promise((r) => setTimeout(r, 20)); if (!cond()) await new Promise((r) => setTimeout(r, 50)); };
  await until(() => ticks >= 2);
  offset = 30 * MIN; // the host wakes 30 minutes later
  await until(() => w.ctx.awake.intervals().length >= 1); // the first poll after the wake has run: the jump is a suspend, not quiet time
  assert.strictEqual((core.currentWorker('w1') || {}).silent_since ?? null, null, 'not marked on that pass');
  process.kill(w.pid, 'SIGKILL'); // and the worker dies as the host wakes
  await until(() => (core.currentWorker('w1') || {}).state === 'dead');
  assert.strictEqual(core.currentWorker('w1').state, 'dead', 'the death is recorded');
  assert.ok(w.ctx.awake.intervals().length >= 1, 'the poll saw the jump as a suspend');
  assert.strictEqual(core.rowsFor('w1').filter((r) => r.silent_since != null).length, 0, 'no row ever carried a silent mark');
});

test('repeated short sleeps postpone a real silence by the time they lasted, never for ever', async () => {
  const awake = createAwakeClock();
  const w = waiting(); const ctx = ctxOf(awake);
  let t = T0; let marked = null; let slept = 0;
  awake.tick(t);
  for (let cycle = 0; cycle < 100 && !marked; cycle += 1) {
    for (let s = 0; s < 10 && !marked; s += 1) { t += 1000; awake.tick(t); marked = await SW.check(w, ctx, t, alive); } // ten awake seconds
    if (!marked) { t += 90000; slept += 90000; awake.tick(t); } // a 90 s sleep
  }
  assert.ok(marked, 'a hung worker is marked in the end');
  assert.strictEqual(awake.awakeMs(T0, marked.at) >= MS, true);
  assert.ok(awake.awakeMs(T0, marked.at) < MS + 11000, 'marked within one cycle of the awake threshold');
  assert.strictEqual(marked.at - T0, awake.awakeMs(T0, marked.at) + slept, 'the delay is exactly the sleeping done');
});

test('a sleep that ends before the worker\'s last event does not shorten its quiet time', () => {
  const awake = createAwakeClock();
  awake.tick(T0); awake.tick(T0 + 10 * MIN); // slept [T0, T0+10min]
  assert.strictEqual(awake.awakeMs(T0 + 11 * MIN, T0 + 16 * MIN), 5 * MIN, 'an event after the wake counts all its quiet time');
  assert.strictEqual(awake.awakeMs(T0 - MIN, T0 + 10 * MIN), MIN, 'only the time before the sleep was awake');
  assert.strictEqual(awake.awakeMs(T0 + 3 * MIN, T0 + 4 * MIN), 0, 'inside the sleep: nothing awake');
});

test('memory is bounded, and dropping an old interval never makes a quiet span read as more awake time', async () => {
  const awake = createAwakeClock();
  let t = T0; awake.tick(t);
  for (let i = 0; i < MAX_KEPT + 8; i += 1) { t += 5 * MIN; awake.tick(t); t += 1000; awake.tick(t); }
  assert.strictEqual(awake.intervals().length, MAX_KEPT);
  // a span open since before every sleep: all of them are still subtracted
  assert.strictEqual(awake.awakeMs(T0, t), (MAX_KEPT + 8) * 1000);
});

test('a worker owing a reply through 40 five-minute sleeps with 2 s awake between is not marked until it has been awake for the threshold', async () => {
  const awake = createAwakeClock(); const w = waiting(); const ctx = ctxOf(awake);
  let t = T0; awake.tick(t); let marked = null; let sleeps = 0;
  while (!marked && sleeps < 400) {
    t += 5 * MIN; awake.tick(t); sleeps += 1; // the sleep
    t += 2000; awake.tick(t); marked = await SW.check(w, ctx, t, alive); // 2 s awake
  }
  assert.ok(sleeps > MAX_KEPT + 8, `the 33rd sleep is not a false mark (marked after ${sleeps})`);
  assert.ok(awake.awakeMs(T0, marked.at) >= MS, 'marked only once the awake quiet reached the threshold');
  assert.ok(sleeps >= MS / 2000 - 1, 'about 150 two-second awake windows, not 33');
});

test('an 8 h sleep followed by 32 short sleeps does not bring the 8 h back as awake time', async () => {
  const awake = createAwakeClock(); const w = waiting(); const ctx = ctxOf(awake);
  let t = T0; awake.tick(t); t += 8 * 60 * MIN; awake.tick(t);
  let marked = null;
  for (let i = 0; i < MAX_KEPT; i += 1) { t += 61000; awake.tick(t); t += 1000; awake.tick(t); marked = marked || await SW.check(w, ctx, t, alive); }
  assert.strictEqual(marked, null, 'about 32 s of awake quiet is not a hung model');
  assert.strictEqual(awake.awakeMs(T0, t), MAX_KEPT * 1000);
});

test('the run manager\'s poll feeds the awake clock (the real wiring), and its silent check reads it', { timeout: 120000 }, async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-suspend-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  const gate = path.join(d, 'answer.gate').replace(/\\/g, '/');
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  t.after(() => { delete process.env.FAKE_ANSWER_GATE_FILE; });
  const core = createFakeCore();
  const fake = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
  const m = createRunManager({ core, dataDir: d.replace(/\\/g, '/'), runId: 'run-suspend', paths: { claudeExe: fake, codexExe: fake, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  t.after(() => { fs.writeFileSync(gate, ''); return m.shutdown(); });
  await m.spawn({ substrate: 'claude-code', worktree: path.join(d, 'wt').replace(/\\/g, '/'), prompt: 'hello', worker_id: 'w1' });
  const w = m._worker('w1');
  let ticks = 0;
  const real = w.ctx.awake.tick.bind(w.ctx.awake);
  // Wait on the poll's own second firing, not on a wall-clock deadline: a stall of the whole process cannot expire an event that is still coming.
  // The bound is the test's own timeout.
  const twoTicks = new Promise((resolve) => { w.ctx.awake.tick = (...a) => { ticks += 1; if (ticks >= 2) resolve(); return real(...a); }; });
  await twoTicks;
  await new Promise((r) => setImmediate(r)); // let that poll pass finish its own silent check before this test makes its own
  assert.ok(ticks >= 2, 'the manager poll ticks the awake clock');
  // a 30 min sleep seen by that clock: the worker, quiet since its start, is not marked at the wake
  const wake = Date.now() + 30 * MIN;
  w.ctx.awake.tick(Date.now()); w.ctx.awake.tick(wake);
  assert.strictEqual(await SW.check(w, { ...w.ctx, silentAfterMs: 20 * MIN }, wake + 1000, alive), null, 'the sleep is not quiet time');
  assert.ok(await SW.check(w, { ...w.ctx, awake: null, silentAfterMs: 20 * MIN },wake + 1000, alive), 'the same instant on the wall clock alone is marked');
});
