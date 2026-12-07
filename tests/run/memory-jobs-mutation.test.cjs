'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// memory-jobs-mutation.test.cjs — claims of memory-jobs.cjs that a mutation run showed no other test pins down:
// the run-end bound split (total minus a quarter, capped at 500 ms) and what the give-up names, an uncoded
// failure becoming E_INTERNAL, a levers read that fails being named on the worker, and a failed task read.

const test = require('node:test');
const assert = require('node:assert');

const MJ = require('../../src/run/memory-jobs.cjs');
const { DEFAULTS } = require('../../src/run/memory-levers.cjs');

const tick = () => new Promise((r) => setImmediate(r));
const lv = (over) => ({ ...DEFAULTS, ...over });
const failing = (code, message) => Object.assign(new Error(message || code), { code });

// A spy core, as tests/run/memory-jobs.test.cjs builds one: a method named in `fail` throws, one in `hang` never answers.
function spyCore({ tasks = {}, workers = [], fail = {}, hang = {} } = {}) {
  const calls = [];
  const events = [];
  const usage = [];
  let n = 0;
  const rec = (method, args) => { calls.push({ method, args }); };
  const gate = async (method) => {
    if (hang[method]) await new Promise(() => {});
    const f = fail[method];
    const err = typeof f === 'function' ? f() : (f ? failing(f) : null);
    if (err) throw err;
  };
  return {
    calls, events, usageRows: usage,
    run: { get: async () => { rec('run.get', {}); await gate('run.get'); return { run: { memory_levers: null } }; } },
    task: {
      get: async (a) => { rec('task.get', a); await gate('task.get'); const t = tasks[a.task_id]; if (!t) throw failing('E_NOT_FOUND'); return t; },
      list: async (a) => { rec('task.list', a); await gate('task.list'); return { tasks: Object.values(tasks) }; },
    },
    worker: { list: async (a) => { rec('worker.list', a); await gate('worker.list'); return { workers }; } },
    memory: {
      recordEvent: async (a) => {
        rec('memory.recordEvent', a); await gate('memory.recordEvent');
        const e = { id: `me${++n}`, ...a, ok: a.ok === false ? 0 : 1 };
        events.push(e);
        return e;
      },
    },
    usage: {
      record: async (a) => { rec('usage.record', a); await gate('usage.record'); usage.push(a); return { id: `us${usage.length}`, ...a }; },
    },
  };
}
const methodsOf = (core, m) => core.calls.filter((c) => c.method === m);
const worker = (over = {}) => ({ id: 'w1', taskId: 't1', substrate: 'claude-code', turns: 1, costUsd: 0.01, pid: 100, initModel: 'm-x', lastTurnUsage: { input_tokens: 5, output_tokens: 7 }, ...over });
const mkCtx = (core, levers, extra = {}) => ({ core, runId: 'r1', memoryLevers: levers, shutdownFlags: { closed: false }, ...extra });
const flush = async (w) => { await tick(); await w.memoryQueue; };
const releasedTask = (over = {}) => ({ id: 't1', spec: 'build the thing', state: 'released', handoff: { result: { summary: 'built it', verdict: 'holds' } }, ...over });
const RUN_END = lv({ notes: true, project: 'demo' });
const settle = async (n = 5) => { for (let i = 0; i < n; i += 1) await tick(); };

async function hungRunEnd(t, boundMs) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const core = spyCore({ tasks: { t1: releasedTask() }, workers: [{ id: 'w1', task_id: 't1', state: 'dead' }], hang: { 'task.list': true } });
  const ctx = mkCtx(core, RUN_END, { runEndBoundMs: boundMs });
  let done = false;
  const p = MJ.atRunEnd(ctx).then((r) => { done = true; return r; });
  await settle();
  return { core, ctx, p, isDone: () => done };
}

test('legacy: run end: the work is bounded at the total minus 500 ms, the give-up record gets the 500 ms, and the give-up names what did not run', async (t) => {
  const h = await hungRunEnd(t, 6000);
  t.mock.timers.tick(5499);
  await settle();
  assert.strictEqual(h.isDone(), false, 'still working 1 ms before the bound');
  t.mock.timers.tick(1);
  const out = await h.p;
  assert.strictEqual(out.outcome, 'timeout');
  assert.deepStrictEqual(out.unfinished, ['plan']);
  const gave = h.core.events.find((e) => e.key === 'run:gave-up');
  assert.strictEqual(gave.message, 'run-end note jobs stopped after 5500 ms; not done: plan');
  assert.deepStrictEqual(h.ctx.runEndError, { where: 'memory-jobs.atRunEnd', code: 'E_TIMEOUT', message: 'gave up', unfinished: ['plan'] });
});

test('legacy: run end: a small total gives the give-up record a quarter of it', async (t) => {
  const h = await hungRunEnd(t, 1000);
  t.mock.timers.tick(749);
  await settle();
  assert.strictEqual(h.isDone(), false);
  t.mock.timers.tick(1);
  await h.p;
  assert.match(h.core.events.find((e) => e.key === 'run:gave-up').message, /stopped after 750 ms/);
});

test('legacy: run end: a read that fails names the stage, the plain message and E_INTERNAL for an uncoded error', async () => {
  const core = spyCore({ tasks: { t1: releasedTask() }, fail: { 'task.list': () => new Error('store gone') } });
  const ctx = mkCtx(core, RUN_END);
  const out = await MJ.atRunEnd(ctx);
  assert.deepStrictEqual(out, { outcome: 'error', unfinished: ['plan'] });
  assert.deepStrictEqual(ctx.runEndError, { where: 'memory-jobs.atRunEnd', code: 'E_INTERNAL', message: 'failed at plan: store gone', unfinished: ['plan'] });
  const gave = core.events.find((e) => e.key === 'run:gave-up');
  assert.strictEqual(gave.code, 'E_INTERNAL');
  assert.strictEqual(gave.message, 'run-end note jobs failed at plan: store gone; not done: plan');
  const viaJobs = await MJ.runEndJobs({ core: spyCore({ fail: { 'task.list': 'E_OWNER_LOST' } }), runId: 'r1', levers: RUN_END });
  assert.strictEqual(viaJobs.outcome, 'error');
  assert.strictEqual(viaJobs.error.message, 'failed at plan: E_OWNER_LOST');
  const ranOff = await MJ.runEndJobs({ core: spyCore(), runId: 'r1', levers: lv({}) });
  assert.deepStrictEqual(ranOff, { outcome: 'off' });
});

test('legacy: a failing usage write is an ok 0 usage event with E_INTERNAL for an uncoded error and the turn in its message', async () => {
  const core = spyCore({ fail: { 'usage.record': () => new Error('disk full') } });
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker({ taskId: null });
  MJ.afterTurn(w, ctx, {}); await flush(w);
  const ev = core.events.find((e) => e.kind === 'usage');
  assert.strictEqual(ev.ok, 0);
  assert.strictEqual(ev.code, 'E_INTERNAL');
  assert.strictEqual(ev.message, 'usage row for turn 1 not written: disk full');
  assert.strictEqual(ev.worker_id, 'w1');
});

test('legacy: a levers read that fails is named on the worker and the turn does nothing', async () => {
  const core = spyCore({ fail: { 'run.get': () => failing('E_OWNER_LOST', 'no owner') } });
  const ctx = { core, runId: 'r1', shutdownFlags: { closed: false } };
  const w = worker();
  MJ.afterTurn(w, ctx, {}); await flush(w);
  assert.deepStrictEqual(w.lastError, { where: 'memory.levers', code: 'E_OWNER_LOST', message: 'no owner' });
  assert.deepStrictEqual(core.events, []);
  assert.strictEqual(methodsOf(core, 'usage.record').length, 0);
  // and with no worker (the run's end) the same failure is not an error of its own
  const out = await MJ.atRunEnd({ core, runId: 'r1' });
  assert.deepStrictEqual(out, { outcome: 'off' });
});

test('legacy: a receipt that cannot be written is named on the worker with the plain message', async () => {
  const core = spyCore({ fail: { 'usage.record': () => failing('E_ARGS', 'refused'), 'memory.recordEvent': () => failing('E_TIMEOUT', 'ledger down') } });
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker();
  MJ.afterTurn(w, ctx, {}); await flush(w);
  assert.deepStrictEqual(w.lastError, { where: 'memory.recordEvent', code: 'E_TIMEOUT', message: 'ledger down' });
});

test('legacy: a task read that fails on the turn path is named on the worker as memory-jobs.afterTurn', async () => {
  const core = spyCore({ tasks: { t1: releasedTask() }, fail: { 'task.get': () => failing('E_OWNER_LOST', 'no owner') } });
  const w = worker();
  MJ.afterTurn(w, mkCtx(core, lv({ notes: true, project: 'demo' })), {}); await flush(w);
  assert.deepStrictEqual(w.lastError, { where: 'memory-jobs.afterTurn', code: 'E_OWNER_LOST', message: 'no owner' });
});
