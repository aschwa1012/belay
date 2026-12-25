'use strict';
require('../helpers/tmp.cjs');
// policy-cut-off-evaluation.test.cjs - a hand-back is evaluated when its worker's turn ends. When the run crashed first, the plan makes the evaluation up, once, and never while the worker may still run. Real core and executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { deadPid } = require('../core/helpers.cjs');
const { makeRepo, write, commit, guarded } = require('../core/worktree-helpers.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const { env, workDone, stepRows, latest, PASS, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, ...REST };
const end = (e, id) => e.orch.worker.write({ id, state: 'dead', pid: deadPid(), exit_code: 1, death_established_by: 'exit-event' });
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);

// A task handed back by b1 and not evaluated.
async function handedBack(e, { policy = PLAN, commits = true, substrate = null } = {}) {
  const repo = makeRepo(e.dir);
  const t = await e.orch.task.create({ spec: 'write r.txt', acceptance: PASS, ...(policy ? { policy } : {}) });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, 'r.txt', 'r\n'); if (commits) commit(wt, 'work');
  const w = await e.worker('b1', wt);
  const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'b1' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  if (substrate) await e.orch.worker.write({ id: 'b1', substrate, state: 'idle', pid: process.pid });
  return t.id;
}

test('a planned hand-back whose worker died before its evaluation is evaluated by the plan, once', async () => {
  const e = await env('cut-work');
  try {
    const id = await handedBack(e);
    await end(e, 'b1');
    const x = e.exec();
    await x.tick(); await x.settle();
    assert.strictEqual(latest(e, 'task', id).state, 'done', JSON.stringify(stepRows(e)));
    await x.tick(); await x.settle();
    assert.strictEqual(stepRows(e).filter((s) => s.step === 'rerun_eval').length, 1);
  } finally { await e.close(); }
});

test('nothing is evaluated while the worker may still run, or while the run manager still evaluates for it', async () => {
  const e = await env('cut-not');
  try {
    const id = await handedBack(e);
    await e.orch.worker.write({ id: 'b1', state: 'running', pid: process.pid, mid_turn: 1 });
    const x = e.exec({ recordOf: () => ({ evaluation: { done: false } }) });
    assert.deepStrictEqual(names(await x.tick()), [], 'its turn is open');
    await end(e, 'b1');
    assert.deepStrictEqual(names(await x.tick()), [], 'its evaluation runs on after its death');
    assert.strictEqual(latest(e, 'task', id).state, 'released');
  } finally { await e.close(); }
});

test('a worker that died under this run manager: the plan waits until the manager\'s own look for its hand-back has ended', async () => {
  const e = await env('cut-look');
  try {
    await handedBack(e);
    await end(e, 'b1');
    const record = { settled: true, settledState: 'dead', launches: 1, lateHandback: { launches: 1, done: false } };
    const x = e.exec({ recordOf: () => record });
    assert.deepStrictEqual(names(await x.tick()), []);
    record.lateHandback.done = true;
    await x.tick(); await x.settle();
    assert.deepStrictEqual(stepRows(e).map((s) => s.step).slice(0, 1), ['rerun_eval']);
  } finally { await e.close(); }
});

test('a worker the user stopped after its hand-back: the plan starts no evaluation of its work', async () => {
  const e = await env('cut-stopped');
  try {
    const id = await handedBack(e);
    await e.orch.worker.write({ id: 'b1', state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: 'operator' });
    assert.deepStrictEqual(names(await e.exec().tick()), []);
    assert.strictEqual(latest(e, 'task', id).state, 'released');
  } finally { await e.close(); }
});

test('an evaluation that was cancelled is made up when the end of the run stopped the worker, and not when the user did', async () => {
  for (const [by, expected] of [['run_close', 'done'], ['operator', 'released']]) {
    const e = await env(`cut-cancelled-${by}`);
    try {
      const id = await handedBack(e);
      await e.h.memory.recordEvent({ kind: 'release_failed', ok: 0, code: 'E_CANCELLED', worker_id: 'b1', task_id: id, message: '{}' });
      await e.orch.worker.write({ id: 'b1', state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: by });
      const x = e.exec();
      await x.tick(); await x.settle();
      assert.strictEqual(latest(e, 'task', id).state, expected, by);
    } finally { await e.close(); }
  }
});

test('with no plan the close names such a task once, and says nothing while its worker runs', async () => {
  const e = await env('cut-no-plan');
  try {
    const id = await handedBack(e, { policy: null });
    const sw = createStallWatcher({ core: e.h, runId: 'test-run' });
    assert.strictEqual(await sw.atClose(null), null);
    await end(e, 'b1');
    const ev = await sw.atClose(null);
    assert.deepStrictEqual(ev.task_ids, [id]);
    assert.match(ev.text, /not evaluated.*task_evaluate/);
    assert.strictEqual(await sw.atClose(null), null, 'told once');
  } finally { await e.close(); }
});

test('a verdict whose reviewer died right after handing it back is still read, and the refuted work gets its fix', async () => {
  const e = await env('cut-verdict');
  try {
    const { work, builder } = await workDone(e, PLAN);
    const review = await e.orch.task.create({ spec: 'review', depends_on: [work.id], acceptance: { verdict: true } });
    const home = `${e.dir}/data/workers/rv/home`; // a reviewer starts in a folder of its own: the verdict is read in the tree it judged
    const w = await e.worker('rv', home);
    const a = await e.orch.task.assign({ task_id: review.id, worker_id: 'rv' });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'refuted', summary: 'bad', findings: [{ severity: 'blocking', clause: 'a', note: 'bad' }] } });
    await end(e, 'rv');
    const x = e.exec({ stopWorker: async () => {} });
    await x.tick(); await x.settle(); await x.tick();
    assert.strictEqual((await e.orch.task.get({ task_id: work.id })).review.state, 'refuted', JSON.stringify(stepRows(e)));
    const fix = e.raw('SELECT DISTINCT id FROM task WHERE repairs = ?', work.id)[0];
    assert.strictEqual(e.raw('SELECT holder FROM lease WHERE task_id = ?', fix.id)[0].holder, builder);
  } finally { await e.close(); }
});

test('the work of a Codex worker is committed before the evaluation that is made up', async () => {
  const e = await env('cut-codex');
  try {
    const id = await handedBack(e, { commits: false, substrate: 'codex' });
    await end(e, 'b1');
    const x = e.exec();
    await x.tick(); await x.settle();
    const t = await e.orch.task.get({ task_id: id });
    assert.strictEqual(t.state, 'done', JSON.stringify(stepRows(e)));
    assert.strictEqual(t.handoff.commit.made, true);
  } finally { await e.close(); }
});
