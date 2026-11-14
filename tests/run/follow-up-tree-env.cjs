'use strict';
// follow-up-tree-env.cjs -- shared setup for the one-follow-up-per-tree tests (not a *.test.cjs file, so the runner does not run it). The real core and git, the real executor;
// no process runs. A work held with a should-fix finding, a same-tree follow-up taken through its whole life by the plan's own steps, and the follow-up step's own call made
// directly under a claim (what the executor does after its claim), so the core's guard is tested without the plan's read in front of it.

const assert = require('node:assert');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const PLAN = { ...M.PLAN, review: { worker: 'rv2' }, follow_up: 'plan' }; // the plan's reviewer is rv2; the reviewer that raises the findings is rv
const should = (note) => [{ severity: 'should-fix', clause: 'a', note }];
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);
const fwd = (p) => String(p).split('\\').join('/');
const short = (s) => String(s).slice(-12);
const evalIn = (e, id, tree) => e.h.task.evaluate({ task_id: id, worktree: tree, trigger: 'release' });
const followUps = async (e) => (await M.rowsOf(e)).filter((t) => t.follows_up && t.state !== 'cancelled');
const reviewOf = async (e, id) => (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && (r.depends_on || []).includes(id) && r.state !== 'done');

// A work built by builder-1 in its own tree, judged and held by rv with one should-fix finding. `cap`: the run's max_follow_ups.
async function held(e, { cap = 4, label = 'a' } = {}) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: cap });
  await e.worker('rv2'); await e.worker('rv');
  const t = await e.orch.task.create({ spec: `write ${label}.txt`, acceptance: M.PASS, policy: PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, `${label}.txt`, 'a\n'); commit(wt, `task ${t.id}`);
  assert.strictEqual((await M.handBack(e, 'builder-1', t, undefined, wt)).state, 'done');
  const { review } = await M.reviewed(e, t, `r-${label}`, 'holds', { findings: should(`finding of ${label}`), judge: 'rv' });
  return { repo, t, wt, review };
}

// The builder hands a follow-up in (committing `file`), the plan sends it to its reviewer, the reviewer holds it, the plan merges it.
async function handIn(e, fuId, wt, file) {
  write(wt, file, `${file}\n`); commit(wt, file);
  const l = M.leaseOf(e, fuId);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: file } });
  assert.strictEqual((await evalIn(e, fuId, wt)).state, 'done');
}
// `step`: the plan step that makes the review; null when an earlier tick already made it (only the verdict is given).
async function review(e, fuId, verdict = 'holds', step = 'review') {
  if (step) assert.deepStrictEqual(names(await e.tick()).filter((s) => s[0] === step), [[step, 'done']], JSON.stringify(M.stepsOf(e)));
  const rv = await reviewOf(e, fuId);
  const l = M.leaseOf(e, rv.id);
  const findings = verdict === 'holds' ? [] : [{ severity: 'blocking', clause: 'x', note: 'wrong' }];
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { verdict, summary: verdict, findings } });
  await evalIn(e, rv.id, e.dir);
}
async function merge(e, id) {
  await e.tick();
  assert.strictEqual((await M.rowOf(e, id)).integration.state, 'merged', JSON.stringify(M.stepsOf(e)));
}

// The follow_up step's own call, made under a claim as the executor makes it: -> the core's answer, or the error it threw (the claim is finished either way).
async function direct(e, taskId, reviewId) {
  const { row } = await e.h.policy.claim({ claimant_pid: process.pid, step: 'follow_up', trigger: { table: 'task', id: reviewId, seq: 9000000 + e.raw('SELECT COUNT(*) AS n FROM policy_step')[0].n }, task_id: taskId });
  try {
    const made = await e.h.policyAs(row.seq).task.fixFromReview({ review_id: reviewId, follow_up: true, same_tree: true });
    await e.h.policy.finish({ seq: row.seq, outcome: 'done', row_ref: `task:${made.id}` });
    return { made };
  } catch (err) {
    await e.h.policy.finish({ seq: row.seq, outcome: 'skipped', error: `E_NOT_NOW: ${err.code}` });
    return { err };
  }
}

module.exports = { PLAN, should, names, fwd, short, evalIn, followUps, reviewOf, held, handIn, review, merge, direct, makeRepo, write, commit };
