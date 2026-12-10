'use strict';
require('../helpers/tmp.cjs');
// follow-up-review-covers-branch.test.cjs -- a follow-up's merge carries every commit on its branch, so the worker that wrote any of them is
// refused the follow-up's review (review-cover.cjs unitOf). The real core and git and the real plan executor (policy-matrix-env.cjs); no process
// runs. Z is the plan's own flow and still merges; A to D are the four routes to self-review: a planless sharer, a cancelled sharer, a cancelled
// earlier follow-up, a hand fix of the work. Each ends with the review step's self-review exception naming the task, the orchestrator's wake
// carrying it, and the writer's commit not on the merged head.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');

const test = guarded(nodeTest);
const INTO = 'belay/integrate/test-run';
const anc = (repo, a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: repo, encoding: 'utf8' }).status === 0;

// W is built by builder-1 in its own tree; R ('rv') lives in W's tree (the plan spawns its reviewer there) and holds W with a should-fix finding.
async function scene(e, { followUp = true } = {}) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 4 });
  await e.worker('rv2');
  const w = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: F.PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
  await e.worker('rv', wt);
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${w.id}`);
  assert.strictEqual((await M.handBack(e, 'builder-1', w, undefined, wt)).state, 'done');
  await M.reviewed(e, w, 'r1', 'holds', { findings: F.should('finding of a'), judge: 'rv' });
  await e.tick(); // W merges
  if (followUp) await e.tick(); // the plan makes its same-tree follow-up for builder-1
  assert.strictEqual((await M.rowOf(e, w.id)).integration.state, 'merged');
  return { repo, w, wt };
}

// R commits work as task `id` in the tree; returns the commit.
async function rCommits(e, id, wt, file, { release = true } = {}) {
  const a = await e.orch.task.assign({ task_id: id, worker_id: 'rv' });
  write(wt, file, `${file} by rv\n`); commit(wt, `task ${id} by rv`);
  const sha = git(wt, 'rev-parse', 'HEAD');
  if (release) await (await e.worker('rv')).lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: sha } });
  return sha;
}

// The follow-up is handed in by builder-1, the plan makes its review, and R (the raiser) is offered it. -> the facts.
async function finish(e, repo, wt, fu, sha, { handedIn = false } = {}) {
  if (!handedIn) await F.handIn(e, fu.id, wt, `${fu.id.slice(-10)}.txt`);
  await e.tick();
  const rv = await F.reviewOf(e, fu.id);
  const lease = rv ? M.leaseOf(e, rv.id) : null;
  if (lease) {
    await (await e.worker(lease.holder)).lease.release({ lease_id: lease.id, reason: 'done', result: { verdict: 'holds', summary: 'read the diff from base', findings: [] } });
    await F.evalIn(e, rv.id, e.dir);
  }
  await e.tick();
  const row = await M.rowOf(e, fu.id);
  return {
    holder: lease ? lease.holder : null, review: rv, integration: row.integration || null,
    on_head: anc(repo, sha, INTO), steps: M.stepsOf(e), wakes: await e.poll(),
  };
}

// While builder-1 holds the follow-up, the tree has a work lease: R (whose folder is the tree) is refused any task there, naming builder-1.
async function refusedWhileHeld(e, taskId) {
  await assert.rejects(e.orch.task.assign({ task_id: taskId, worker_id: 'rv' }), (err) => {
    assert.strictEqual(err.code, 'E_PRECONDITION');
    assert.strictEqual(err.detail.tree_leased, true, JSON.stringify(err.detail));
    assert.strictEqual(err.detail.holder, 'builder-1');
    return true;
  });
}

// The refusal: R was never given the review, the follow-up did not merge, R's commit is not on the merged head, the review step's exception names
// the task R wrote and the remedy, and the orchestrator was woken with it.
function refused(f, sTask, hand = false) {
  assert.strictEqual(f.holder, null, 'the review was not given to the worker that wrote on the branch');
  assert.ok(!f.integration || f.integration.state !== 'merged', `the follow-up did not merge: ${JSON.stringify(f.integration)}`);
  assert.strictEqual(f.on_head, false, 'the writer\'s commit is not on the merged head');
  const step = f.steps.find((s) => s.step === 'review' && s.outcome === 'exception');
  assert.ok(step, `a review step ended in an exception: ${JSON.stringify(f.steps.map((s) => `${s.step}:${s.outcome}`))}`);
  assert.match(step.error, /E_SELF_REVIEW/);
  assert.ok(step.error.includes('rv'), step.error);
  assert.ok(step.error.includes(sTask), `the exception names the task: ${step.error}`);
  assert.match(step.error, /different worker|another worker|other worker/i, 'it names its remedy');
  // The review step's failure is one wake. A hand fix nobody reviewed (case D) is a second, true fact of its own: the fix has no review, one E1 naming it.
  const e8 = f.wakes.filter((w) => w.exception === 'E8'), rest = f.wakes.filter((w) => w.exception !== 'E8');
  assert.strictEqual(e8.length, 1, `the orchestrator is woken once for the refused review: ${JSON.stringify(f.wakes)}`);
  if (hand) {
    assert.strictEqual(rest.length, 1, `and once for the fix nobody reviewed: ${JSON.stringify(f.wakes)}`);
    assert.strictEqual(rest[0].exception, 'E1'); assert.strictEqual(rest[0].field, 're_review');
    assert.ok(rest[0].text.includes(sTask) && /Unreviewed fix/.test(rest[0].text), rest[0].text);
  } else assert.deepStrictEqual(rest, [], `nothing else wakes it: ${JSON.stringify(rest)}`);
  // The wake carries the step's failure in 221 bytes (the task named by the step row above); its remedy survives the cut.
  assert.strictEqual(e8[0].field, 'review');
  // The wake names the reviewer and the way out: another reviewer is the orchestrator's to spawn or assign.
  assert.match(e8[0].text, /reviewer \S+ cannot judge its own work; spawn or assign another reviewer\. Halted\.$/);
  assert.ok(Buffer.byteLength(e8[0].text) <= 221, `${Buffer.byteLength(e8[0].text)} bytes`);
}

test('Z: the plan\'s own flow, nothing else written in the tree by the raiser: R reviews the follow-up and it merges unchanged', async () => {
  const e = await M.env({ label: 'fu-cover-z' });
  try {
    const { repo, wt } = await scene(e);
    const [fu] = await F.followUps(e);
    const f = await finish(e, repo, wt, fu, git(wt, 'rev-parse', 'HEAD'));
    assert.strictEqual(f.holder, 'rv');
    assert.strictEqual(f.integration.state, 'merged');
    assert.ok(!f.steps.some((s) => s.outcome === 'exception'), JSON.stringify(f.steps));
  } finally { await e.close(); }
});

test('A: a planless sharer built by R after the follow-up is made: R is refused the follow-up\'s review', async () => {
  const e = await M.env({ label: 'fu-cover-a' });
  try {
    const { repo, w, wt } = await scene(e);
    const [fu] = await F.followUps(e);
    const s = await e.orch.task.create({ spec: 'side work in the follow-up tree', acceptance: M.PASS, tree_of: w.id });
    await refusedWhileHeld(e, s.id); // builder-1 holds the follow-up's tree: R is not given the sharer there
    await F.handIn(e, fu.id, wt, `${fu.id.slice(-10)}.txt`); // builder-1 hands the follow-up in first, so its lease is released
    const sha = await rCommits(e, s.id, wt, 's.txt');
    assert.strictEqual((await F.evalIn(e, s.id, wt)).state, 'done');
    refused(await finish(e, repo, wt, fu, sha, { handedIn: true }), s.id);
  } finally { await e.close(); }
});

test('A2: the follow-up is handed in and the review goes to R first; R then builds a sharer while holding the review (a review lease does not block): R\'s verdict does not merge it', async () => {
  const e = await M.env({ label: 'fu-cover-a2' });
  try {
    const { repo, w, wt } = await scene(e);
    const [fu] = await F.followUps(e);
    await F.handIn(e, fu.id, wt, `${fu.id.slice(-10)}.txt`);
    await e.tick();
    const rv = await F.reviewOf(e, fu.id);
    const rl = M.leaseOf(e, rv.id);
    assert.strictEqual(rl.holder, 'rv', 'R took the review first');
    const s = await e.orch.task.create({ spec: 'side work in the follow-up tree', acceptance: M.PASS, tree_of: w.id });
    const sha = await rCommits(e, s.id, wt, 's.txt');
    assert.strictEqual((await F.evalIn(e, s.id, wt)).state, 'done');
    await (await e.worker('rv')).lease.release({ lease_id: rl.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
    await F.evalIn(e, rv.id, e.dir);
    await e.tick(); await e.tick();
    const row = await M.rowOf(e, fu.id);
    assert.ok(!row.integration || row.integration.state !== 'merged', `the follow-up did not merge on R's verdict: ${JSON.stringify(row.integration)}`);
    assert.strictEqual(anc(repo, sha, INTO), false, 'the writer\'s commit is not on the merged head');
    const reask = M.stepsOf(e).find((x) => x.step === 'reask' && x.outcome === 'exception');
    assert.ok(reask, `the re-ask ended in an exception: ${JSON.stringify(M.stepsOf(e).map((x) => `${x.step}:${x.outcome}`))}`);
    assert.match(reask.error, /E_SELF_REVIEW/);
  } finally { await e.close(); }
});

test('B: a sharer under a plan, built by R and cancelled before the follow-up exists: the follow-up is built on its commit and R is refused', async () => {
  const e = await M.env({ label: 'fu-cover-b' });
  try {
    const { repo, w, wt } = await scene(e, { followUp: false });
    const s = await e.orch.task.create({ spec: 'side work in the follow-up tree', acceptance: M.PASS, tree_of: w.id, policy: F.PLAN });
    const sha = await rCommits(e, s.id, wt, 's.txt', { release: false });
    await e.orch.task.cancel({ task_id: s.id, reason: 'not needed after all' });
    for (let i = 0; i < 2; i++) await e.tick();
    const [fu] = await F.followUps(e);
    assert.ok(fu, `the follow-up is made on top of the cancelled sharer's commit: ${JSON.stringify(M.stepsOf(e).slice(-4))}`);
    assert.strictEqual(M.leaseOf(e, fu.id).holder, 'builder-1');
    refused(await finish(e, repo, wt, fu, sha), s.id);
  } finally { await e.close(); }
});

test('C: an earlier follow-up reassigned to R, committed and cancelled; the second follow-up is built on its commits: R is refused', async () => {
  const e = await M.env({ label: 'fu-cover-c' });
  try {
    const { repo, w, wt } = await scene(e);
    const [fu1] = await F.followUps(e);
    const sha = await rCommits(e, fu1.id, wt, 'fu1.txt', { release: false });
    await e.orch.task.cancel({ task_id: fu1.id, reason: 'drop it' });
    await M.reviewed(e, w, 'r2', 'holds', { findings: F.should('second finding'), judge: 'rv' }); // R may review W again: FU1 is outside W's unit
    for (let i = 0; i < 2; i++) await e.tick();
    const fu2 = (await F.followUps(e)).find((t) => t.id !== fu1.id);
    assert.ok(fu2, `the second follow-up is made on top of the first one's commits: ${JSON.stringify(M.stepsOf(e).slice(-4))}`);
    refused(await finish(e, repo, wt, fu2, sha), fu1.id);
  } finally { await e.close(); }
});

test('D: a hand fix of the merged work (repairs W, tree_of W, no plan) written by R: R is refused the follow-up\'s review', async () => {
  const e = await M.env({ label: 'fu-cover-d' });
  try {
    const { repo, w, wt } = await scene(e);
    const [fu] = await F.followUps(e);
    const x = await e.orch.task.create({ spec: 'touch up a.txt', acceptance: M.PASS, repairs: w.id, tree_of: w.id });
    await refusedWhileHeld(e, x.id);
    await F.handIn(e, fu.id, wt, `${fu.id.slice(-10)}.txt`);
    const sha = await rCommits(e, x.id, wt, 'x.txt');
    assert.strictEqual((await F.evalIn(e, x.id, wt)).state, 'done');
    refused(await finish(e, repo, wt, fu, sha, { handedIn: true }), x.id, true);
  } finally { await e.close(); }
});
