'use strict';
require('../helpers/tmp.cjs');
// policy-sharer-held.test.cjs -- the plan's integrate step for A never merges commits a review refuted. B is built by hand in A's tree (tree_of A) under a
// plan with no fix step; one review over A and B holds A and refutes B. The step ends `exception`, the exception text names B, nothing lands on the
// run's branch and B is never shown merged via A. Through the real plan executor and real core.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { env, workDone, stepRows, tasksNow, wakesOf, PASS, REST } = require('./policy-review-env.cjs');
const test = guarded(nodeTest);
const HOLDS = { verdict: 'holds', summary: 'fine', findings: [] };
const REFUTED = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'b', note: 'b is wrong' }] };

test('A holds and B (built in A\'s tree, no fix step) is refuted: A is not merged and the exception names B', async () => {
  const e = await env('sharer-held');
  try {
    const a = await workDone(e, { build: null, review: null, ...REST }, { builder: 'builder-1', label: 'a' });
    const repo = (await e.orch.task.get({ task_id: a.work.id })).worktree.repo;
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo }); // tree_of names a tree of the run's repository
    const b = await e.orch.task.create({ spec: 'b: after a', acceptance: PASS, depends_on: [a.work.id], tree_of: a.work.id, policy: { build: null, review: null, fix: null, re_review: null, integrate: 'on_hold' } });
    const w = await e.worker('builder-1', a.tree);
    const la = await e.orch.task.assign({ task_id: b.id, worker_id: 'builder-1' });
    write(a.tree, 'b.txt', 'b\n'); commit(a.tree, `task ${b.id}`);
    await w.lease.release({ lease_id: la.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await e.h.task.evaluate({ task_id: b.id, trigger: 'release' });
    const R = await e.orch.task.create({ spec: 'review a and b', depends_on: [a.work.id, b.id], acceptance: { verdict: true } });
    await e.worker('rv');
    await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', R.id)[0];
    await (await e.worker('rv')).lease.release({ lease_id: lease.id, reason: 'done', result: { summary: 'mixed', verdicts: { [a.work.id]: HOLDS, [b.id]: REFUTED } } });
    await e.h.task.evaluate({ task_id: R.id, worktree: e.dir, trigger: 'release' });
    const x = e.exec();
    const ticks = [...(await x.tick()).steps, ...(await x.tick()).steps];

    const step = stepRows(e).find((s) => s.step === 'integrate' && s.task_id === a.work.id);
    assert.ok(step, 'the integrate step for A ran');
    assert.strictEqual(step.outcome, 'exception', 'a refused merge is an exception the orchestrator is woken for, as with an open fix');
    assert.match(step.error, /E_PRECONDITION/);
    assert.ok(step.error.includes(b.id), 'the text names B');
    assert.ok(step.error.endsWith('; sharer ' + b.id), 'B is the last word of the error');
    assert.doesNotMatch(step.error, /cancel/, 'a done task cannot be cancelled');
    const w8 = (await wakesOf(e)).find((w) => w.exception === 'E8' && w.task_id === a.work.id);
    assert.ok(w8, 'the orchestrator is woken for the refused merge');
    const text = PW.textOf(w8);
    assert.ok(Buffer.byteLength(text) <= 221, text);
    assert.ok(text.includes(b.id), 'the wake names B whole, with uuid-length ids: ' + text);
    assert.match(text, /Step integrate failed: sharer [^ ]+ not held/);
    assert.ok(ticks.some((s) => s.step === 'integrate' && s.outcome === 'exception'));

    const tasks = await tasksNow(e);
    const bt = tasks.find((t) => t.id === b.id), at = tasks.find((t) => t.id === a.work.id);
    assert.strictEqual(bt.review.state, 'refuted');
    assert.notStrictEqual(bt.integration && bt.integration.state, 'merged', 'B is never merged via A');
    assert.notStrictEqual(at.integration && at.integration.state, 'merged');
    let log = '';
    try { log = execFileSync('git', ['-C', repo, 'log', '--format=%s', 'belay/integrate/test-run'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* no branch is the strictest answer */ }
    assert.ok(!log.includes(`task ${b.id}`), 'B\'s refuted commit is not on the run\'s branch');
  } finally { await e.close(); }
});
