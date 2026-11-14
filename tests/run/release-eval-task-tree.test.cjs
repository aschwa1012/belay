'use strict';
require('../helpers/tmp.cjs');
// release-eval-task-tree.test.cjs — checks follow the task: the evaluation at a hand-back, and the plan's re-run of it, run in the TASK's tree, not
// in the folder the worker was launched in (which may be a neutral home). The check passes only where mark.txt is, and mark.txt is written in the
// task's tree alone, so a pass is the proof of where the command ran. A task with no tree of its own is still judged in the worker's folder.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded, makeRepo } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const RE = require('../../src/run/release-eval.cjs');
const TT = require('../../src/run/task-tree.cjs');

const test = guarded(nodeTest);
const MARKED = { commands: [{ argv: [process.execPath, '-e', "process.exit(require('fs').existsSync('mark.txt') ? 0 : 4)"], timeout_ms: 20000 }] };

// A task with its own tree holding mark.txt, handed back by a worker whose row says it runs in `home` (a folder that has no mark.txt).
async function setup(e, { plan = null, tree = true } = {}) {
  const repo = makeRepo(e.dir);
  const home = path.join(e.dir, 'home').split(path.sep).join('/'); fs.mkdirSync(home, { recursive: true });
  const t = await e.orch.task.create({ spec: 'work', acceptance: MARKED, policy: plan, files_owned: [] });
  let wt = null;
  if (tree) { wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path; fs.writeFileSync(path.join(wt, 'mark.txt'), 'done\n'); }
  const w = await e.worker('builder', wt || home); // assigned while its folder is the task's tree (or the task has none)
  const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'builder' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
  await e.orch.worker.write({ id: 'builder', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-builder', last_event_at: Date.now(), worktree: home });
  return { t, wt, home };
}

test('the hand-back evaluation runs in the task\'s tree when the worker\'s folder is another one', async () => {
  const e = await M.env({ label: 'rel-task-tree' });
  try {
    const { t, home } = await setup(e);
    assert.ok(!fs.existsSync(path.join(home, 'mark.txt')));
    const w = { id: 'builder', substrate: 'claude-code', worktree: home, turns: 1, releaseIds: { turn: 1, ids: [t.id] } };
    const ev = RE.startRelease(w, { core: e.h });
    const out = await ev.promise;
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].error, undefined, JSON.stringify(out));
    const row = await M.rowOf(e, t.id);
    assert.strictEqual(row.results.passed, true, 'the check found mark.txt: it ran in the task\'s tree, not in the worker\'s folder');
  } finally { await e.close(); }
});

test('a task with no tree of its own is still judged in the worker\'s folder', async () => {
  const e = await M.env({ label: 'rel-no-tree' });
  try {
    const { t, home } = await setup(e, { tree: false });
    fs.writeFileSync(path.join(home, 'mark.txt'), 'x\n');
    const w = { id: 'builder', substrate: 'claude-code', worktree: home, turns: 1, releaseIds: { turn: 1, ids: [t.id] } };
    const out = await RE.startRelease(w, { core: e.h }).promise;
    assert.strictEqual(out[0].error, undefined, JSON.stringify(out));
    assert.strictEqual((await M.rowOf(e, t.id)).results.passed, true);
    assert.strictEqual(await TT.treeFor(e.h, t.id, home), home);
  } finally { await e.close(); }
});

test('the plan\'s re-run, through the real executor, runs in the task\'s tree too', async () => {
  const e = await M.env({ label: 'rerun-task-tree' });
  try {
    const { t, home } = await setup(e, { plan: M.PLAN });
    await e.orch.worker.write({ id: 'rv', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-rv', last_event_at: Date.now(), worktree: e.dir });
    await e.h.memory.recordEvent({ kind: 'release_failed', ok: 0, code: 'E_BUSY', worker_id: 'builder', task_id: t.id, message: JSON.stringify({ turn: 1, by: 'queued too long' }) });
    await e.worker('rv');
    await e.tick(); await e.x.settle();
    const rerun = M.stepsOf(e).filter((s) => s.task_id === t.id && s.step === 'rerun_eval');
    assert.deepStrictEqual(rerun.map((s) => s.outcome), ['done'], JSON.stringify(rerun));
    assert.strictEqual((await M.rowOf(e, t.id)).results.passed, true, 'the re-run found mark.txt in the task\'s tree, not in ' + home);
  } finally { await e.close(); }
});
