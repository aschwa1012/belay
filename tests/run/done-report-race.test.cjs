'use strict';
require('../helpers/tmp.cjs');
// done-report-race.test.cjs — the closing report is composed from three reads, which are not a snapshot. A task or a merge that lands between the status answer and those
// reads must not give a report that disagrees with the record beside it: the answer is the whole status and `no_closing_report` with the true reason. The interleaving is
// forced by a seam (the call wrapper writes the row just before the named read), never by timing.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const DRD = require('../../src/run/done-read.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const PLAN = { ...M.PLAN, follow_up: 'plan' };
const dones = (ws) => ws.filter((w) => w.event === 'policy_done');

async function built(e, repo, name) {
  const t = await e.orch.task.create({ spec: `${name}: writes ${name}.txt`, acceptance: M.PASS, policy: PLAN });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, `${name}.txt`, `${name}\n`); commit(wt, `task ${t.id}`);
  assert.strictEqual((await M.handBack(e, `build-${name}`, t, undefined, wt)).state, 'done');
  return t;
}

test('a task created between the status answer and the report\'s reads gives no report, and says the run moved on', async () => {
  const e = await M.env({ label: 'closing-race', attach: { max_follow_ups: 0 } });
  try {
    const repo = makeRepo(e.dir);
    const A = await built(e, repo, 'a'), B = await built(e, repo, 'b');
    await M.reviewed(e, A, 'a', 'holds', { judge: 'rv-a' });
    await M.reviewed(e, B, 'b', 'holds', { judge: 'rv-b' });
    for (let i = 0; i < 6 && !dones(e.wakes).length; i += 1) { await e.tick(); await e.poll(); }
    const answer = await e.orch.status.get({ run_id: M.RUN, done_full: true });
    assert.strictEqual(answer.last_done.current, true, 'current when status answered');
    const calm = await DRD.closingAnswer(answer, (m, a) => { const [ns, fn] = m.split('.'); return e.orch[ns][fn](a); }, { done_full: true });
    assert.strictEqual(calm.closing_report.works_total, 2, 'with nothing written between the reads there is a report that agrees with the record');
    let landed = null;
    const call = async (m, a) => {
      if (m === 'task.list' && !landed) landed = await e.orch.task.create({ spec: 'late: more work after done', acceptance: M.PASS, policy: PLAN });
      const [ns, fn] = m.split('.'); return e.orch[ns][fn](a);
    };
    const out = await DRD.closingAnswer(answer, call, { done_full: true });
    assert.ok(landed, 'the seam wrote the row');
    assert.ok(!('closing_report' in out), 'no report that disagrees with its record');
    assert.match(out.no_closing_report, /^the run moved on while the report was read/);
    assert.ok(out.last_done && out.run && out.workers, 'the whole status answers');
  } finally { await e.close(); }
});

test('the basis check: a report is returned only for the rows the record was built from, counted as the record counts them', () => {
  const rows = (n, i) => ({ all: Array.from({ length: n }, (_, k) => ({ id: `t${k}`, run_id: 'r' })).concat([{ id: 'x', run_id: 'other' }]), integrations: Array.from({ length: i }, (_, k) => ({ id: `i${k}`, run_id: 'r' })) });
  const answer = (b) => ({ run: { id: 'r' }, last_done: { current: true, ...(b ? { basis: b } : {}) } });
  const agrees = (r, a) => DRD.agrees(r, a);
  assert.strictEqual(agrees(rows(3, 1), answer({ tasks: 3, integrations: 1 })), true);
  assert.strictEqual(agrees(rows(4, 1), answer({ tasks: 3, integrations: 1 })), false, 'a task landed');
  assert.strictEqual(agrees(rows(3, 2), answer({ tasks: 3, integrations: 1 })), false, 'a merge landed');
  assert.strictEqual(agrees(rows(3, 0), answer({ tasks: 3 })), true, 'no integrations in the basis means none');
  assert.strictEqual(agrees(rows(3, 1), answer(null)), false, 'a record with no basis cannot be checked');
});
