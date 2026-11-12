'use strict';
require('../helpers/tmp.cjs');
// policy-follow-up-order.test.cjs — a same-tree follow-up is made only once its work has merged, so nothing of it can reach the integration branch
// before its own review holds: not on a merge of the work, not on a merge of a conflict fix of the work. While the work's merge is pending the follow-up
// waits; the reviewer that raised the findings stays when a dead builder is brought back; the workers a step spawned are not kept for a follow-up that
// can no longer go on; and the build step takes no second coder into a tree a follow-up is open in. The REAL core and git, the real executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const FUP = require('../../src/run/policy-follow-up.cjs');
const BG = require('../../src/run/build-gate.cjs');
const { workFinished } = require('../../src/run/policy-retire.cjs');
const { due } = require('../../src/run/policy-exec.cjs');

const test = guarded(nodeTest);
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }];
const BRANCH = `belay/integrate/${M.RUN}`;
const tracked = (repo) => git(repo, 'ls-tree', '-r', '--name-only', BRANCH).split('\n').filter(Boolean);
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const followUps = (e) => e.raw('SELECT id FROM task WHERE follows_up IS NOT NULL');
const lastStep = (e, step) => e.raw('SELECT * FROM policy_step WHERE step = ? ORDER BY seq DESC LIMIT 1', step)[0];

test('the work\'s merge conflicts and gets a conflict fix: no follow-up exists until the work has merged, and nothing unreviewed reaches the branch', async () => {
  const e = await M.env({ label: 'fu-order-conflict' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const mk = async (label, text, plan, findings, judge) => {
      const t = await e.orch.task.create({ spec: `${label} edits a.txt`, acceptance: M.PASS, policy: plan });
      const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
      write(wt, 'a.txt', text); commit(wt, `task ${t.id}`);
      assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
      await M.reviewed(e, t, label, 'holds', { findings, judge });
      return { t, wt };
    };
    await mk('a', 'from a\n', M.PLAN, null, 'judge-a');
    const b = await mk('b', 'from b\n', { ...M.PLAN, follow_up: 'plan' }, SHOULD, 'rv');
    // pass 1: a merges, b conflicts; b's review holds with a should-fix finding, and no follow-up is made beside the merge
    const o1 = await e.tick();
    assert.ok(!o1.steps.some((s) => s.step === 'follow_up'), JSON.stringify(M.stepsOf(e)));
    assert.strictEqual((await M.rowOf(e, b.t.id)).integration.state !== 'merged', true, 'b has not merged');
    assert.deepStrictEqual(followUps(e), []);
    // pass 2: the conflict fix goes to b's builder, in b's tree
    const o2 = await e.tick();
    assert.ok(o2.steps.some((s) => s.step === 'fix_conflict' && s.outcome === 'done'), JSON.stringify(M.stepsOf(e)));
    assert.deepStrictEqual(followUps(e), [], 'no follow-up while the conflict fix is in flight');
    const cfId = lastStep(e, 'fix_conflict').row_ref.slice(5);
    spawnSync('git', ['merge', BRANCH, '-m', 'merge integration'], { cwd: b.wt, encoding: 'utf8' });
    write(b.wt, 'a.txt', 'from a\nfrom b\n'); commit(b.wt, 'resolve conflict');
    const taken = git(b.wt, 'rev-parse', 'HEAD'); // the work merges through its conflict fix: this is the commit its merge takes
    await (await e.worker('build-b')).lease.release({ lease_id: M.leaseOf(e, cfId).id, reason: 'done', result: { branch: 'b', head: 'c' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: cfId, worktree: b.wt, trigger: 'release' })).state, 'done');
    assert.deepStrictEqual(followUps(e), [], 'no follow-up while the conflict fix is evaluated and the merge is retried');
    // pass 3: b merges with its conflict fix; the follow-up is still not made in that pass
    const o3 = await e.tick();
    assert.ok(o3.steps.some((s) => s.step === 'integrate' && s.outcome === 'done'), JSON.stringify(M.stepsOf(e)));
    assert.ok(!o3.steps.some((s) => s.step === 'follow_up'), 'not made in the pass that merges the work');
    assert.strictEqual((await M.rowOf(e, b.t.id)).integration.state, 'merged');
    assert.deepStrictEqual(followUps(e), []);
    // pass 4: the work has merged: now it is made, in b's tree, and nothing of it is on the integration branch
    assert.ok(names(await e.tick()).some((s) => s[0] === 'follow_up' && s[1] === 'done'), JSON.stringify(M.stepsOf(e)));
    const fu = await M.rowOf(e, followUps(e)[0].id);
    assert.strictEqual(fu.worktree.inherited_from, b.t.id);
    assert.strictEqual(fu.base, taken, 'it starts at the commit the work\'s merge took, so its reviewer diffs only the follow-up');
    assert.ok(!(fu.integration && fu.integration.state === 'merged'), 'the follow-up has not merged');
    assert.ok(!tracked(repo).includes('fu.txt'));
  } finally { await e.close(); }
});

test('the work\'s merge never happens: no follow-up is made, and the findings stay in the review', async () => {
  const e = await M.env({ label: 'fu-order-never' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const t = await e.orch.task.create({ spec: 'b edits a.txt', acceptance: M.PASS, policy: { ...M.PLAN, follow_up: 'plan' } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'b\n'); commit(wt, `task ${t.id}`);
    await M.handBack(e, 'build-b', t, undefined, wt);
    await M.reviewed(e, t, 'b', 'holds', { findings: SHOULD, judge: 'rv' });
    const row = await M.rowOf(e, t.id);
    const byId = new Map([[t.id, row], [row.review.review_id, (await M.rowsOf(e)).find((r) => r.id === row.review.review_id)]]);
    const P = { ...M.PLAN, follow_up: 'plan' };
    const ctx = { runId: M.RUN, byId, all: [...byId.values()] };
    assert.ok(FUP.owed({ ...row, integration: { state: 'merged', passed: true } }, P, M.RUN, byId, ctx.all), 'owed once merged');
    for (const integration of [null, { state: 'not_merged' }, { state: 'conflict' }, { state: 'merged', passed: false }, { state: 'merged', passed: true, checks_passed: false }]) {
      assert.strictEqual(FUP.owed({ ...row, integration }, P, M.RUN, byId, ctx.all), null, JSON.stringify(integration));
    }
    assert.ok(FUP.owed({ ...row, integration: null }, { follow_up: 'plan', review: M.PLAN.review }, M.RUN, byId, ctx.all), 'a plan that merges nothing owes it at the hold');
    assert.strictEqual(row.review.state, 'holds');
  } finally { await e.close(); }
});

test('the builder is dead: bringing it back leaves the reviewer that raised the findings running, and it re-checks the follow-up', async () => {
  const e = await M.env({ label: 'fu-order-revive' });
  const stops = [];
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv2');
    const plan = { ...M.PLAN, review: { worker: 'rv2' }, follow_up: 'plan' };
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: plan });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    await e.worker('rv', wt); // the raiser lives in the work's tree, as a reviewer the plan spawns does
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'builder-1', t, undefined, wt)).state, 'done');
    await M.reviewed(e, t, 'r', 'holds', { findings: SHOULD, judge: 'rv' });
    await e.orch.worker.write({ id: 'builder-1', substrate: 'claude-code', pid: null, state: 'dead', session_id: 's-builder-1', last_event_at: Date.now(), worktree: wt });
    const restartWorker = async (id) => { await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: wt }); return { worker_id: id }; };
    const stopWorker = async (id) => { stops.push(id); await e.orch.worker.write({ id, substrate: 'claude-code', pid: null, state: 'stopped', stopped_by: 'retire', session_id: `s-${id}`, last_event_at: Date.now(), worktree: id === 'rv' ? wt : e.dir }); return {}; };
    e.x = e.exec({ restartWorker, stopWorker });
    await e.tick(); // the work merges
    assert.ok(names(await e.tick()).some((s) => s[0] === 'follow_up' && s[1] === 'done'), JSON.stringify(M.stepsOf(e)));
    assert.deepStrictEqual(stops, [], 'the reviewer that raised the findings was not stopped');
    const fuId = lastStep(e, 'follow_up').row_ref.slice(5);
    assert.strictEqual(M.leaseOf(e, fuId).holder, 'builder-1', 'the restarted builder holds the follow-up, in the work\'s tree');
    write(wt, 'f.txt', 'f\n'); commit(wt, 'follow-up work');
    await (await e.worker('builder-1')).lease.release({ lease_id: M.leaseOf(e, fuId).id, reason: 'done', result: { branch: 'b', head: 'f' } });
    await e.h.task.evaluate({ task_id: fuId, worktree: wt, trigger: 'release' });
    await e.tick();
    const rv = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fuId));
    assert.strictEqual(M.leaseOf(e, rv.id).holder, 'rv', 'the raiser re-checks it, not the plan\'s reviewer');
  } finally { await e.close(); }
});

test('the workers a step spawned are let go when the follow-up can no longer go on: the work or the follow-up halted, or the follow-up at its fix cap', () => {
  const R = { id: 'r', run_id: 'run', state: 'done', acceptance: { verdict: true }, depends_on: ['w'], results: { trigger: 'release', checks: [{ kind: 'verdict', executable: true, detail: { verdict: 'holds', findings: SHOULD } }] } };
  const plan = { integrate: 'on_hold', follow_up: 'plan' };
  const work = { id: 'w', run_id: 'run', state: 'done', policy: plan, review: { state: 'holds', review_id: 'r', follow_ups_left: 1 }, integration: { state: 'merged', passed: true } };
  const fu = { id: 'f', run_id: 'run', state: 'done', policy_made: true, depends_on: ['w'], follows_up: { review_id: 'r', task_id: 'w', root: 'w' }, review: { state: 'holds' } };
  const rows = [work, R, fu];
  assert.strictEqual(workFinished(work, plan, rows, 'run', new Set()), false, 'in hand');
  assert.strictEqual(workFinished(work, plan, [work, R], 'run', new Set(['w'])), true, 'the step failed and halted the work: none is owed');
  assert.strictEqual(workFinished(work, plan, rows, 'run', new Set(['f'])), true, 'the follow-up is halted');
  assert.strictEqual(workFinished(work, plan, [work, R, { ...fu, review: { state: 'refuted', rounds_left: 0 } }], 'run', new Set()), true, 'the follow-up stands refuted at its fix cap');
  assert.strictEqual(workFinished(work, plan, [work, R, { ...fu, review: { state: 'refuted', rounds_left: 1 } }], 'run', new Set()), false, 'a fix round is left');
  assert.strictEqual(FUP.pending(work, plan, rows, 'run', () => false, new Set(['f'])), false);
});

test('the build step takes no coder into a tree a follow-up is open in, whether or not anyone holds it', () => {
  const plan = { build: { spawn: { agent_type: 'coder' } }, review: { worker: 'rv' }, integrate: 'on_hold', follow_up: 'plan' };
  const tree = { path: '/t/w', branch: 'belay/w', repo: '/t', base_sha: 'abc', removed_at: null };
  const work = { id: 'w', run_id: 'run', state: 'done', seq: 1, policy: plan, policy_rev: 1, worktree: tree, review: { state: 'holds', review_id: 'r', follow_ups_left: 0 }, integration: { state: 'merged', passed: true }, handoff: { by: 'b1' } };
  const fu = { id: 'f', run_id: 'run', state: 'open', seq: 3, policy: plan, policy_rev: 1, policy_made: true, depends_on: ['w'], follows_up: { review_id: 'r', task_id: 'w', root: 'w' }, worktree: { ...tree, inherited_from: 'w' }, lease: null };
  const byId = new Map([[work.id, work], [fu.id, fu]]);
  assert.strictEqual(BG.buildBlock(fu, plan, { byId, built: new Map(), ints: new Map(), runId: 'run' }).code, 'follow_up_task');
  const out = due({ runId: 'run', tasks: [work, fu], integrations: [], steps: [] });
  assert.deepStrictEqual(out.filter((d) => d.step === 'build'), [], JSON.stringify(out.map((d) => [d.step, d.task_id])));
});
