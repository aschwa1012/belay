'use strict';
require('../helpers/tmp.cjs');
// spawn-lease-handed-back.test.cjs — a worker that hands its task back before the plan's step reads the lease has released it (the task reads
// `lease: null`, the lease is `last_lease`). The step still accepts the lease its spawn was granted. No process, no load: a fake core and a fake env.spawn.

const test = require('node:test');
const assert = require('node:assert');
const STEPS = require('../../src/run/policy-steps-run.cjs');

// A task that moves by the fake spawn: `after(task)` is its state when the step reads it once the spawn returned.
function fixture({ after, row }) {
  const task = { id: 't1', state: 'open', lease: null, worktree: { path: 'C:/x/wt' } };
  const env = {
    core: { task: { get: async () => ({ ...task }) }, run: { get: async () => ({ run: {} }) } },
    spawn: async () => { after(task); return row; },
  };
  return { env, task };
}
const lease = (id, holder) => ({ id, holder, holder_role: 'worker', granted_at: 1, released_at: 2 });
const handedBack = (id, holder, extra = {}) => (t) => { t.state = 'done'; t.lease = null; t.last_lease = lease(id, holder); Object.assign(t, extra); };
const build = (env) => STEPS.run({ step: 'build', task_id: 't1', build: { spawn: { agent_type: 'coder' } } }, env);
const review = (env) => STEPS.deliver({ task_id: 't0' }, env, { id: 't1' }, 'task:t1', { spawn: { agent_type: 'reviewer' }, tree: 'C:/x/wt', reviewer: null });

for (const [name, go] of [['build', build], ['deliver', review]]) {
  test(`${name}: a lease granted to the spawned worker and handed back before the check is accepted`, async () => {
    const { env } = fixture({ after: handedBack('L1', 'w1'), row: { id: 'w1', lease_id: 'L1' } });
    const r = await go(env);
    assert.strictEqual(r.outcome, 'done', JSON.stringify(r));
  });
  test(`${name}: a live lease of the spawned worker is accepted as before`, async () => {
    const { env } = fixture({ after: (t) => { t.lease = { id: 'L1', holder: 'w1' }; }, row: { id: 'w1', lease_id: 'L1' } });
    assert.strictEqual((await go(env)).outcome, 'done');
  });
  test(`${name}: a worker that never held the lease is an exception`, async () => {
    const { env } = fixture({ after: () => {}, row: { id: 'w1', lease_id: 'L1' } });
    const r = await go(env);
    assert.strictEqual(r.outcome, 'exception');
    assert.match(r.error, /holds no lease/);
  });
  test(`${name}: a released lease of another worker, or an older lease of the same worker, does not satisfy the check`, async () => {
    for (const after of [handedBack('L1', 'other'), handedBack('L0', 'w1')]) {
      const { env } = fixture({ after, row: { id: 'w1', lease_id: 'L1' } });
      assert.strictEqual((await go(env)).outcome, 'exception');
    }
  });
  test(`${name}: a spawn that names no lease cannot lean on last_lease`, async () => {
    const { env } = fixture({ after: handedBack('L1', 'w1'), row: { id: 'w1' } });
    assert.strictEqual((await go(env)).outcome, 'exception');
  });
}
