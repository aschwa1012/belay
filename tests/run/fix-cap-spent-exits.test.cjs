'use strict';
require('../helpers/tmp.cjs');
// Refuted work whose fix cap is reached. With a declared hard cap spent the core refuses every fix task, so the words say that nothing in the run fixes it, before
// and after the plan amend that lifts the halt. With the soft limit reached, the amend lifts the halt, no fix step follows, and the line names the act that makes a fix.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');

const test = guarded(nodeTest);
const later = async () => { for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r)); };
async function blocked(e, id) {
  const run = (await e.h.run.get({})).run;
  const call = (m, a) => { const [ns, fn] = m.split('.'); return e.h[ns][fn](a || {}); };
  const f = await require('../../src/run/row-facts.cjs').facts({ call, runId: M.RUN, run });
  return f.blocked.get(id) || null;
}
const refused = (p, code) => assert.rejects(p, (x) => { assert.equal(x.code, code, x.message); return true; });
const liveE2 = (e, root) => e.watcher.active().some((x) => x.exception === 'E2' && x.task_id === root && !x.lifted);

test('hard cap spent: the halted line and the line after the amend both say no fix can be made, and the core refuses each way of making one', async () => {
  const e = await M.env({ label: 'cap-hard', attach: C.SEEDS['E2/done'].attach });
  try {
    const c = await C.SEEDS['E2/done'].run(e);
    await e.poll();
    const WORDS = 'lifted by plan amend; no fix can be made (hard cap spent): ask the user';
    const ws = [{ id: 'nobody', run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
    assert.deepEqual(SQ.haltedOf(e.watcher.snapshot(), ws, new Map()).map((h) => h.lift), [WORDS]);
    { // the stall wake carries the words whole, inside its cap, beside a task id of real length
      let t = 1000000; const seen = new Map(), snap = e.watcher.snapshot();
      const sw = require('../../src/run/stall-wake.cjs').createStallWatcher({ core: {}, runId: M.RUN, now: () => t, reminders: false });
      sw.poll(seen, snap, ws); t += 120000;
      const [out] = sw.poll(seen, snap, ws);
      assert.ok(out.text.includes(`${c.root} (E2, done); ${WORDS}.`), out.text);
      assert.ok(Buffer.byteLength(out.text) <= require('../../src/run/policy-wakes.cjs').WAKE_TEXT_MAX, `${Buffer.byteLength(out.text)} bytes`);
    }
    const b0 = await blocked(e, c.root);
    assert.equal(b0.code, 'halted');
    assert.ok(b0.text.includes(WORDS), b0.text);
    await refused(e.orch.task.fixFromReview({ review_id: c.review }), 'E_FIX_ROUNDS');
    await refused(e.orch.task.fixFromReview({ review_id: c.review, worker_id: (await M.rowOf(e, c.root)).handoff.by }), 'E_FIX_ROUNDS');
    await refused(e.orch.task.create({ spec: 'a repair by hand', acceptance: M.PASS, repairs: c.root, depends_on: [c.root] }), 'E_FIX_ROUNDS');
    await later();
    await e.orch.task.create({ id: c.root, amend: true, policy: M.PLAN });
    for (let i = 0; i < 2; i++) await e.tick();
    await e.poll();
    assert.equal(liveE2(e, c.root), false, 'the amend lifts the halt');
    assert.deepEqual(M.stepsOf(e), [], 'and no step follows');
    const b1 = await blocked(e, c.root);
    assert.match(b1.text, /no fix is coming: this run's fix_hard_cap \(0\) is spent, so the core refuses any fix task for it .*; nothing in this run fixes it: put the question to the user$/);
    assert.doesNotMatch(b1.text, /its builder fixes it first/);
    await refused(e.orch.task.fixFromReview({ review_id: c.review }), 'E_FIX_ROUNDS');
  } finally { await e.close(); }
});

test('soft limit reached: after the amend no fix step follows, and the line names fix_from_review with a worker, which makes and assigns the fix', async () => {
  const e = await M.env({ label: 'cap-soft', attach: C.SEEDS['E2/done-soft'].attach });
  try {
    const c = await C.SEEDS['E2/done-soft'].run(e);
    await e.poll();
    assert.doesNotMatch((await blocked(e, c.root)).text, /no fix can be made/);
    await later();
    await e.orch.task.create({ id: c.root, amend: true, policy: M.PLAN });
    for (let i = 0; i < 2; i++) await e.tick();
    await e.poll();
    assert.equal(liveE2(e, c.root), false);
    assert.equal(M.fixesOf(e, c.root).length, 0, 'no fix step follows the amend');
    const b = await blocked(e, c.root);
    assert.match(b.text, /no fix is coming \(the plan has no fix round left for it\): fix_from_review with a live worker_id makes one and assigns it/);
    const builder = (await M.rowOf(e, c.root)).handoff.by;
    const fix = await e.orch.task.fixFromReview({ review_id: c.review, worker_id: builder });
    assert.equal(M.leaseOf(e, fix.id).holder, builder);
  } finally { await e.close(); }
});
