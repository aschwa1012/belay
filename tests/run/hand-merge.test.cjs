'use strict';
// hand-merge.test.cjs -- a merge the operator makes by hand into a live run's branch (integration.merge `for_run`), read by the run's watcher: one that
// conflicts leaves the run done, one that turns the branch red wakes the orchestrator. Real core, executor and watcher, throwaway repositories.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { makeRepo, write, commit, guarded } = require('../core/worktree-helpers.cjs');
const V = require('./policy-review-env.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');

const test = guarded(nodeTest);
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, ...V.REST };
const node = (code) => ({ argv: [process.execPath, '-e', code] });

// The plan has built, reviewed and merged its work (a.txt); then the operator merges a task of the run with no plan.
async function scene(label, file, text, command) {
  const e = await V.env(label);
  try {
    const repo = makeRepo(e.dir);
    const { work } = await V.workDone(e, PLAN, { repo });
    const rv = await e.worker('rv');
    const x = e.exec();
    await x.tick();
    const review = V.reviewsOf(e, work.id)[0].id;
    await rv.lease.release({ lease_id: V.latest(e, 'task', review) && e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', review)[0].id, reason: 'done', result: { verdict: 'holds', summary: 's', findings: [] } });
    await e.h.task.evaluate({ task_id: review, worktree: e.dir, trigger: 'release' });
    const t = await e.orch.task.create({ spec: 'by hand', acceptance: { commands: [command] } });
    const w = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
    write(w.path, file, text); commit(w.path, 'by hand');
    await e.orch.task.evaluate({ task_id: t.id });
    await x.tick();
    const watcher = PW.createPolicyWatcher({ core: e.h, runId: V.RUN, enabled: true });
    const look = async () => { const wakes = await watcher.poll(); return { done: !!doneOf(watcher.snapshot(), watcher.active()), wakes: wakes.filter((k) => k.exception) }; };
    assert.deepStrictEqual(await look(), { done: true, wakes: [] }, 'before the hand merge');
    const row = await e.op.integration.merge({ task_ids: [t.id], for_run: V.RUN });
    await x.tick();
    return { row, task: t.id, ...(await look()) };
  } finally { await e.close(); }
}

test('a hand merge that conflicts moved nothing, so the run is still done', async () => {
  const s = await scene('hand-conflict', 'a.txt', 'other\n', node('0'));
  assert.strictEqual(s.row.state, 'conflict');
  assert.deepStrictEqual([s.done, s.wakes], [true, []]);
});

test('a hand merge that leaves the branch red wakes the orchestrator with the merge and its check; the run is not done', async () => {
  const s = await scene('hand-red', 'z.txt', 'z\n', node("process.exit(require('fs').existsSync('a.txt')?1:0)"));
  assert.strictEqual(s.row.passed, false);
  assert.strictEqual(s.done, false);
  assert.deepStrictEqual(s.wakes.map((w) => [w.exception, w.task_id]), [['E14', s.task]]);
  assert.ok(s.wakes[0].text.includes(s.row.id) && /red: \S/.test(s.wakes[0].text), s.wakes[0].text);
});
