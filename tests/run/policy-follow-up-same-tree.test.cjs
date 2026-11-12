'use strict';
require('../helpers/tmp.cjs');
// policy-follow-up-same-tree.test.cjs — under a plan with follow_up: 'plan', the should-fix findings of a held review are worked by the builder
// that wrote the work, in the work's own tree, and re-checked by the reviewer that raised them. The work merges at the commit it was judged on
// while the builder goes on in the same tree and branch; the follow-up merges after it as a second, small merge. A builder that is gone leaves
// the follow-up in a tree of its own, and the digest says so. The REAL core and git, the real executor; no process runs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const FUP = require('../../src/run/policy-follow-up.cjs');
const { workFinished } = require('../../src/run/policy-retire.cjs');
const { resultOf } = require('../../src/run/digest-result.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { lineOf } = require('../../src/run/run-digest.cjs');
const { displayId } = require('../../src/run/display-id.cjs');
const { rejectsCode } = require('../core/worktree-helpers.cjs');

const test = guarded(nodeTest);
const PLAN = { ...M.PLAN, review: { worker: 'rv2' }, follow_up: 'plan' }; // the plan's reviewer is rv2; the reviewer that raises the findings is rv
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }];
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const BRANCH = `belay/integrate/${M.RUN}`;
const tracked = (repo) => git(repo, 'ls-tree', '-r', '--name-only', BRANCH).split('\n').filter(Boolean);
const workerIds = (e) => e.raw('SELECT DISTINCT id FROM worker ORDER BY id').map((w) => w.id);
const fwd = (p) => String(p).split('\\').join('/');

// A work built by builder-1 in its own tree, judged and held by rv with one should-fix finding.
async function held(e) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
  await e.worker('rv2'); await e.worker('rv');
  const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
  assert.strictEqual((await M.handBack(e, 'builder-1', t, undefined, wt)).state, 'done');
  const judged = git(wt, 'rev-parse', 'HEAD');
  const { review } = await M.reviewed(e, t, 'r', 'holds', { findings: SHOULD, judge: 'rv' });
  return { repo, t, wt, review, judged };
}
const stepRow = (e, step) => e.raw('SELECT * FROM policy_step WHERE step = ? ORDER BY seq DESC LIMIT 1', step)[0];
const evalIn = (e, id, tree) => e.h.task.evaluate({ task_id: id, worktree: tree, trigger: 'release' });

test('the work merges at its judged commit; then the builder takes the follow-up in the work\'s tree, the same reviewer re-checks it, and nothing new is spawned', async () => {
  const e = await M.env({ label: 'fu-same-tree' });
  try {
    const { repo, t, wt, review, judged } = await held(e);
    const before = workerIds(e);
    // the work merges first, at its judged commit; the follow-up is not made in the pass that merges it, so nothing of it can ride that merge
    assert.deepStrictEqual(names(await e.tick()), [['integrate', 'done']], JSON.stringify(M.stepsOf(e)));
    assert.strictEqual((await M.rowOf(e, t.id)).integration.state, 'merged');
    assert.deepStrictEqual(e.raw("SELECT id FROM task WHERE follows_up IS NOT NULL"), [], 'no follow-up before the work has merged');
    assert.ok(tracked(repo).includes('a.txt'), tracked(repo).join(','));
    const out = await e.tick();
    assert.deepStrictEqual(names(out), [['follow_up', 'done']], JSON.stringify(M.stepsOf(e)));
    const fuId = stepRow(e, 'follow_up').row_ref.replace('task:', '');
    const F = await M.rowOf(e, fuId);
    assert.strictEqual(F.follows_up.review_id, review.id);
    assert.ok(!F.repairs, 'not a fix round');
    assert.strictEqual(fwd(F.worktree.path), fwd(wt), 'in the work\'s own tree');
    assert.strictEqual(F.worktree.branch, (await M.rowOf(e, t.id)).worktree.branch, 'on the work\'s branch');
    assert.strictEqual(F.worktree.inherited_from, t.id);
    assert.strictEqual(M.leaseOf(e, fuId).holder, 'builder-1', 'the builder that wrote the work holds it');
    assert.strictEqual(stepRow(e, 'follow_up').worker_id, 'builder-1');
    // it starts at the commit the work was judged on: its checks and its reviewer see only its own change
    assert.strictEqual(F.base, judged);
    assert.strictEqual(require('../../src/core/methods-worktree.cjs').evaluateTarget(F, {}).base, judged);
    assert.deepStrictEqual((await e.tick()).steps.filter((s) => s.step === 'build' || s.step === 'follow_up'), [], 'no build step on it, and one follow-up per review');
    // the builder does it; the plan's review step sends it to the reviewer that raised the findings, not to the plan's reviewer
    write(wt, 'f.txt', 'f\n'); commit(wt, 'follow-up work');
    const l = M.leaseOf(e, fuId);
    await (await e.worker('builder-1')).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'f' } });
    assert.strictEqual((await evalIn(e, fuId, wt)).state, 'done');
    assert.deepStrictEqual(names(await e.tick()), [['review', 'done']]);
    const rv = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fuId));
    assert.strictEqual(M.leaseOf(e, rv.id).holder, 'rv', 'the reviewer that raised the findings');
    assert.ok(rv.spec.includes(`since commit ${judged}`), 'the review text names the commit the follow-up starts from');
    await (await e.worker('rv')).lease.release({ lease_id: M.leaseOf(e, rv.id).id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
    assert.strictEqual((await evalIn(e, rv.id, e.dir)).state, 'done');
    assert.deepStrictEqual(names(await e.tick()), [['integrate', 'done']]);
    assert.ok(tracked(repo).includes('f.txt'), 'the follow-up merged as a second merge');
    assert.deepStrictEqual(workerIds(e), before, 'no worker was spawned or added');
    const tasks = await M.rowsOf(e);
    const d = doneOf({ runId: M.RUN, tasks, integrations: (await e.h.integration.list({})).integrations, steps: (await e.h.policy.list({})).rows });
    assert.ok(d, 'the run is done with the follow-up merged');
    assert.strictEqual(d.summary.merged.follow_ups, 1, 'the done wake counts it');
    assert.strictEqual(d.summary.merged.total, 2);
  } finally { await e.close(); }
});

test('the plan gives only the plan\'s own steps a worker: a same-tree follow-up is no build, and an orchestrator cannot ask for one', async () => {
  const e = await M.env({ label: 'fu-same-tree-refused' });
  try {
    const { review } = await held(e);
    await rejectsCode(e.orch.task.fixFromReview({ review_id: review.id, follow_up: true, same_tree: true }), 'E_ARGS');
    assert.deepStrictEqual(e.raw("SELECT id FROM task WHERE follows_up IS NOT NULL"), [], 'nothing was written');
    const own = await e.orch.task.fixFromReview({ review_id: review.id, follow_up: true });
    assert.ok(own.worktree.path && own.worktree.inherited_from == null, 'the orchestrator\'s follow-up stays in a tree of its own');
  } finally { await e.close(); }
});

test('a builder that is gone leaves the follow-up in a tree of its own, and the digest says so', async () => {
  const e = await M.env({ label: 'fu-builder-gone' });
  try {
    const { t, wt } = await held(e);
    await e.orch.worker.write({ id: 'builder-1', substrate: 'claude-code', pid: null, state: 'dead', session_id: 's-builder-1', last_event_at: Date.now(), worktree: wt });
    const before = workerIds(e);
    await e.tick(); // the work merges
    const out = await e.tick();
    assert.ok(names(out).some((s) => s[0] === 'follow_up' && s[1] === 'done'), JSON.stringify(M.stepsOf(e)));
    const row = stepRow(e, 'follow_up');
    const F = await M.rowOf(e, row.row_ref.replace('task:', ''));
    assert.notStrictEqual(fwd(F.worktree.path), fwd(wt), 'a tree of its own, as before');
    assert.strictEqual(F.state, 'open', 'for the plan\'s build step');
    assert.strictEqual(F.worktree.inherited_from, undefined);
    assert.ok(F.policy_made !== false);
    assert.deepStrictEqual(workerIds(e), before);
    const text = await resultOf(e.h, { ...row, outcome: 'done' });
    assert.match(text, /^builder builder-1 is gone: made follow-up .* in its own tree$/, text);
    // the fact survives the digest's short form, at a UUID work id and at a readable id of full length
    for (const work of ['0b6f4a9e-1111-4222-8333-444455556666', 'x'.repeat(52)]) {
      const long = `${work}-followup-1`;
      const result = `builder bld-1a2b3c4d is gone: made follow-up ${displayId(long)} in its own tree`;
      for (const short of [false, true]) assert.match(lineOf({ seq: 1234567, step: 'follow_up', task_id: work, outcome: 'done', row_ref: `task:${long}`, worker_id: 'bld-1a2b3c4d', result }, short), /bld-1a2b3c4d is gone/, `${work.length} ${short}`);
    }
    assert.strictEqual((await M.rowOf(e, t.id)).integration.state, 'merged', 'the work merged all the same');
  } finally { await e.close(); }
});

test('the reviewer that raised the findings is gone: the plan\'s reviewer re-checks the follow-up', async () => {
  const e = await M.env({ label: 'fu-raiser-gone' });
  try {
    const { wt } = await held(e);
    await e.tick(); await e.tick(); // the work merges, then the follow-up is made
    const fuId = stepRow(e, 'follow_up').row_ref.replace('task:', '');
    write(wt, 'f.txt', 'f\n'); commit(wt, 'follow-up work');
    await (await e.worker('builder-1')).lease.release({ lease_id: M.leaseOf(e, fuId).id, reason: 'done', result: { branch: 'b', head: 'f' } });
    await evalIn(e, fuId, wt);
    await e.orch.worker.write({ id: 'rv', substrate: 'claude-code', pid: null, state: 'dead', session_id: 's-rv', last_event_at: Date.now(), worktree: e.dir });
    assert.deepStrictEqual(names(await e.tick()), [['review', 'done']], JSON.stringify(M.stepsOf(e)));
    const rv = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fuId));
    assert.strictEqual(M.leaseOf(e, rv.id).holder, 'rv2');
  } finally { await e.close(); }
});

test('the builder never checks its own follow-up: it is not the raiser even when it raised the findings', () => {
  const byId = new Map([
    ['w', { id: 'w' }],
    ['r', { id: 'r', handoff: { by: 'builder-1' } }],
    ['f', { id: 'f', follows_up: { review_id: 'r', task_id: 'w', root: 'w' }, worktree: { inherited_from: 'w' }, handoff: { by: 'builder-1' } }],
    ['g', { id: 'g', follows_up: { review_id: 'r', task_id: 'w', root: 'w' }, worktree: { inherited_from: 'w' }, handoff: { by: 'builder-2' } }],
    ['o', { id: 'o', follows_up: { review_id: 'r', task_id: 'w', root: 'w' }, worktree: {}, handoff: { by: 'builder-2' } }],
  ]);
  assert.strictEqual(FUP.raiser(byId.get('f'), byId), null);
  assert.strictEqual(FUP.raiser(byId.get('g'), byId), 'builder-1');
  assert.strictEqual(FUP.raiser(byId.get('o'), byId), null, 'a follow-up in a tree of its own takes the plan\'s reviewer');
});

test('the workers a step spawned are kept between the hold and the follow-up\'s own merge', () => {
  const R = { id: 'r', run_id: 'run', state: 'done', acceptance: { verdict: true }, depends_on: ['w'], results: { trigger: 'release', checks: [{ kind: 'verdict', executable: true, detail: { verdict: 'holds', findings: SHOULD } }] } };
  const plan = { integrate: 'on_hold', follow_up: 'plan' };
  const work = { id: 'w', run_id: 'run', state: 'done', policy: plan, review: { state: 'holds', review_id: 'r', follow_ups_left: 1 }, integration: { state: 'merged', passed: true } };
  assert.strictEqual(workFinished(work, plan), true, 'without the rows: merged is merged');
  assert.strictEqual(workFinished(work, plan, [work, R], 'run'), false, 'a follow-up is owed: the builder and the reviewer are still wanted');
  const fu = { id: 'f', run_id: 'run', state: 'done', policy_made: true, depends_on: ['w'], follows_up: { review_id: 'r', task_id: 'w', root: 'w' }, review: { state: 'holds' } };
  assert.strictEqual(workFinished(work, plan, [work, R, fu], 'run'), false, 'made and not merged');
  assert.strictEqual(workFinished(work, plan, [work, R, { ...fu, integration: { state: 'merged', passed: true } }], 'run'), true, 'merged: both can go');
  assert.strictEqual(workFinished(work, plan, [work, R, { ...fu, state: 'cancelled' }], 'run'), true, 'cancelled');
  assert.strictEqual(workFinished({ ...work, review: { ...work.review, follow_ups_left: 0 } }, plan, [work, R], 'run'), true, 'past max_follow_ups none is owed');
  assert.strictEqual(workFinished(work, { integrate: 'on_hold' }, [work, R], 'run'), true, 'a plan without follow_up owes none');
});
