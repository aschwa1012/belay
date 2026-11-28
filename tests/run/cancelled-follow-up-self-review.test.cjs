'use strict';
require('../helpers/tmp.cjs');
// cancelled-follow-up-self-review.test.cjs: a worker never judges its own work, and a merge carries every commit on its branch. A same-tree follow-up reassigned to worker
// `wa`, committed on and then CANCELLED leaves wa's commit on the work's branch; the fix of the work the plan later builds sits on top of it, so the merge of the fix carries it.
// wa may be asked to review the work (already merged, so its merge never carried the follow-up) but not the fix: the review is refused with the remedy, and wa's commit is not
// merged on wa's verdict. The real core, git and executor (policy-matrix-env.cjs); no process runs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const F = require('./follow-up-tree-env.cjs');
const { unitOf } = require('../../src/core/review-cover.cjs');

const test = guarded(nodeTest);
const INTO = 'belay/integrate/test-run';
const anc = (repo, a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: repo, encoding: 'utf8' }).status === 0;
const tryIt = async (p) => { try { return { ok: await p }; } catch (x) { return { err: x }; } };

// W (builder-1) built, held with a should-fix and merged; the plan makes its same-tree follow-up FU. -> { repo, w, wt, fu }.
async function scene(e) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
  await e.worker('rv2');
  const w = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: F.PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
  await e.worker('rv', wt); await e.worker('wa', wt);
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${w.id}`);
  await M.handBack(e, 'builder-1', w, undefined, wt);
  await M.reviewed(e, w, 'r1', 'holds', { findings: F.should('finding of a'), judge: 'rv' });
  await e.tick(); await e.tick();
  const [fu] = await F.followUps(e);
  assert.ok(fu, 'the plan made its follow-up');
  return { repo, w, wt, fu };
}
// builder-1 gives FU back, the orchestrator gives it to `who`, who commits on W's branch (`commits`), and FU is cancelled. -> the commit, or null.
async function reassignAndCancel(e, fu, wt, who, { commits = true } = {}) {
  await (await e.worker('builder-1')).lease.release({ lease_id: M.leaseOf(e, fu.id).id, reason: 'not mine' });
  if (who) await e.orch.task.assign({ task_id: fu.id, worker_id: who });
  let sha = null;
  if (commits) { write(wt, 'wa.txt', `by ${who}\n`); commit(wt, `task ${fu.id} by ${who}`); sha = git(wt, 'rev-parse', 'HEAD'); }
  await e.orch.task.cancel({ task_id: fu.id, reason: 'not wanted' });
  return sha;
}
// A review of W given to `who`, who refutes it; the plan makes the fix F and the builder builds it on the branch. -> F.
async function refuteAndFix(e, w, wt, who) {
  const r2 = await e.orch.task.create({ spec: 'second review of W', depends_on: [w.id], acceptance: { verdict: true } });
  const a = await e.orch.task.assign({ task_id: r2.id, worker_id: who });
  await (await e.worker(who)).lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { verdict: 'refuted', summary: 'W is wrong', findings: [{ severity: 'blocking', clause: 'a', note: 'a.txt is wrong' }] } });
  await F.evalIn(e, r2.id, e.dir);
  for (let i = 0; i < 2; i++) await e.tick();
  const fix = (await M.rowsOf(e)).find((t) => t.repairs === w.id);
  assert.ok(fix, `the plan made the fix: ${JSON.stringify(M.stepsOf(e).map((s) => [s.step, s.outcome]))}`);
  write(wt, 'a.txt', 'a fixed\n'); commit(wt, `task ${fix.id}`);
  const lf = M.leaseOf(e, fix.id);
  await (await e.worker(lf.holder)).lease.release({ lease_id: lf.id, reason: 'done', result: { branch: 'b', head: git(wt, 'rev-parse', 'HEAD') } });
  assert.strictEqual((await F.evalIn(e, fix.id, wt)).state, 'done');
  for (let i = 0; i < 2; i++) await e.tick();
  return fix;
}
// The exceptions that still halt work (not lifted), from the watcher's own snapshot.
const halts = async (e) => { await e.poll(); const sn = e.watcher.snapshot(); return require('../../src/run/policy-wakes.cjs').derive({ ...sn, failures: sn.failures || [] }).filter((x) => !x.lifted); };
const reReview = async (e, fix) => (await M.rowsOf(e)).find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(fix.id));

test('the leak, closed: wa wrote on a cancelled follow-up, refuted W, and the re-review of the fix is refused to wa; wa\'s commit does not merge on wa\'s verdict', async () => {
  const e = await M.env({ label: 'cfu-leak' });
  try {
    const { repo, w, wt, fu } = await scene(e);
    const sha = await reassignAndCancel(e, fu, wt, 'wa');
    const fix = await refuteAndFix(e, w, wt, 'wa'); // W's own review is still given to wa: W was merged before the follow-up existed
    const steps = M.stepsOf(e);
    const refused = steps.find((s) => s.step === 're_review' && s.outcome === 'exception');
    assert.ok(refused, `the re-review ended in an exception: ${JSON.stringify(steps.map((s) => [s.step, s.outcome, s.error && String(s.error).slice(0, 160)]))}`);
    assert.match(refused.error, /E_SELF_REVIEW/);
    assert.ok(refused.error.includes('wa') && refused.error.includes(fu.id), refused.error);
    assert.match(refused.error, /different worker|another worker|other worker/i, 'it names its remedy');
    const rr = await reReview(e, fix);
    assert.ok(!rr || !M.leaseOf(e, rr.id), 'wa was never given the re-review');
    // Loud, not quiet: the plan's step ended in an exception, the orchestrator is woken once with it (E8, the step's own failure naming the remedy), and the step is not retried in silence.
    const wakes = await e.poll();
    const e8 = wakes.filter((x) => x.exception === 'E8' && x.field === 're_review');
    assert.strictEqual(e8.length, 1, `the orchestrator is woken once for the refused re-review: ${JSON.stringify(wakes)}`);
    // The step's own row says both halves; the wake is cut to its cap in the middle and keeps only the tail (pinned by the other re-review wake tests).
    assert.match(refused.error, /so integrate after the review is given to a different worker$/, refused.error);
    assert.match(e8[0].text, /ifferent worker\. Halted\.$/, e8[0].text);
    assert.strictEqual(M.stepsOf(e).filter((s) => s.step === 're_review').length, 1, 'the step is not retried in silence');
    assert.strictEqual(anc(repo, sha, INTO), false, 'wa\'s commit is not on the integration branch');
    // The direct assignment is refused the same way, and the remedy works: another worker's review of the fix lets the work proceed.
    const mine = rr || await e.orch.task.create({ spec: 'review of the fix', depends_on: [fix.id], acceptance: { verdict: true } }); // the plan's own re-review, left unassigned, or one made by hand
    const no = await tryIt(e.orch.task.assign({ task_id: mine.id, worker_id: 'wa' }));
    assert.ok(no.err && no.err.code === 'E_SELF_REVIEW', JSON.stringify(no.err && no.err.code));
    const other = await e.orch.task.assign({ task_id: mine.id, worker_id: 'rv2' });
    await (await e.worker('rv2')).lease.release({ lease_id: other.new_lease.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    await F.evalIn(e, mine.id, e.dir);
    assert.strictEqual((await M.rowOf(e, fix.id)).review.state, 'holds', 'the fix is held by a worker that did not write on the branch');
    // The wake's words followed to the end: the review holds, then the orchestrator merges the fix with integrate. The plan does not take the halted step again, and the merge is
    // not refused: another worker's verdict covers wa's commit.
    for (let i = 0; i < 3; i++) await e.tick();
    assert.ok(!(await M.rowOf(e, fix.id)).integration || (await M.rowOf(e, fix.id)).integration.state !== 'merged', 'the plan does not merge by itself');
    const m = await e.orch.integration.merge({ task_ids: [fix.id] });
    assert.strictEqual(m.passed, true, JSON.stringify(m));
    assert.strictEqual((await M.rowOf(e, fix.id)).integration.state, 'merged');
    assert.strictEqual(anc(repo, sha, INTO), true, 'wa\'s commit rides a merge another worker\'s verdict covers');
    const after = [];
    for (let i = 0; i < 4; i++) { await e.tick(); after.push(...(await e.poll())); }
    // What the run stands at after that, observed: the refused step's exception is not lifted by a by-hand merge, and no further wake comes (a known gap, outside this change).
    assert.strictEqual((await halts(e)).length, 1, 'the exception of the refused step still stands');
    assert.deepStrictEqual(after, [], 'no further wake');
  } finally { await e.close(); }
});

test('honest work is not blocked: a cancelled follow-up nobody else held, or that left no commit of wa\'s, blocks nothing', async () => {
  const e = await M.env({ label: 'cfu-honest' });
  try {
    const { w, wt, fu } = await scene(e);
    await reassignAndCancel(e, fu, wt, null, { commits: false }); // builder-1 gives it back, nobody else holds it, it is cancelled with no commit
    const fix = await refuteAndFix(e, w, wt, 'wa'); // wa never wrote on the branch
    const steps = M.stepsOf(e);
    assert.ok(!steps.some((s) => s.outcome === 'exception'), JSON.stringify(steps.map((s) => [s.step, s.outcome, s.error])));
    const rr = await reReview(e, fix);
    assert.ok(rr, 'the plan made the re-review');
    assert.strictEqual(M.leaseOf(e, rr.id).holder, 'wa', 'wa, who never wrote on the branch, reviews the fix');
  } finally { await e.close(); }
});

test('the same commit through a second door: a sharer made after the cancel, whose plan names wa as its reviewer, is refused wa, and wa\'s commit does not merge on wa\'s verdict', async () => {
  const e = await M.env({ label: 'cfu-sharer' });
  try {
    const { repo, w, wt, fu } = await scene(e);
    const sha = await reassignAndCancel(e, fu, wt, 'wa');
    const s = await e.orch.task.create({ spec: 'side work', acceptance: M.PASS, tree_of: w.id, policy: { review: { worker: 'wa' }, integrate: 'on_hold' } });
    write(wt, 's.txt', 's\n'); commit(wt, `task ${s.id}`);
    await M.handBack(e, 'builder-1', s, { branch: 'b', head: git(wt, 'rev-parse', 'HEAD') }, wt);
    for (let i = 0; i < 3; i++) await e.tick();
    const steps = M.stepsOf(e);
    const refused = steps.find((x) => x.step === 'review' && x.task_id === s.id && x.outcome === 'exception');
    assert.ok(refused && /E_SELF_REVIEW/.test(refused.error), `the review of the sharer is refused to wa: ${JSON.stringify(steps.map((x) => [x.step, x.outcome, x.error && String(x.error).slice(0, 120)]))}`);
    assert.strictEqual(anc(repo, sha, INTO), false, 'wa\'s commit is not on the integration branch');
    assert.ok((await e.poll()).some((x) => x.exception === 'E8' && x.field === 'review'), 'and the orchestrator is told');
  } finally { await e.close(); }
});

test('a re-review already in flight when the follow-up is cancelled is not judged: wa\'s hold is not credited and nothing merges on it', async () => {
  const e = await M.env({ label: 'cfu-flight' });
  try {
    const { w, wt, fu } = await scene(e);
    await (await e.worker('builder-1')).lease.release({ lease_id: M.leaseOf(e, fu.id).id, reason: 'not mine' });
    const a = await e.orch.task.assign({ task_id: fu.id, worker_id: 'wa' });
    write(wt, 'wa.txt', 'by wa\n'); commit(wt, `task ${fu.id} by wa`);
    await (await e.worker('wa')).lease.release({ lease_id: a.new_lease.id, reason: 'not finished' }); // FU stays live and open
    const fix = await refuteAndFix(e, w, wt, 'wa');
    let rr = null, lr = null;
    for (let i = 0; i < 8 && !lr; i++) { await e.tick(); rr = await reReview(e, fix); lr = rr && M.leaseOf(e, rr.id); } // until the plan has given the re-review out
    assert.ok(lr && lr.holder === 'wa', `the re-review is given to wa while the follow-up stands: ${JSON.stringify(M.stepsOf(e).map((s) => [s.step, s.outcome, s.error && String(s.error).slice(0, 100)]))}`);
    await e.orch.task.cancel({ task_id: fu.id, reason: 'not wanted' });
    await (await e.worker('wa')).lease.release({ lease_id: lr.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    const ev = await tryIt(F.evalIn(e, rr.id, e.dir));
    assert.ok(ev.err || ev.ok.state !== 'done', 'wa\'s hold is not credited');
    const rrNow = (await M.rowsOf(e)).find((t) => t.id === rr.id);
    const check = ((rrNow.results && rrNow.results.checks) || []).find((c) => c.kind === 'verdict');
    assert.ok(check && check.executable === false && /cannot judge its own work/.test(check.detail.reason), 'the verdict check is not executable and says why');
    const fixRow = await M.rowOf(e, fix.id);
    assert.ok(!fixRow.integration || fixRow.integration.state !== 'merged', 'nothing merges on it');
  } finally { await e.close(); }
});

test('the rule is by lease, not by commit, on purpose: a holder of a cancelled follow-up that wrote nothing is refused the fix\'s review; a holder of another follow-up, or of nothing, is not', async () => {
  const e = await M.env({ label: 'cfu-lease' });
  try {
    const { repo, w, wt, fu } = await scene(e);
    const sha = await reassignAndCancel(e, fu, wt, 'wa', { commits: false }); // wa held the follow-up and wrote nothing
    assert.strictEqual(sha, null);
    const fix = await refuteAndFix(e, w, wt, 'rv2'); // rv2 never held anything on the branch
    const rr = await reReview(e, fix);
    assert.ok(rr, 'the plan made the re-review');
    assert.strictEqual(M.leaseOf(e, rr.id).holder, 'rv2', 'a worker that held nothing on the branch reviews the fix');
    // A second review of the fix, asked of wa: refused although wa wrote nothing (over-refusal by design), and the remedy works.
    const extra = await e.orch.task.create({ spec: 'one more review of the fix', depends_on: [fix.id], acceptance: { verdict: true } });
    const no = await tryIt(e.orch.task.assign({ task_id: extra.id, worker_id: 'wa' }));
    assert.ok(no.err && no.err.code === 'E_SELF_REVIEW', JSON.stringify(no.err && no.err.code));
    assert.match(no.err.message, /different worker|another worker|other worker/i);
    assert.ok((await tryIt(e.orch.task.assign({ task_id: extra.id, worker_id: 'rv' }))).ok, 'a different worker takes it');
    void repo;
  } finally { await e.close(); }
});

test('unitOf: a fix\'s unit counts the cancelled follow-up and its fix on the branch; the work\'s own, a live follow-up and another branch do not', () => {
  const br = (b) => ({ repo: 'R', branch: b });
  const T = (id, o = {}) => ({ id, state: 'done', worktree: br('b1'), ...o });
  const W = T('W'), FIX = T('FIX', { repairs: 'W' }), REV = T('REV', { acceptance: { verdict: true }, depends_on: ['FIX'] });
  const FU = (state, o = {}) => T('FU', { state, follows_up: { task_id: 'W', root: 'W' }, ...o });
  const FUFIX = T('FUFIX', { repairs: 'FU' });
  const other = T('OTHER', { worktree: br('b2'), follows_up: { task_id: 'X', root: 'X' }, state: 'cancelled' });
  const has = (rows, id, reviewed = 'FIX') => unitOf(rows, [reviewed]).has(id);
  assert.strictEqual(has([W, FIX, FU('cancelled'), FUFIX, REV], 'FU'), true, 'the cancelled follow-up');
  assert.strictEqual(has([W, FIX, FU('cancelled'), FUFIX, REV], 'FUFIX'), true, 'and its fix');
  assert.strictEqual(has([W, FIX, FU('cancelled'), FUFIX, REV], 'FU', 'W'), false, 'not the work\'s own unit: W merged before it existed');
  assert.strictEqual(has([W, FIX, FU('done'), FUFIX, REV], 'FU'), false, 'a follow-up that stands has its own review and merge');
  assert.strictEqual(has([W, FIX, FU('open'), REV], 'FU'), false);
  assert.strictEqual(has([W, FIX, FU('cancelled'), other, REV], 'OTHER'), false, 'another branch');
  const S = T('S', { tree_of: 'W' }), SFIX = T('SFIX', { repairs: 'S' }), FU2 = T('FU2', { state: 'cancelled', follows_up: { task_id: 'W', root: 'W' } });
  assert.strictEqual(has([W, S, FU2], 'FU2', 'S'), true, 'a sharer on the branch');
  assert.strictEqual(has([W, S, SFIX, FU2], 'FU2', 'SFIX'), true, 'a fix of the sharer');
  const FUB = T('FUB', { state: 'cancelled', follows_up: { task_id: 'W', root: 'W' } }), FU3 = T('FU3', { state: 'open', follows_up: { task_id: 'W', root: 'W' } });
  assert.strictEqual(has([W, FUB, FU3], 'FUB', 'FU3'), true, 'a later follow-up carries it too');
});
