'use strict';
require('../helpers/tmp.cjs');
// policy-revive-named-real.test.cjs — a build step naming a worker belay retired, with the REAL run manager over the fake claude executable: the worker is brought
// back by the manager's own restart and holds the task; a relaunch still coming up when the restart's budget ends is waited for, never assigned to; a restart the
// manager refuses (the old process may still be running) ends the step in an exception that carries the manager's remedy.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

// The budget seam of restart-early-return.test.cjs: a test sets `seam.ends` (a promise: the budget ends when it resolves).
const RB = require('../../src/run/restart-budget.cjs');
const seam = { ends: null };
const realCreateBudget = RB.createBudget;
RB.createBudget = (ms, now) => {
  const real = realCreateBudget(ms, now);
  if (!seam.ends) return real;
  const ends = seam.ends;
  return { ...real, within: (p) => Promise.race([p, ends.then(() => RB.EARLY)]) };
};
nodeTest.after(() => { RB.createBudget = realCreateBudget; });
const { guarded } = require('../core/worktree-helpers.cjs');
const { env, stepRows, REST, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const holder = (e, taskId) => e.raw('SELECT holder FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', taskId)[0].holder;
const steps = (out) => out.steps.map((s) => [s.step, s.outcome]);
const restartVia = (m) => (id) => m.restart({ worker_id: id, first_turn_timeout_ms: 60000, mcp_budget_ms: 30000 });

// b1 is spawned by the manager, runs a turn, and is stopped the way the plan's retire stops it; a build step names it for a task.
async function retiredBuilder(e, m) {
  const wt = `${e.dir}/wt-b1`;
  fs.mkdirSync(wt, { recursive: true });
  const first = await m.spawn({ substrate: 'claude-code', worktree: wt, prompt: 'hello', worker_id: 'b1' });
  await m._waitTurn('b1', 8000);
  await m.stop({ worker_id: 'b1', mode: 'graceful', by: 'retire' });
  const t = await e.orch.task.create({ spec: 'write b.txt', acceptance: PASS, policy: { build: { worker: 'b1' }, ...REST } });
  return { t, first };
}

test('a build step naming a worker retired through the real manager: the manager restarts it, it is up on a new process and holds the task', async () => {
  const e = await env('revive-real-ok');
  try {
    const m = e.manager();
    const { t, first } = await retiredBuilder(e, m);
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: restartVia(m), assignFor: (stepCore) => async (a) => stepCore.task.assign(a) }).tick();
    assert.deepStrictEqual(steps(out), [['build', 'done']]);
    assert.strictEqual(holder(e, t.id), 'b1');
    assert.notStrictEqual(m._worker('b1').pid, first.pid, 'a new process of the same worker');
  } finally { await e.close(); }
});

test('a relaunch still coming up when the restart budget ends: the step waits, assigns nothing to a starting worker, and is taken once it is up', async () => {
  const e = await env('revive-real-starting');
  let release = null;
  try {
    const m = e.manager();
    const { t, first } = await retiredBuilder(e, m);
    const held = new Promise((res) => { release = res; });
    let budgetEnds = null;
    seam.ends = new Promise((res) => { budgetEnds = res; });
    const write = e.orch.worker.write.bind(e.orch.worker);
    let seen = false; let armed = false;
    e.orch.worker.write = async (row) => { // the relaunch's `starting` row is written, then every later write of b1 is held (not only the first: the fake's turn-end `running` row lands within a millisecond or two and would end the `starting` state the retake asserts on); release() lets them land in order
      if (row.id === 'b1' && seen) { if (!armed) { armed = true; budgetEnds(); } await held; }
      if (row.id === 'b1' && row.state === 'starting' && row.pid && row.pid !== first.pid) seen = true;
      return write(row);
    };
    const x = e.exec({ dataDir: `${e.dir}/data`, restartWorker: restartVia(m), assignFor: (stepCore) => async (a) => stepCore.task.assign(a) });
    assert.deepStrictEqual(steps(await x.tick()), [['build', 'skipped']]);
    assert.strictEqual(armed, true);
    assert.match(stepRows(e).find((s) => s.step === 'build').error, /^E_NOT_NOW: b1 is being restarted/);
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', t.id)[0].n, 0, 'nothing assigned while the relaunch is coming up');
    assert.deepStrictEqual(steps(await x.tick()), [['build', 'skipped']], 'the retake, with the row still starting');
    assert.match(stepRows(e).filter((s) => s.step === 'build').pop().error, /^E_NOT_NOW: b1 is starting/);
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', t.id)[0].n, 0, 'still nothing assigned to a starting worker');
    release(); release = null;
    const end = Date.now() + 20000;
    while (!(m._worker('b1').state === 'running' || m._worker('b1').state === 'idle') || m._worker('b1').pid === first.pid) { if (Date.now() > end) throw new Error('the relaunch did not come up'); await new Promise((r) => setTimeout(r, 20)); }
    await m._waitTurn('b1', 8000);
    assert.deepStrictEqual(steps(await x.tick()), [['build', 'done']]);
    assert.strictEqual(holder(e, t.id), 'b1');
  } finally { seam.ends = null; if (release) release(); await e.close(); }
});
