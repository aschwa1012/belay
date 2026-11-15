'use strict';
require('../helpers/tmp.cjs');
// policy-share-core.test.cjs — the `share` label on a plan's review step against the REAL core: the plan check (a label goes with a spawn), the figures task_create
// and its preview give (N tasks with one label are ONE reviewer; a label whose reviewer exists adds none), the per-task label in the preview and the reviewer it
// would use, and `status` saying which label a worker serves.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { env, stepRows, PASS } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const SPAWN = { agent_type: 'reviewer' };
const share = (label) => ({ review: { spawn: SPAWN, share: label } });
const item = (id, policy) => ({ id, spec: `piece ${id}`, acceptance: PASS, policy });

test('share goes with a spawn: a named worker, a named builder and a bad label are refused E_ARGS with the reason, before and after a create', async () => {
  const e = await env('share-refused');
  try {
    for (const [policy, re] of [
      [{ review: { worker: 'rv', share: 'api' } }, /share goes with a spawn: a named worker is shared by naming it/],
      [{ build: { worker: 'b1', share: 'api' } }, /share goes with a spawn: a named worker is shared by naming it/], // a build spawn takes a share label since the build share (tests/run/policy-share-builder.test.cjs); a named builder does not
      [{ review: { spawn: SPAWN, share: 'a b' } }, /share: share "a b" is not a valid id/],
      [{ review: { share: 'api' } }, /names exactly one of worker or spawn/],
    ]) {
      await assert.rejects(() => e.orch.task.create(item('x', policy)), (err) => err.code === 'E_ARGS' && re.test(err.message));
      const pre = await e.orch.task.create({ ...item('x', policy), preview: true });
      assert.strictEqual(pre.refused && pre.refused.code, 'E_ARGS', 'the preview raises the same refusal as data');
    }
    assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM task')[0].n, 0, 'nothing was written');
  } finally { await e.close(); }
});

test('the figures: N tasks with one label are ONE reviewer, a preview and the real create agree, and the preview names the label of each task', async () => {
  const e = await env('share-figures');
  try {
    const items = [item('a1', share('api')), item('a2', share('api')), item('a3', share('api')), item('b1', share('ui')), item('p', { review: { spawn: SPAWN } })];
    const pre = await e.orch.task.create({ tasks: items, preview: true });
    assert.deepStrictEqual(pre.agents.reviewers, 3, 'api, ui, and the task with no label');
    assert.deepStrictEqual(pre.tasks.map((t) => t.share || null), [
      { label: 'api', reviewer: null }, { label: 'api', reviewer: null }, { label: 'api', reviewer: null }, { label: 'ui', reviewer: null }, null,
    ]);
    assert.deepStrictEqual(pre.tasks.map((t) => t.plan), ['r:spawn(reviewer)~api', 'r:spawn(reviewer)~api', 'r:spawn(reviewer)~api', 'r:spawn(reviewer)~ui', 'r:spawn(reviewer)']);
    const real = await e.orch.task.create({ tasks: items });
    assert.deepStrictEqual(real.agents, pre.agents, 'the real create answers what the preview said');
    // A later call: the label's tasks already created count in pending_spawns once, and a new task of the label adds none.
    const more = await e.orch.task.create({ tasks: [item('a4', share('api')), item('c1', share('db'))] });
    assert.strictEqual(more.agents.reviewers, 1, 'db is new; a4 joins the api reviewer the earlier tasks will spawn');
    assert.deepStrictEqual(more.agents.pending_spawns.reviewers, 3, 'api and ui once each, and the one with no label');
  } finally { await e.close(); }
});

test('a label whose reviewer exists adds none, and the preview names it with its state; status says which label it serves', async () => {
  const e = await env('share-existing');
  try {
    await e.orch.task.create({ tasks: [item('a1', share('api')), item('a2', share('api'))] });
    const rv = await e.worker('rev-api');
    await e.orch.worker.write({ id: 'rev-api', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-rev', last_event_at: Date.now(), worktree: e.dir, agent_type: 'reviewer' });
    // The first review step's claim names the reviewer, as the executor writes it.
    const claim = await e.h.policy.claim({ claimant_pid: process.pid, step: 'review', trigger: { table: 'task', id: 'a1', seq: e.raw("SELECT MAX(seq) AS s FROM task WHERE id = 'a1'")[0].s }, task_id: 'a1', worker_id: 'rev-api', share: 'api' });
    const pre = await e.orch.task.create({ tasks: [item('a5', share('api')), item('d1', share('db'))], preview: true });
    assert.strictEqual(pre.agents.reviewers, 1, 'only db is new while the api reviewer is being spawned');
    assert.deepStrictEqual(pre.tasks.map((t) => t.share), [{ label: 'api', reviewer: 'rev-api' }, { label: 'db', reviewer: null }]);
    const named = pre.named_workers.find((w) => w.id === 'rev-api');
    assert.deepStrictEqual([named.found, named.role, named.share, named.state], [true, 'review', 'api', 'idle']);
    let st = await e.orch.status.get({});
    assert.strictEqual(st.workers.find((w) => w.id === 'rev-api').serves, 'api', 'a claim still started counts: the reviewer is being spawned');
    await e.h.policy.finish({ seq: claim.row.seq, outcome: 'done', row_ref: 'task:R-a1' }).catch(() => {});
    st = await e.orch.status.get({});
    assert.strictEqual(st.workers.find((w) => w.id === 'rev-api').serves, 'api');
    assert.strictEqual(stepRows(e).length, 1);
    void rv;
  } finally { await e.close(); }
});

test('removing the tree a shared reviewer lives in is refused, and the refusal says it is a label\'s reviewer', async () => {
  const { workDone, RUN } = require('./policy-review-env.cjs');
  const e = await env('share-home-tree');
  try {
    const { work, tree } = await workDone(e, share('api'));
    await e.orch.worker.write({ id: 'rev-api', run_id: RUN, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-rev', last_event_at: Date.now(), worktree: tree, agent_type: 'reviewer' });
    const claim = await e.h.policy.claim({ claimant_pid: process.pid, step: 'review', trigger: { table: 'task', id: work.id, seq: e.raw('SELECT MAX(seq) AS s FROM task WHERE id = ?', work.id)[0].s }, task_id: work.id, worker_id: 'rev-api', share: 'api' });
    await e.h.policy.finish({ seq: claim.row.seq, outcome: 'done', row_ref: 'task:R' }).catch(() => {});
    e.orch.owner.engine.store.p("UPDATE worker SET state = 'stopped' WHERE id = 'builder-1'").run(); // the builder is done; the reviewer is what lives there
    await assert.rejects(() => e.op.task.worktreeRemove({ task_id: work.id }), (err) => err.code === 'E_WORKER_LIVE' && /reviewer for share label api: stopping it ends that label's reviews/.test(err.message) && err.detail.share === 'api');
  } finally { await e.close(); }
});
