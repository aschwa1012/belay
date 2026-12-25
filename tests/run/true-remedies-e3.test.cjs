'use strict';
require('../helpers/tmp.cjs');
// A halted E3 (a merge that ended in a conflict, in a plan with no conflict fix step): the words name the conflict fix where task_create can make it, and doing exactly that on
// the real core lifts the halt. Where it cannot be made (the declared fix hard cap is spent; the work's tree is removed) the words say so and name no act the core refuses.
// The old words said "its wake says" and the wake names no lift. Rows are shaped as the run manager writes them (policy-matrix-env.cjs).
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');
const EX = require('../../src/run/explain.cjs');

const test = guarded(nodeTest);
const NOFIX = M.without(M.PLAN, 'fix');
const WORDS = 'lifted by task_create repairs+tree_of, task_assign, integrate task + done fixes';
const CAP_WORDS = 'lifted by adding fix: builder to its plan';
const TREE_WORDS = 'its tree is removed, so the conflict fix (tree_of) is refused'; // a fact only: no remedy is claimed for this state
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
// The stall wake as the watcher sends it: whole (the lift is in it uncut) and inside the wake's byte cap.
function wakeOf(e, lift) {
  const snap = e.watcher.snapshot(), ws = idle();
  let now = 1000000;
  const w = createStallWatcher({ core: {}, runId: M.RUN, now: () => now, reminders: false }), seen = new Map();
  w.poll(seen, snap, ws); now += 120000;
  const out = w.poll(seen, snap, ws);
  assert.equal(out.length, 1, JSON.stringify(out));
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(out[0].text)} bytes`);
  assert.ok(out[0].text.includes(lift), `the wake carries the text whole: ${out[0].text}`);
  console.log(`wake bytes ${Buffer.byteLength(out[0].text)} of ${PW.WAKE_TEXT_MAX}; text bytes ${Buffer.byteLength(lift)}`);
}
const idle = () => [{ id: 'nobody', run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
const e3 = (e) => e.watcher.active().some((x) => x.exception === 'E3' && !x.lifted);
const lifts = (e, t) => SQ.haltedOf(e.watcher.snapshot(), idle(), new Map()).filter((h) => h.kind === 'E3' && h.task === t.id).map((h) => h.lift);
const fixArgs = (t) => ({ spec: 'resolve the conflict', acceptance: M.PASS, repairs: t.id, depends_on: [t.id], tree_of: t.id });

async function edit(e, repo, label) {
  const t = await e.orch.task.create({ spec: `${label} edits a.txt`, acceptance: M.PASS, policy: NOFIX });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, 'a.txt', `from ${label}\n`); commit(wt, `task ${t.id}`);
  await M.handBack(e, `build-${label}`, t, undefined, wt);
  await M.reviewed(e, t, label, 'holds');
  return { t, wt };
}
// Two works that edit one file; the first merges and the second conflicts at the policy integrate. `between(e, t, wt)` runs after both are held, before the merge.
async function conflicting(e, attach, between) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, ...attach });
  await edit(e, repo, 'a');
  const { t, wt } = await edit(e, repo, 'b');
  if (between) await between(e, t, wt);
  for (let i = 0; i < 3; i++) await e.tick();
  await e.poll();
  return { t, wt };
}

test('an E3 on done work names the conflict fix, and the conflict fix lifts it', async () => {
  const e = await M.env({ label: 'e3-recipe' });
  try {
    const { t, wt } = await conflicting(e, {});
    assert.equal(e3(e), true, 'the conflict stands as an E3');
    assert.deepEqual(lifts(e, t), [WORDS]);
    wakeOf(e, WORDS);
    assert.equal(EX.UNKNOWN.includes('wake'), false, 'no words send the reader to a wake');
    // The conflict fix as the words say it: a repair made with tree_of the task, assigned; the worker merges the run's branch in that tree and resolves; then integrate both.
    const fix = await e.orch.task.create(fixArgs(t));
    const a = await e.orch.task.assign({ task_id: fix.id, worker_id: 'build-b' });
    const into = e.raw('SELECT into_branch FROM integration ORDER BY seq DESC LIMIT 1')[0].into_branch;
    assert.notEqual(spawnSync('git', ['merge', '--no-edit', into], { cwd: wt, encoding: 'utf8', windowsHide: true }).status, 0, 'the run\'s branch conflicts in the task\'s tree');
    write(wt, 'a.txt', 'from a\nfrom b\n'); commit(wt, 'resolve');
    const wc = await e.worker('build-b', wt);
    await wc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), head: git(wt, 'rev-parse', 'HEAD') } });
    assert.equal((await M.evaluate(e, fix.id, wt)).state, 'done');
    assert.equal((await e.orch.integration.merge({ task_ids: [t.id, fix.id] })).passed, true);
    await e.poll();
    assert.equal((await M.rowOf(e, t.id)).integration.state, 'merged');
    assert.equal(e3(e), false, 'the halt is lifted');
  } finally { await e.close(); }
});

const capped = async (x, work) => {
  const earlier = await x.orch.task.create({ spec: 'an earlier fix round', acceptance: M.PASS, repairs: work.id }); // a fix round the cap counts, cancelled or not
  await x.orch.task.cancel({ task_id: earlier.id });
};
const CAP = { fix_hard_cap: 1, fix_hard_cap_source: 'run spec' };

test('an E3 with the declared fix hard cap spent: the hand-made conflict fix is refused, the words name the plan amend, and the amend gets the work merged', async () => {
  const e = await M.env({ label: 'e3-capped' });
  try {
    const { t, wt } = await conflicting(e, CAP, capped);
    assert.equal(e3(e), true, 'the conflict stands as an E3');
    assert.deepEqual(lifts(e, t), [CAP_WORDS]);
    wakeOf(e, CAP_WORDS);
    await assert.rejects(e.orch.task.create(fixArgs(t)), (x) => x.code === 'E_FIX_ROUNDS', 'the call the recipe would make is refused');
    const before = (await M.rowOf(e, t.id)).policy;
    assert.ok(before && !before.fix && before.review && before.integrate, 'the plan has no fix step yet');
    await e.orch.task.create({ id: t.id, amend: true, policy: { ...before, fix: 'builder' } }); // the words: add fix: builder to its plan (a literal { fix } would replace it)
    const after = (await M.rowOf(e, t.id)).policy;
    assert.deepEqual(Object.keys(after).sort(), [...Object.keys(before), 'fix'].sort(), 'every step the plan had is still in it');
    assert.equal(after.fix, 'builder');
    for (let i = 0; i < 4; i++) await e.tick();
    await e.poll();
    assert.equal(e3(e), false, 'the amend lifts the halt');
    const [fix] = e.raw("SELECT DISTINCT id FROM task WHERE repairs = ? AND acted_by = 'policy'", t.id);
    assert.ok(fix, 'the plan made its own conflict fix, which no fix cap counts');
    // The builder resolves it in the work's tree, as the fix asks, and the work merges.
    const lease = M.leaseOf(e, fix.id);
    const into = e.raw('SELECT into_branch FROM integration ORDER BY seq DESC LIMIT 1')[0].into_branch;
    assert.notEqual(spawnSync('git', ['merge', '--no-edit', into], { cwd: wt, encoding: 'utf8', windowsHide: true }).status, 0);
    write(wt, 'a.txt', 'from a\nfrom b\n'); commit(wt, 'resolve');
    const wc = await e.worker(lease.holder, wt);
    await wc.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: git(wt, 'rev-parse', '--abbrev-ref', 'HEAD'), head: git(wt, 'rev-parse', 'HEAD') } });
    assert.equal((await M.evaluate(e, fix.id, wt)).state, 'done');
    assert.equal((await e.orch.integration.merge({ task_ids: [t.id] })).passed, true);
    await e.poll();
    assert.equal((await M.rowOf(e, t.id)).integration.state, 'merged');
  } finally { await e.close(); }
});

test('an E3 on work whose tree is removed: tree_of is refused, and the words state that and claim no remedy', async () => {
  const e = await M.env({ label: 'e3-no-tree' });
  try {
    const { t } = await conflicting(e, {}, async (x, work) => {
      await x.orch.worker.write({ id: 'build-b', substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: 's-build-b', last_event_at: Date.now(), worktree: x.dir });
      await x.op.task.worktreeRemove({ task_id: work.id }); // the branch is kept; the merge needs only that
    });
    assert.equal(e3(e), true, 'the conflict stands as an E3');
    assert.deepEqual(lifts(e, t), [TREE_WORDS]);
    wakeOf(e, TREE_WORDS);
    await assert.rejects(e.orch.task.create(fixArgs(t)), (x) => x.code === 'E_PRECONDITION', 'the call the recipe would make is refused');
    assert.doesNotMatch(TREE_WORDS, /lifted by|user decides|nothing/);
  } finally { await e.close(); }
});

test('an E3 with the cap spent and the tree removed: the words state the removed tree and claim no remedy', async () => {
  const e = await M.env({ label: 'e3-both' });
  try {
    const { t } = await conflicting(e, CAP, async (x, work) => {
      await capped(x, work);
      await x.orch.worker.write({ id: 'build-b', substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: 's-build-b', last_event_at: Date.now(), worktree: x.dir });
      await x.op.task.worktreeRemove({ task_id: work.id });
    });
    assert.deepEqual(lifts(e, t), [TREE_WORDS]);
  } finally { await e.close(); }
});
