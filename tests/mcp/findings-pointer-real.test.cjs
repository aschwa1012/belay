'use strict';
require('../helpers/tmp.cjs');
// findings-pointer-real.test.cjs -- a fix whose spec leaves findings out names a call for the rest. The coder that receives the fix makes
// exactly that call through its own adapter (the real binary, over stdio) and reads the finding that was left out.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { launch } = require('./rpc.cjs');
const { env, RUN, PASS } = require('../run/policy-review-env.cjs');

const test = guarded(nodeTest);
const FAKE_CLAUDE = require('node:path').join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split('\\').join('/'); // the adapter below starts no session

test('the coder of a fix reads a finding its spec left out, by the call the spec names', async () => {
  const e = await env('findings-pointer');
  let a = null;
  try {
    const handBack = async (task, by, result) => {
      const w = await e.worker(by);
      const g = await e.orch.task.assign({ task_id: task.id, worker_id: by });
      await w.lease.release({ lease_id: g.new_lease.id, reason: 'done', result });
      return e.orch.task.evaluate({ task_id: task.id, worktree: e.dir });
    };
    const w = await e.orch.task.create({ spec: 'the work', acceptance: PASS });
    await handBack(w, 'coder', { branch: 'b' });
    const reviews = [];
    for (let i = 0; i < 2; i++) reviews.push(await e.orch.task.create({ spec: 'review it', depends_on: [w.id], acceptance: { verdict: true } }));
    for (const [i, r] of reviews.entries()) await handBack(r, `judge-${i}`, { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', note: `${'x'.repeat(2500)} end-${i}` }] });
    const fix = await e.orch.task.fixFromReview({ review_id: reviews[0].id });
    assert.ok(!fix.spec.includes('end-1'), 'the second finding is left out of the spec');
    const [, tool, ids] = /call (\w+) with task_ids (\[[^\]]*\])/.exec(fix.spec);

    await e.orch.task.assign({ task_id: fix.id, worker_id: 'coder' });
    a = launch({ role: 'worker', run: RUN, data: `${e.dir}/data`, workerId: 'coder', fake: false, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
    await a.initialize();
    const got = (await a.call(tool, { task_ids: JSON.parse(ids) })).structuredContent;
    assert.deepStrictEqual(got.tasks.map((t) => t.id), [reviews[1].id], 'only the review asked for, not every task of the store');
    assert.match(got.tasks[0].handoff.result.findings[0].note, /end-1$/);
  } finally {
    if (a) { await a.close(); a.kill(); }
    await e.close();
  }
});
