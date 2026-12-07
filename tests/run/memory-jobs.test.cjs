'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// memory-jobs.test.cjs — ADR 0041 decision 6 and ADR 0043 decision 2: the work after a turn (the usage row) and at a
// run's end (bounded, never throwing). A spy core records every call; no process, store or model is involved.

const test = require('node:test');
const assert = require('node:assert');

const MJ = require('../../src/run/memory-jobs.cjs');
const { DEFAULTS } = require('../../src/run/memory-levers.cjs');

const tick = () => new Promise((r) => setImmediate(r));
const lv = (over) => ({ ...DEFAULTS, ...over });
const failing = (code, message) => Object.assign(new Error(message || code), { code });

// A spy core. `tasks` are the task views; `workers` the worker rows. A hook in `fail` makes a method throw; a
// hook in `hang` never answers.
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
  const core = {
    calls, events, usageRows: usage,
    run: { get: async () => { rec('run.get', {}); return { run: { memory_levers: null } }; } },
    task: {
      get: async (a) => { rec('task.get', a); await gate('task.get'); const t = tasks[a.task_id]; if (!t) throw failing('E_NOT_FOUND'); return t; },
      list: async (a) => { rec('task.list', a); await gate('task.list'); return { tasks: Object.values(tasks) }; },
    },
    worker: { list: async (a) => { rec('worker.list', a); await gate('worker.list'); return { workers }; } },
    memory: {
      recordEvent: async (a) => {
        rec('memory.recordEvent', a); await gate('memory.recordEvent');
        const e = { id: 'me' + (++n), ...a, ok: a.ok === false ? 0 : 1 };
        events.push(e);
        return e;
      },
    },
    usage: {
      record: async (a) => { rec('usage.record', a); await gate('usage.record'); usage.push(a); return { id: 'us' + usage.length, ...a }; },
    },
  };
  return core;
}

function worker(over = {}) {
  return { id: 'w1', taskId: 't1', substrate: 'claude-code', turns: 1, costUsd: 0.01, pid: 100, initModel: 'm-x', lastTurnUsage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 3 }, ...over };
}
const mkCtx = (core, levers, extra = {}) => ({ core, runId: 'r1', memoryLevers: levers, shutdownFlags: { closed: false }, ...extra });
const flush = async (w) => { await tick(); await w.memoryQueue; };
const releasedTask = (over = {}) => ({ id: 't1', spec: 'build the thing', state: 'released', handoff: { result: { summary: 'built it', verdict: 'holds' } }, ...over });

test('legacy: every lever off: a spy core sees zero calls, and no queue is made', async () => {
  const core = spyCore({ tasks: { t1: releasedTask() } });
  const ctx = mkCtx(core, lv({}));
  const w = worker();
  MJ.afterTurn(w, ctx, { checkpointId: 'c1' });
  await tick();
  await MJ.atRunEnd(ctx);
  assert.deepStrictEqual(core.calls, []);
  assert.strictEqual(w.memoryQueue, undefined);
  assert.strictEqual(w.memoryJobs, undefined);
});

test('legacy: levers not yet loaded: one run.get read, then nothing when they are all off', async () => {
  const core = spyCore({ tasks: { t1: releasedTask() } });
  const ctx = { core, runId: 'r1', shutdownFlags: { closed: false } };
  const w = worker();
  MJ.afterTurn(w, ctx, {});
  await flush(w);
  assert.deepStrictEqual(core.calls.map((c) => c.method), ['run.get']);
});

test('legacy: usage: a delta across turns, a new row per turn, and a fresh delta for a new process', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker();
  const turn = async (over) => { Object.assign(w, over); MJ.afterTurn(w, ctx, {}); await flush(w); };
  await turn({ turns: 1, costUsd: 0.010 });
  await turn({ turns: 2, costUsd: 0.025 });
  await turn({ turns: 3, costUsd: 0.026 });
  await turn({ turns: 4, costUsd: 0.004, pid: 200 }); // a relaunched process: its counter restarts
  await turn({ turns: 5, costUsd: 0.010, pid: 200 });
  const rows = core.usageRows;
  assert.strictEqual(rows.length, 5);
  assert.deepStrictEqual(rows.map((r) => r.turn), [1, 2, 3, 4, 5]);
  assert.deepStrictEqual(rows.map((r) => Number(r.cost_usd.toFixed(4))), [0.01, 0.015, 0.001, 0.004, 0.006]);
  assert.deepStrictEqual(rows.map((r) => r.cost_basis), ['delta-of-cumulative', 'delta-of-cumulative', 'delta-of-cumulative', MJ.NEW_PROCESS, 'delta-of-cumulative']);
  assert.strictEqual(rows[0].worker_id, 'w1');
  assert.strictEqual(rows[0].task_id, 't1');
  assert.strictEqual(rows[0].model, 'm-x');
  assert.deepStrictEqual([rows[0].input_tokens, rows[0].output_tokens, rows[0].cache_read_tokens, rows[0].cache_creation_tokens], [5, 7, 11, 3]);
  // the same turn twice is one row
  MJ.afterTurn(w, ctx, {}); await flush(w);
  assert.strictEqual(core.usageRows.length, 5);
});

test('legacy: usage: a fresh session after a restart writes its own cost, not the row total that carries the earlier sessions (cost_base)', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker();
  const turn = async (over) => { Object.assign(w, over); MJ.afterTurn(w, ctx, {}); await flush(w); };
  await turn({ turns: 1, costUsd: 0.50 });
  await turn({ turns: 2, costUsd: 0.75 });
  await turn({ turns: 3, costUsd: 0.75 + 0.10, costBase: 0.75, pid: 200 }); // restart on the replace branch: the session's total restarts at zero, the row adds the base
  await turn({ turns: 4, costUsd: 0.75 + 0.30, costBase: 0.75, pid: 200 });
  assert.deepStrictEqual(core.usageRows.map((r) => Number(r.cost_usd.toFixed(4))), [0.5, 0.25, 0.1, 0.2]);
  assert.strictEqual(Number(core.usageRows.reduce((n, r) => n + r.cost_usd, 0).toFixed(4)), 1.05, 'the ledger sums to the row cost, nothing twice');
});

test('legacy: usage: a resume of the same session carries its total, so the new process writes only the difference', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker();
  const turn = async (over) => { Object.assign(w, over); MJ.afterTurn(w, ctx, {}); await flush(w); };
  await turn({ turns: 1, costUsd: 0.50 });
  await turn({ turns: 2, costUsd: 0.75 });
  await turn({ turns: 3, costUsd: 0.85, pid: 200 }); // a park and resume: new process, same session, the reported total carries
  assert.deepStrictEqual(core.usageRows.map((r) => Number(r.cost_usd.toFixed(4))), [0.5, 0.25, 0.1]);
  assert.deepStrictEqual(core.usageRows.map((r) => r.cost_basis), ['delta-of-cumulative', 'delta-of-cumulative', 'delta-of-cumulative']);
});

test('legacy: usage: a counter that restarts lower after a replace counts its own total, not the carried base again', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker();
  const turn = async (over) => { Object.assign(w, over); MJ.afterTurn(w, ctx, {}); await flush(w); };
  await turn({ turns: 1, costUsd: 0.75 });
  await turn({ turns: 2, costUsd: 0.85, costBase: 0.75, pid: 200 }); // a replace: the session's total 0.10 on top of the base
  await turn({ turns: 3, costUsd: 0.80, costBase: 0.75, pid: 300 }); // a resume whose session did not carry: the counter restarts at 0.05
  assert.deepStrictEqual(core.usageRows.map((r) => Number(r.cost_usd.toFixed(4))), [0.75, 0.1, 0.05]);
  assert.strictEqual(core.usageRows[2].cost_basis, MJ.NEW_PROCESS);
});

test('legacy: usage: an adopted worker starts from the cost its row recorded, so the ledger does not take it again', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker({ turns: 2, costUsd: 0.75, adoptedLedger: { cost: 0.75, turns: 2 }, pid: 300 });
  await (async () => { Object.assign(w, { turns: 3, costUsd: 0.85 }); MJ.afterTurn(w, ctx, {}); await flush(w); })();
  assert.deepStrictEqual(core.usageRows.map((r) => [r.turn, Number(r.cost_usd.toFixed(4)), r.cost_basis]), [[3, 0.1, 'delta-of-cumulative']]);
});

test('legacy: usage: a snapshot is taken when the turn ends, so a later turn_end does not change the row', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker({ turns: 1, costUsd: 0.5 });
  MJ.afterTurn(w, ctx, {});
  Object.assign(w, { turns: 2, costUsd: 9 }); // the next turn ends before the first job runs
  await flush(w);
  assert.strictEqual(core.usageRows[0].turn, 1);
  assert.strictEqual(core.usageRows[0].cost_usd, 0.5);
});

test('legacy: usage: Codex rows carry no dollars and the cached subset moves to cache_read; a first row seen late is a new process', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const cx = worker({ id: 'cx', substrate: 'codex', turns: 1, costUsd: 0, lastTurnUsage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 9 } });
  MJ.afterTurn(cx, ctx, {}); await flush(cx);
  assert.strictEqual(core.usageRows[0].cost_usd, null);
  assert.strictEqual(core.usageRows[0].cost_basis, 'none');
  assert.deepStrictEqual([core.usageRows[0].input_tokens, core.usageRows[0].cache_read_tokens, core.usageRows[0].cache_creation_tokens], [60, 40, 0]);
  const late = worker({ id: 'late', turns: 4, costUsd: 0.2 });
  MJ.afterTurn(late, ctx, {}); await flush(late);
  assert.strictEqual(core.usageRows[1].cost_basis, MJ.NEW_PROCESS);
  assert.strictEqual(core.usageRows[1].cost_usd, 0.2);
});

test('legacy: usage: a refused row (never committed) is an ok:0 event naming the code, and the next row carries the cost the failed one lost', async () => {
  let failNext = true;
  const core = spyCore({ fail: { 'usage.record': () => { if (failNext) { failNext = false; return failing('E_ARGS', 'refused'); } return null; } } });
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker({ turns: 1, costUsd: 0.01 });
  MJ.afterTurn(w, ctx, {}); await flush(w);
  assert.strictEqual(core.usageRows.length, 0);
  const ev = core.events.find((e) => e.kind === 'usage');
  assert.ok(ev && ev.ok === 0 && ev.code === 'E_ARGS');
  Object.assign(w, { turns: 2, costUsd: 0.03 });
  MJ.afterTurn(w, ctx, {}); await flush(w);
  assert.strictEqual(core.usageRows.length, 1);
  assert.strictEqual(core.usageRows[0].cost_usd, 0.03);
});

test('legacy: usage: a timed-out row that may have committed is not re-sent and its cost is not carried into the next row', async () => {
  let failNext = true;
  const lost = () => Object.assign(failing('E_TIMEOUT', 'owner slow'), { detail: { may_have_committed: true } });
  const core = spyCore({ fail: { 'usage.record': () => { if (failNext) { failNext = false; return lost(); } return null; } } });
  const ctx = mkCtx(core, lv({ cost_ledger: true }));
  const w = worker({ turns: 1, costUsd: 0.01 });
  MJ.afterTurn(w, ctx, {}); await flush(w);
  const ev = core.events.find((e) => e.kind === 'usage');
  assert.ok(ev && ev.ok === 0 && ev.code === 'E_TIMEOUT' && /outcome unknown/.test(ev.message));
  Object.assign(w, { turns: 2, costUsd: 0.03 });
  MJ.afterTurn(w, ctx, {}); await flush(w);
  assert.strictEqual(core.usageRows.length, 1);
  assert.ok(Math.abs(core.usageRows[0].cost_usd - 0.02) < 1e-9);
});

test('legacy: run end: bounded; a hung core call is given up on, named, and nothing is thrown or written afterwards', async () => {
  const core = spyCore({ tasks: { t1: releasedTask() }, hang: { 'task.list': true } });
  const ctx = mkCtx(core, lv({ notes: true, project: 'demo' }), { runEndBoundMs: 600 });
  const t0 = Date.now();
  await MJ.atRunEnd(ctx);
  const ms = Date.now() - t0;
  // The whole run-end budget is 600 ms here and the default is 5,000 ms (RUN_END_BOUND_MS): a bound that was ignored or a call
  // left unbounded takes 4,500 ms or more, or never returns. 3500 separates those from a slow runner (the call itself took 485 ms in CI).
  assert.ok(ms < 3500, `returned in ${ms} ms`);
  const gave = core.events.find((e) => e.key === 'run:gave-up');
  assert.ok(gave && gave.ok === 0 && gave.code === 'E_TIMEOUT');
  assert.match(gave.message, /not done: plan/);
  assert.strictEqual(ctx.runEndError.code, 'E_TIMEOUT');
  const settled = core.calls.length;
  await tick();
  assert.strictEqual(core.calls.length, settled);
});

test('legacy: run end: the default bound is 5,000 ms', () => {
  assert.strictEqual(MJ.RUN_END_BOUND_MS, 5000);
});

test('legacy: run end: a core that throws everywhere never makes atRunEnd throw', async () => {
  const core = spyCore({ tasks: { t1: releasedTask() }, fail: { 'task.list': 'E_OWNER_LOST', 'memory.recordEvent': 'E_OWNER_LOST' } });
  const ctx = mkCtx(core, lv({ notes: true, project: 'demo', cost_ledger: true }));
  await MJ.atRunEnd(ctx);
  const ctx2 = { core: { run: { get: async () => { throw failing('E_OWNER_LOST'); } } }, runId: 'r1' };
  await MJ.atRunEnd(ctx2);
});

test('legacy: after shutdown: afterTurn does nothing, even with every job lever on', async () => {
  const core = spyCore({ tasks: { t1: releasedTask() } });
  const ctx = mkCtx(core, lv({ cost_ledger: true, notes: true, project: 'demo' }));
  ctx.shutdownFlags.closed = true;
  const w = worker();
  MJ.afterTurn(w, ctx, {});
  await tick();
  assert.deepStrictEqual(core.calls, []);
  // a job queued before the flag but starting after it drops itself and says so
  ctx.shutdownFlags.closed = false;
  MJ.afterTurn(w, ctx, {});
  ctx.shutdownFlags.closed = true;
  await flush(w);
  assert.deepStrictEqual(core.calls, []);
  assert.strictEqual(w.lastError.state, 'turn-memory-jobs');
});

test('legacy: a worker with no task still gets usage rows and nothing else', async () => {
  const core = spyCore();
  const ctx = mkCtx(core, lv({ notes: true, project: 'demo', cost_ledger: true }));
  const w = worker({ taskId: null });
  MJ.afterTurn(w, ctx, {}); await flush(w);
  assert.strictEqual(core.usageRows.length, 1);
  assert.strictEqual(core.usageRows[0].task_id, undefined);
  assert.deepStrictEqual(core.calls.map((c) => c.method), ['usage.record']);
});

test('legacy: a usage row sent before close keeps its failure event; once the owner is gone the event is not sent', async () => {
  for (const gone of [false, true]) {
    const core = spyCore();
    const ctx = mkCtx(core, lv({ cost_ledger: true }));
    core.usage.record = async () => { ctx.shutdownFlags.closed = true; ctx.shutdownFlags.ownerGone = gone; throw failing('E_TIMEOUT', 'owner slow'); };
    const w = worker();
    MJ.afterTurn(w, ctx, {}); await flush(w);
    const evs = core.events.filter((e) => e.kind === 'usage');
    assert.strictEqual(evs.length, gone ? 0 : 1);
    if (gone) assert.deepStrictEqual(w.lastError, { where: 'after-shutdown', state: 'turn-memory-jobs' });
  }
});
