'use strict';
require('../helpers/tmp.cjs');
// A failed integrate or fix_conflict step: a plan amend lifts the halt and retakes neither (their claims are keyed by the review and the integration row). So the
// halted line, the stall words, the fix_conflict wake and the line after an amend name what moves the work, and each exit is done here against the real core:
// a merge by hand or a new holding review for a failed integrate, the conflict fix (a repair in the task's own tree, assigned, then a merge) for a conflict.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');

const test = guarded(nodeTest);
const later = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };
const live = (e, id) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir, stopped_by: null });
const stop = (e, id) => e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: `s-${id}`, last_event_at: Date.now(), worktree: e.dir });
const liveE8 = (e, root) => e.watcher.active().some((x) => x.exception === 'E8' && x.task_id === root && !x.lifted);
const stallLift = (e) => SQ.haltedOf(e.watcher.snapshot(), [{ id: 'nobody', run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }], new Map()).map((h) => h.lift);
async function blocked(e, id) {
  const run = (await e.h.run.get({})).run;
  const call = (m, a) => { const [ns, fn] = m.split('.'); return e.h[ns][fn](a || {}); };
  const f = await require('../../src/run/row-facts.cjs').facts({ call, runId: M.RUN, run });
  return f.blocked.get(id) || null;
}
async function edit(e, repo, label) {
  const t = await e.orch.task.create({ spec: `${label} edits a.txt`, acceptance: M.PASS, policy: M.PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, 'a.txt', `from ${label}\n`); commit(wt, `task ${t.id}`);
  await M.handBack(e, `build-${label}`, t, undefined, wt);
  await M.reviewed(e, t, label, 'holds');
  return { t, wt };
}
// The integrate step fails on a repository git cannot read; the repository is whole again before anything else is done.
async function integrateFailed(e) {
  const repo = makeRepo(e.dir);
  const { t } = await edit(e, repo, 'a');
  fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-off'));
  await e.tick();
  fs.renameSync(path.join(repo, '.git-off'), path.join(repo, '.git'));
  await e.poll(); await later();
  return t;
}
const INTEGRATE_WORDS = 'lifted by integrate, or a review';
const CONFLICT_WORDS = 'lifted by task_create repairs+tree_of, task_assign, integrate task + done fixes';

test('a failed integrate step: the words name a merge by hand or a review, never the plan amend, and the merge by hand lands the work', async () => {
  const e = await M.env({ label: 'int-merge' });
  try {
    const t = await integrateFailed(e);
    assert.deepEqual(stallLift(e), [INTEGRATE_WORDS]);
    const b = await blocked(e, t.id);
    assert.equal(b.code, 'halted');
    assert.ok(b.text.includes(INTEGRATE_WORDS), b.text);
    assert.doesNotMatch(b.text, /plan amend/);
    const m = await e.orch.integration.merge({ task_ids: [t.id] });
    await e.poll();
    assert.equal(m.passed, true);
    assert.equal((await M.rowOf(e, t.id)).integration.state, 'merged');
    assert.equal(liveE8(e, t.id), false);
  } finally { await e.close(); }
});

test('a failed integrate step: a new review that holds has the plan merge the work', async () => {
  const e = await M.env({ label: 'int-review' });
  try {
    const t = await integrateFailed(e);
    await M.reviewed(e, t, 'again', 'holds');
    for (let i = 0; i < 3; i++) await e.tick();
    await e.poll();
    assert.deepEqual(M.stepsOf(e).map((s) => `${s.step} ${s.outcome}`), ['integrate exception', 'integrate done']);
    assert.equal((await M.rowOf(e, t.id)).integration.state, 'merged');
  } finally { await e.close(); }
});

test('a plan amend after a failed integrate step retakes nothing, and the line then names the merge by hand, which works', async () => {
  const e = await M.env({ label: 'int-amend' });
  try {
    const t = await integrateFailed(e);
    await e.orch.task.create({ id: t.id, amend: true, policy: M.PLAN });
    for (let i = 0; i < 3; i++) await e.tick();
    await e.poll();
    assert.equal(liveE8(e, t.id), false, 'the amend lifts the halt');
    assert.deepEqual(M.stepsOf(e).map((s) => `${s.step} ${s.outcome}`), ['integrate exception'], 'and the step is not taken again');
    const b = await blocked(e, t.id);
    assert.equal(b.code, 'step_claimed');
    assert.match(b.text, /the step is not taken again and a plan amend does not retake it: integrate it yourself, or make a new review of it: when that holds, the plan merges it$/);
    assert.doesNotMatch(b.text, /assign it to a worker|cancel it/);
    await e.worker('rx');
    await assert.rejects(e.orch.task.assign({ task_id: t.id, worker_id: 'rx' }), (x) => x.code === 'E_TASK_DONE');
    await assert.rejects(e.orch.task.cancel({ task_id: t.id }), (x) => x.code === 'E_TASK_DONE');
    assert.equal((await e.orch.integration.merge({ task_ids: [t.id] })).passed, true);
    assert.equal((await M.rowOf(e, t.id)).integration.state, 'merged');
  } finally { await e.close(); }
});

// Two works edit one file; the first merges, the second conflicts and the builder its fix_conflict step would use is stopped.
async function conflictFailed(e) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await edit(e, repo, 'a');
  await e.tick();
  const { t, wt } = await edit(e, repo, 'b');
  await stop(e, 'build-b');
  for (let i = 0; i < 2; i++) await e.tick();
  return { t, wt };
}
// The conflict fix as the words say it: a repair in the task's own tree, assigned; its builder merges the run's branch there, resolves and hands back; then a merge of both.
async function resolveByHand(e, t, wt) {
  const fix = await e.orch.task.create({ spec: 'resolve the conflict', acceptance: M.PASS, repairs: t.id, depends_on: [t.id], tree_of: t.id });
  const a = await e.orch.task.assign({ task_id: fix.id, worker_id: 'build-b' });
  const into = e.raw('SELECT into_branch FROM integration ORDER BY seq DESC LIMIT 1')[0].into_branch;
  assert.notEqual(spawnSync('git', ['merge', '--no-edit', into], { cwd: wt, encoding: 'utf8', windowsHide: true }).status, 0, 'the merge of the run\'s branch conflicts in the tree');
  write(wt, 'a.txt', 'from a\nfrom b\n'); commit(wt, 'resolve');
  const wc = await e.worker('build-b', wt);
  await wc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), head: git(wt, 'rev-parse', 'HEAD') } });
  assert.equal((await M.evaluate(e, fix.id, wt)).state, 'done');
  return e.orch.integration.merge({ task_ids: [t.id, fix.id] });
}

test('a failed fix_conflict step: the wake, the row and the stall words name the conflict fix, never the plan amend, and doing it lands the work', async () => {
  const e = await M.env({ label: 'conflict-exit' });
  try {
    const { t, wt } = await conflictFailed(e);
    const [w] = (await e.poll()).filter((x) => x.exception === 'E8');
    assert.ok(w.text.includes(`stopped by an unrecorded stopper; ${CONFLICT_WORDS}`), w.text);
    assert.doesNotMatch(w.text, /plan amend|a review|worker_restart/);
    assert.deepEqual(stallLift(e), [CONFLICT_WORDS]);
    assert.ok(M.stepsOf(e).find((s) => s.step === 'fix_conflict').error.includes(`; ${CONFLICT_WORDS}; `));
    await later(); await live(e, 'build-b');
    const m = await resolveByHand(e, t, wt);
    await e.poll();
    assert.equal(m.passed, true);
    assert.equal((await M.rowOf(e, t.id)).integration.state, 'merged');
    assert.equal(liveE8(e, t.id), false);
  } finally { await e.close(); }
});

test('a plan amend after a failed fix_conflict step retakes nothing, and the line then names the conflict fix, which works', async () => {
  const e = await M.env({ label: 'conflict-amend' });
  try {
    const { t, wt } = await conflictFailed(e);
    await e.poll(); await later(); await live(e, 'build-b');
    await e.orch.task.create({ id: t.id, amend: true, policy: M.PLAN });
    for (let i = 0; i < 3; i++) await e.tick();
    await e.poll();
    assert.equal(liveE8(e, t.id), false);
    assert.deepEqual(M.stepsOf(e).filter((s) => s.step === 'fix_conflict').map((s) => s.outcome), ['exception']);
    assert.equal(M.fixesOf(e, t.id).length, 0);
    const b = await blocked(e, t.id);
    assert.match(b.text, /its merge ended in a conflict and no step fixes that now: task_create a fix with repairs and tree_of this task, task_assign it \(it merges the run's branch in that tree and resolves\), then integrate this task$/);
    assert.doesNotMatch(b.text, /assign it to a worker|cancel it/);
    assert.equal((await resolveByHand(e, t, wt)).passed, true);
    assert.equal((await M.rowOf(e, t.id)).integration.state, 'merged');
  } finally { await e.close(); }
});
