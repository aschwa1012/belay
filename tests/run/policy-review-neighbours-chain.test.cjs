'use strict';
require('../helpers/tmp.cjs');
// policy-review-neighbours-chain.test.cjs - the words a review carries for a neighbouring work, read at EVERY stage of that work's life from the rows the real core writes through
// the real plan executor: building, handed back, in review, refuted, fix building, fix built and awaiting its re-review, re-review pending, fix refuted and a second fix, holds,
// merged, follow-up building, built, in review, merged. The store gives a fix row the review state of its whole work, so these rows are not the ones a hand-written table would invent.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const NB = require('../../src/run/review-neighbours.cjs');

const test = guarded(nodeTest);
const BLOCK = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', title: 'broken' }] };
const HOLD_SF = { verdict: 'holds', summary: 'ok', findings: [{ severity: 'should-fix', clause: 'a', title: 'tidy' }] };
const HOLD = { verdict: 'holds', summary: 'ok', findings: [] };

async function hand(e, taskId, result, tree) {
  const l = M.leaseOf(e, taskId);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: taskId, worktree: tree, trigger: 'release' });
}

test('the neighbour line at every stage of a real work: building to merged, through two refuted fixes and a follow-up', async () => {
  const e = await M.env({ label: 'nb-chain' });
  const seen = [];
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1, max_fix_rounds: 3 });
    await e.worker('rv'); await e.worker('rva');
    const plan = { ...M.PLAN, review: { worker: 'rv' }, follow_up: 'plan' };
    const wa = await e.orch.task.create({ id: 'wa', spec: 'observer work', acceptance: M.PASS, policy: { ...M.PLAN, review: { worker: 'rva' } }, files_owned: ['a.txt'] });
    const nb = await e.orch.task.create({ id: 'nb', spec: 'neighbour work', acceptance: M.PASS, policy: plan, files_owned: ['n.txt'] });
    const ta = (await e.op.task.worktreeCreate({ task_id: wa.id, repo })).worktree.path;
    const tn = (await e.op.task.worktreeCreate({ task_id: nb.id, repo })).worktree.path;
    const ba = await e.worker('bld-a', ta);
    const la = (await e.orch.task.assign({ task_id: wa.id, worker_id: 'bld-a' })).new_lease;
    const bn = await e.worker('bld-n', tn);
    const ln = (await e.orch.task.assign({ task_id: nb.id, worker_id: 'bld-n' })).new_lease;
    // The line the observer's review would carry for nb, composed from the store's own rows, and the literal words it must read.
    const snap = async (label, words) => {
      const rows = await M.rowsOf(e);
      const line = NB.section(rows, rows.find((t) => t.id === 'wa')).split('\n').find((x) => x.startsWith('- nb')) || '(none)';
      seen.push(`${label}: ${line}`);
      assert.strictEqual(line, `- nb (${words}): "neighbour work"`, label);
    };
    const tick = async () => (await e.tick()).steps;
    const made = (steps, step, task) => {
      const s = steps.find((x) => x.step === step && x.task_id === task);
      assert.ok(s && s.outcome === 'done', `${step} ${task}: ${JSON.stringify(steps)}`);
      return s.row_ref.replace('task:', '');
    };
    const mend = (file) => { write(tn, file, 'x\n'); commit(tn, file); };

    await snap('assigned', 'building');
    write(tn, 'n.txt', 'n\n'); commit(tn, 'task nb');
    await bn.lease.release({ lease_id: ln.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await e.h.task.evaluate({ task_id: 'nb', trigger: 'release' });
    await snap('handed back, no review task yet', 'built, not reviewed yet');
    let st = await tick();
    const r1 = made(st, 'review', 'nb');
    await snap('review pending', 'in review');
    await hand(e, r1, BLOCK, tn);
    await snap('refuted, no fix yet', 'refuted, no fix yet');
    st = await tick();
    const f1 = made(st, 'fix', 'nb');
    await snap('fix 1 building', 'refuted, being fixed');
    mend('f1.txt');
    await hand(e, f1, { branch: 'b', head: 'f1' }, tn);
    await snap('fix 1 built, re-review not made', 'refuted, being fixed');
    st = await tick();
    const rr1 = made(st, 're_review', 'nb');
    await snap('fix 1 in re-review', 'refuted, being fixed');
    await hand(e, rr1, BLOCK, tn);
    await snap('fix 1 refuted, no second fix yet', 'refuted');
    st = await tick();
    const f2 = made(st, 'fix', 'nb');
    await snap('second fix building', 'refuted, being fixed');
    mend('f2.txt');
    await hand(e, f2, { branch: 'b', head: 'f2' }, tn);
    await snap('second fix built, re-review not made', 'refuted, being fixed');
    st = await tick();
    const rr2 = made(st, 're_review', 'nb');
    await snap('second fix in re-review', 'refuted, being fixed');
    await hand(e, rr2, HOLD_SF, tn);
    await snap('re-review holds, not merged', 'reviewed, not merged yet');
    st = await tick(); made(st, 'integrate', 'nb');
    await snap('merged, follow-up not made', 'merged');
    st = await tick();
    assert.ok(st.find((s) => s.step === 'follow_up' && s.outcome === 'done'), JSON.stringify(st));
    const fu = e.raw('SELECT id FROM task WHERE follows_up IS NOT NULL ORDER BY seq DESC LIMIT 1')[0].id;
    await snap('follow-up building', 'merged, follow-up under way');
    mend('fu.txt');
    await hand(e, fu, { branch: 'b', head: 'fu' }, tn);
    await snap('follow-up built, no review yet', 'merged, follow-up under way');

    // The executor makes the observer's real review now: the line it carries is the one composed from the rows.
    write(ta, 'a.txt', 'a\n'); commit(ta, 'task wa');
    await ba.lease.release({ lease_id: la.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await e.h.task.evaluate({ task_id: 'wa', trigger: 'release' });
    const before = await M.rowsOf(e);
    st = await tick();
    const waReview = made(st, 'review', 'wa');
    const real = (await M.rowOf(e, waReview)).spec;
    assert.ok(real.includes('\n- nb (merged, follow-up under way): "neighbour work"\n'), real);
    assert.strictEqual(real.slice(real.lastIndexOf(`\n\n${NB.HEADER}`)), NB.section(before, before.find((t) => t.id === 'wa')), 'the review carries exactly the composed section');
    const fuReview = made(st, 'review', fu);
    await snap('follow-up in review', 'merged, follow-up under way');
    await hand(e, fuReview, HOLD, tn);
    await hand(e, waReview, HOLD, ta);
    st = await tick();
    assert.ok(st.find((s) => s.step === 'integrate' && s.task_id === fu && s.outcome === 'done'), JSON.stringify(st));
    await snap('follow-up merged', 'merged');
    assert.strictEqual(seen.length, 17, seen.join('\n'));
  } finally {
    await e.close();
  }
});

// A neighbour and an observer, both real tasks through the real core; `snap` reads the neighbour's line from the rows the observer's review would be composed from.
async function twoWorks(label, attach, plan) {
  const e = await M.env({ label });
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, ...attach });
  await e.worker('rv'); await e.worker('rva');
  await e.orch.task.create({ id: 'wa', spec: 'observer work', acceptance: M.PASS, policy: { ...M.PLAN, review: { worker: 'rva' } }, files_owned: ['a.txt'] });
  await e.orch.task.create({ id: 'nb', spec: 'neighbour work', acceptance: M.PASS, policy: plan, files_owned: ['n.txt'] });
  const tn = (await e.op.task.worktreeCreate({ task_id: 'nb', repo })).worktree.path;
  const bn = await e.worker('bld-n', tn);
  const ln = (await e.orch.task.assign({ task_id: 'nb', worker_id: 'bld-n' })).new_lease;
  const s = { e, tn };
  s.snap = async (label2, words) => {
    const rows = await M.rowsOf(e);
    const line = NB.section(rows, rows.find((t) => t.id === 'wa')).split('\n').find((x) => x.startsWith('- nb')) || '(none)';
    assert.strictEqual(line, `- nb (${words}): "neighbour work"`, label2);
  };
  s.tick = async () => { const st = (await e.tick()).steps; await e.poll(); return st; };
  s.made = (steps, step, task) => {
    const x = steps.find((y) => y.step === step && y.task_id === task);
    assert.ok(x && x.outcome === 'done', `${step} ${task}: ${JSON.stringify(steps)}`);
    return x.row_ref.replace('task:', '');
  };
  s.build = async () => {
    write(tn, 'n.txt', 'n\n'); commit(tn, 'task nb');
    await bn.lease.release({ lease_id: ln.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    await e.h.task.evaluate({ task_id: 'nb', trigger: 'release' });
  };
  return s;
}

test('a neighbour halted at the fix cap (its fix refuted, no round left) reads "refuted", never "being fixed"', async () => {
  const s = await twoWorks('nb-cap', { max_fix_rounds: 1 }, { ...M.PLAN, review: { worker: 'rv' } });
  try {
    await s.build();
    let st = await s.tick();
    await hand(s.e, s.made(st, 'review', 'nb'), BLOCK, s.tn);
    await s.snap('refuted, no fix yet', 'refuted, no fix yet');
    st = await s.tick();
    const f1 = s.made(st, 'fix', 'nb');
    await s.snap('fix building', 'refuted, being fixed');
    write(s.tn, 'f1.txt', 'x\n'); commit(s.tn, 'f1');
    await hand(s.e, f1, { branch: 'b', head: 'f1' }, s.tn);
    await s.snap('fix built, no re-review yet', 'refuted, being fixed');
    st = await s.tick();
    const rr = s.made(st, 're_review', 'nb');
    await s.snap('re-review pending', 'refuted, being fixed');
    await hand(s.e, rr, BLOCK, s.tn);
    await s.tick();
    assert.ok((await M.halted(s.e)).has('nb'), 'the plan halted the work at the cap');
    await s.snap('halted at the cap', 'refuted');
  } finally { await s.e.close(); }
});

test('a merged neighbour a later review refuted reads "merged, later refuted", with ", being fixed" only while a fix is unfinished', async () => {
  const s = await twoWorks('nb-late', { max_fix_rounds: 2 }, { ...M.PLAN, review: { worker: 'rv' } });
  try {
    await s.build();
    let st = await s.tick();
    await hand(s.e, s.made(st, 'review', 'nb'), HOLD, s.tn);
    st = await s.tick(); s.made(st, 'integrate', 'nb');
    await s.snap('merged', 'merged');
    await s.e.worker('rv9');
    const mr = await s.e.orch.task.create({ id: 'nb-late', spec: 'late review of nb', acceptance: { verdict: true }, depends_on: ['nb'] });
    const a = await s.e.orch.task.assign({ task_id: mr.id, worker_id: 'rv9' });
    await (await s.e.worker('rv9')).lease.release({ lease_id: a.new_lease.id, reason: 'done', result: BLOCK });
    await s.e.h.task.evaluate({ task_id: mr.id, worktree: s.tn, trigger: 'release' });
    await s.snap('refuted after the merge, no fix made', 'merged, later refuted');
    st = await s.tick();
    const f1 = s.made(st, 'fix', 'nb');
    await s.snap('refuted after the merge, fix building', 'merged, later refuted, being fixed');
    write(s.tn, 'f1.txt', 'x\n'); commit(s.tn, 'f1');
    await hand(s.e, f1, { branch: 'b', head: 'f1' }, s.tn);
    await s.snap('fix built, no re-review yet', 'merged, later refuted, being fixed');
  } finally { await s.e.close(); }
});
