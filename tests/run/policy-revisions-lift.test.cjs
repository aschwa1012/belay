'use strict';
require('../helpers/tmp.cjs');
// policy-revisions-lift.test.cjs -- a plan amend lifts an escalation halt whatever the size of the task history. The REAL core writes the rows and
// answers policy.revisions; the only seam is a `limit` handed to that real read, so a short history is cut off exactly as a long one is at 5000.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const GF = require('../../src/run/gate-facts.cjs');
const { env, tasksNow, RUN, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const FAIL = { commands: [{ argv: [process.execPath, '-e', 'process.exit(1)'], timeout_ms: 20000 }] };
const PLAN = { review: { worker: 'rv' }, ...REST };
// The core's own policy.revisions, with a limit on each call (as the core's 5000 is on a long history).
const limited = (e, limit) => ({ revisions: (a) => e.h.policy.revisions({ ...a, limit: a.limit || limit }) });

async function escalated(e) {
  const work = await e.orch.task.create({ spec: 'write a.txt', acceptance: FAIL, policy: PLAN });
  const w = await e.worker('builder-1');
  const a = await e.orch.task.assign({ task_id: work.id, worker_id: 'builder-1' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h', escalate: { kind: 'scope', reason: 'outside files_owned' } } });
  await e.h.task.evaluate({ task_id: work.id, worktree: e.dir, trigger: 'release' });
  return work;
}
const halt = async (e, policy) => {
  const tasks = await tasksNow(e);
  const exceptions = PW.derive({ runId: RUN, tasks, integrations: [], steps: (await e.h.policy.list({})).rows, failures: [], revisions: await PW.readRevisions(policy, RUN, tasks) });
  return exceptions.filter((x) => x.exception === 'escalation').map((x) => [x.task_id, !!x.lifted]);
};

test('a plan amend lifts the escalation halt, with the whole history read', async () => {
  const e = await env('rev-lift-full');
  try {
    const work = await escalated(e);
    await e.orch.task.create({ id: work.id, amend: true, policy: { ...PLAN, fix: 'builder', integrate: 'on_hold', re_review: 'refuter' } });
    assert.deepStrictEqual(await halt(e, e.h.policy), [[work.id, true]]);
  } finally { await e.close(); }
});

test('the same amend still lifts when the revisions read is cut off by the core (a history past its limit)', async () => {
  const e = await env('rev-lift-cut');
  try {
    const work = await escalated(e);
    await e.orch.task.create({ id: work.id, amend: true, policy: { ...PLAN, fix: 'builder', integrate: 'on_hold', re_review: 'refuter' } });
    const cut = await e.h.policy.revisions({ task_ids: [work.id], limit: 2 });
    assert.strictEqual(cut.truncated, true, 'the real core says the answer was cut off');
    assert.deepStrictEqual(await halt(e, limited(e, 2)), [[work.id, true]], 'a cut-off read must not leave the halt unliftable');
  } finally { await e.close(); }
});

test('and when every call is cut off, down to one task (far past the limit), the amend still lifts', async () => {
  const e = await env('rev-lift-far');
  try {
    const work = await escalated(e);
    await e.orch.task.create({ id: work.id, amend: true, policy: { ...PLAN, fix: 'builder', integrate: 'on_hold', re_review: 'refuter' } });
    assert.deepStrictEqual(await halt(e, limited(e, 1)), [[work.id, true]]);
  } finally { await e.close(); }
});

test('a read that fails outright is said so in the snapshot and in the wait reason of the halted task, not read as "not lifted" in silence', async () => {
  const e = await env('rev-lift-failed');
  try {
    const broken = { revisions: async () => { throw new Error('store unreachable'); } };
    const st = await PW.readRevisionsStatus(broken, RUN, await tasksNow(e));
    assert.deepStrictEqual([st.revisions, st.failed], [undefined, null], 'no task, nothing to read, no failure');
    // An open planned task halted by an exception row (as policy-pass-snapshot.test.cjs does): the gate reason says what it waits on.
    await e.orch.worker.write({ id: 'b2', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-b2', last_event_at: Date.now(), worktree: e.dir });
    const t = await e.orch.task.create({ spec: 'halted', acceptance: { commands: [] }, policy: { build: { worker: 'b2' }, ...REST } });
    e.orch.owner.engine.store.p("INSERT INTO policy_step(run_id, task_id, step, trigger_table, trigger_id, trigger_seq, outcome, error, at, finished_at) VALUES ('test-run', ?, 'build', 'task', ?, 0, 'exception', 'E_INTERNAL: failed', ?, ?)").run(t.id, t.id, Date.now(), Date.now());
    const tasks = await tasksNow(e);
    const st2 = await PW.readRevisionsStatus(broken, RUN, tasks);
    assert.ok(st2.failed.includes('store unreachable'));
    const light = { runId: RUN, run: (await e.h.run.get({})).run, tasks, integrations: [], steps: (await e.h.policy.list({})).rows, failures: [], now: Date.now() };
    const snap = await GF.extend(light, async () => { throw new Error('store unreachable'); });
    assert.ok(snap.revisionsFailed.includes('store unreachable'));
    const reason = GF.blockedBy(snap).get(t.id);
    assert.strictEqual(reason.code, 'halted');
    assert.ok(reason.text.includes('plan revisions could not be read (store unreachable)'), reason.text);
    const ok = GF.blockedBy(await GF.extend(light, async (name, a) => e.h.policy.revisions(a))).get(t.id);
    assert.doesNotMatch(ok.text, /could not be read/, 'a read that works adds nothing');
  } finally { await e.close(); }
});
