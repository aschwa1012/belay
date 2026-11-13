'use strict';
require('../helpers/tmp.cjs');
// follow-up-one-per-tree.test.cjs -- through the real plan executor: no second follow-up enters a work's tree while anything on its branch can still merge, the step is retaken once the tree is
// clear, and the run reaches its done wake. (1) a tree shared by two works (tree_of); (2) an earlier follow-up refuted after its merge, its fix still unmerged; (3) a race: one pass stalled
// between its read and its write while another pass writes. The REAL core and git, the real executor; no process runs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');

const test = guarded(nodeTest);
const stepsOf = (e, step) => M.stepsOf(e).filter((s) => s.step === step);
const inTree = async (e, wt) => (await F.followUps(e)).filter((t) => t.worktree && F.fwd(t.worktree.path) === F.fwd(wt));
const doneNow = async (e) => doneOf({ runId: M.RUN, tasks: await M.rowsOf(e), integrations: (await e.h.integration.list({})).integrations, steps: (await e.h.policy.list({})).rows });
const gate = () => { let open; let hit; const door = new Promise((r) => { open = r; }); const reached = new Promise((r) => { hit = r; }); return { open, door, reached, hit }; };
// A harness view whose step cores stall the FIRST follow_up write (task.fixFromReview with follow_up: after the claim and the step's own re-read, before the row is written) until the gate opens.
function stallWrite(h, g) {
  let used = false;
  const copy = (o) => { const c = {}; for (const k of Object.keys(o)) c[k] = typeof o[k] === 'function' ? o[k].bind(o) : o[k]; return c; };
  const out = copy(h);
  out.policyAs = (seq) => {
    const core = h.policyAs(seq);
    const task = copy(core.task);
    task.fixFromReview = async (a) => { if (!used && a.follow_up) { used = true; g.hit(); await g.door; } return core.task.fixFromReview(a); };
    return new Proxy({}, { get: (_, k) => (k === 'task' ? task : core[k]) });
  };
  return out;
}

// Two works W and V in one tree (tree_of), both under the plan, both held with a should-fix finding and merged.
async function shared(e, cap = 4) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: cap });
  await e.worker('rv2'); await e.worker('rv');
  const w = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: F.PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${w.id}`);
  await M.handBack(e, 'builder-1', w, undefined, wt);
  const v = await e.orch.task.create({ spec: 'write v.txt', acceptance: M.PASS, policy: F.PLAN, tree_of: w.id });
  assert.strictEqual(F.fwd((await M.rowOf(e, v.id)).worktree.path), F.fwd(wt), 'one tree');
  write(wt, 'v.txt', 'v\n'); commit(wt, `task ${v.id}`);
  await M.handBack(e, 'builder-1', v, undefined, wt);
  const rw = (await M.reviewed(e, w, 'rw', 'holds', { findings: F.should('w finding'), judge: 'rv' })).review;
  const rv = (await M.reviewed(e, v, 'rvv', 'holds', { findings: F.should('v finding'), judge: 'rv' })).review;
  return { repo, w, v, wt, rw, rv };
}

test('a tree shared by two works holds one follow-up at a time; the other is made once it has merged, and the run is done', async () => {
  const e = await M.env({ label: 'one-per-tree-shared' });
  try {
    const s = await shared(e);
    for (let i = 0; i < 4; i++) await e.tick();
    const first = await inTree(e, s.wt);
    assert.strictEqual(first.length, 1, `one follow-up in the shared tree: ${JSON.stringify(first.map((t) => t.id))}`);
    const [f1] = first;
    assert.strictEqual(stepsOf(e, 'follow_up').filter((x) => x.outcome === 'exception').length, 0, 'no step ended in an exception');
    // built, in review, held: still no second one
    await F.handIn(e, f1.id, s.wt, 'f1.txt');
    await F.review(e, f1.id, 'holds'); // the pass makes its review; the reviewer holds it
    assert.strictEqual((await inTree(e, s.wt)).length, 1, 'held and not merged: still one');
    assert.deepStrictEqual(await doneNow(e), null, 'the run is not done');
    await F.merge(e, f1.id);
    for (let i = 0; i < 3; i++) await e.tick();
    const both = await inTree(e, s.wt);
    assert.strictEqual(both.length, 2, 'the other follow-up is made once the tree is clear');
    const f2 = both.find((t) => t.id !== f1.id);
    await F.handIn(e, f2.id, s.wt, 'f2.txt');
    await F.review(e, f2.id, 'holds', 'review');
    await F.merge(e, f2.id);
    for (let i = 0; i < 2; i++) await e.tick();
    const d = await doneNow(e);
    assert.ok(d, 'the run reaches its done wake');
    assert.strictEqual(d.summary.merged.follow_ups, 2);
  } finally { await e.close(); }
});

test('an earlier follow-up refuted after its merge: no new follow-up enters the tree while its fix is unmerged; it is made once the fix has merged', async () => {
  const e = await M.env({ label: 'one-per-tree-fix' });
  try {
    const h = await F.held(e, { cap: 3, label: 'p' });
    await e.tick(); await e.tick(); // the work merges; its follow-up F1
    const [f1] = await F.followUps(e);
    await F.handIn(e, f1.id, h.wt, 'f1.txt'); await F.review(e, f1.id, 'holds'); await F.merge(e, f1.id);
    await M.reviewed(e, await M.rowOf(e, f1.id), 'late', 'refuted', { judge: 'rv5' }); // a review made after the merge refutes F1
    await e.tick(); // the fix of F1, assigned to the builder
    const fix = (await M.rowsOf(e)).find((t) => t.repairs === f1.id);
    assert.ok(fix && fix.worktree.inherited_from, 'the fix works in the work\'s tree');
    await M.reviewed(e, h.t, 'r2', 'holds', { findings: F.should('second finding'), judge: 'rv3' }); // the work now owes a second follow-up
    await F.handIn(e, fix.id, h.wt, 'fx.txt'); // the fix is handed back and not yet re-reviewed
    for (let i = 0; i < 2; i++) await e.tick();
    assert.strictEqual((await F.followUps(e)).length, 1, 'no second follow-up while the fix is unmerged');
    assert.deepStrictEqual(stepsOf(e, 'follow_up').filter((x) => x.outcome !== 'done').map((x) => x.outcome), [], 'no step ended refused, skipped or in an exception');
    await F.review(e, fix.id, 'holds', null); // the two passes above made the fix's re-review
    // The plan has no merge step for a fix of work that already merged, so the fix's merge is the orchestrator's call; the follow-up waits for it.
    await e.tick();
    assert.strictEqual((await F.followUps(e)).length, 1, 'the fix is held and still unmerged: no second follow-up');
    await e.h.integration.merge({ task_ids: [fix.id] });
    assert.strictEqual((await M.rowOf(e, fix.id)).integration.state, 'merged');
    await e.tick();
    const fus = await F.followUps(e);
    assert.strictEqual(fus.length, 2, 'made once the tree is clear');
    const f2 = fus.find((t) => t.id !== f1.id);
    await F.handIn(e, f2.id, h.wt, 'f2.txt'); await F.review(e, f2.id, 'holds'); await F.merge(e, f2.id);
    for (let i = 0; i < 2; i++) await e.tick();
    assert.ok(await doneNow(e), 'the run reaches its done wake');
  } finally { await e.close(); }
});

test('the race: a pass stalled between its read and its write; another pass writes the shared tree\'s follow-up; exactly one row is written and the stalled step is retaken later', async () => {
  const e = await M.env({ label: 'one-per-tree-race' });
  try {
    const s = await shared(e);
    await e.tick(); // both works merge (integrate steps); neither follow-up is made in this pass
    assert.strictEqual((await F.followUps(e)).length, 0);
    const g = gate();
    const slow = e.exec({}, stallWrite(e.h, g));
    const stalled = slow.pass(); // the first due follow-up step: claimed, re-read, stalled before its write
    await g.reached;
    const claimed = stepsOf(e, 'follow_up').filter((x) => x.outcome === 'started');
    assert.strictEqual(claimed.length, 1, 'one step stalled on its write');
    const stalledFor = claimed[0].task_id;
    await e.tick(); // the other pass: the other work's follow-up is due and nothing has been written yet
    const written = await inTree(e, s.wt);
    assert.strictEqual(written.length, 1, 'the other pass wrote one follow-up');
    assert.notStrictEqual(written[0].follows_up.task_id, stalledFor, 'for the other work');
    g.open();
    await stalled;
    assert.strictEqual((await inTree(e, s.wt)).length, 1, 'the stalled write was refused: exactly one row');
    const skip = stepsOf(e, 'follow_up').find((x) => x.task_id === stalledFor);
    assert.strictEqual(skip.outcome, 'skipped', JSON.stringify(skip));
    assert.match(skip.error, /^E_NOT_NOW: the tree of \S+ is not clear \(task \S+ \(\w+, a follow-up\) works on branch/);
    // the step is retaken once the tree is clear
    const f1 = written[0];
    await F.handIn(e, f1.id, s.wt, 'f1.txt'); await F.review(e, f1.id, 'holds', 'review'); await F.merge(e, f1.id);
    for (let i = 0; i < 3; i++) await e.tick();
    const fus = await inTree(e, s.wt);
    assert.strictEqual(fus.length, 2, 'the stalled work\'s follow-up is made now');
    assert.ok(fus.some((t) => t.follows_up.task_id === stalledFor));
  } finally { await e.close(); }
});
