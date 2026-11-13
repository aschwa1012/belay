'use strict';
require('../helpers/tmp.cjs');
// review-neighbours-real.test.cjs — what a REVIEWER reads through its own tools. The review of a work is made by the real plan executor over the real core;
// the reviewer's worker-role adapter (the real binary, over stdio) then lists its task, and the spec it reads carries the neighbouring tasks (run/review-neighbours.cjs).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo } = require('../core/worktree-helpers.cjs');
const { launch } = require('./rpc.cjs');
const NB = require('../../src/run/review-neighbours.cjs');
const { env, workDone, RUN, REST, PASS } = require('../run/policy-review-env.cjs');

const test = guarded(nodeTest);
const FAKE_CLAUDE = require('node:path').join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split('\\').join('/'); // the adapter below starts no session: if it launched anything, it would be this stand-in

test('the reviewer reads, in its own task listing, the neighbours of the work it judges, as quoted data followed by one instruction', async () => {
  const e = await env('neighbours-adapter');
  let a = null;
  try {
    const repo = makeRepo(e.dir);
    const A = await workDone(e, { review: { worker: 'rv-a' }, ...REST }, { label: 'add --json to every command', repo, create: { files_owned: ['src/cli/args.cjs'] } });
    await e.worker('rv-a');
    const other = await e.orch.task.create({ spec: 'write per-command help', acceptance: PASS, files_owned: ['src/cli/args.cjs', 'src/cli/help.cjs'] });
    const wt = (await e.op.task.worktreeCreate({ task_id: other.id, repo })).worktree;
    await e.worker('bld-b', wt.path);
    await e.orch.task.assign({ task_id: other.id, worker_id: 'bld-b' });
    const out = await e.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['review', 'done']]);
    const reviewId = out.steps[0].row_ref.replace('task:', '');
    a = launch({ role: 'worker', run: RUN, data: `${e.dir}/data`, workerId: 'rv-a', fake: false, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
    await a.initialize();
    const listed = (await a.call('task_list', { states: ['assigned'] })).structuredContent;
    const row = (listed.tasks || []).find((t) => t.id === reviewId);
    assert.ok(row, `the reviewer lists its review ${reviewId}`);
    assert.ok(row.spec.includes(`- ${other.id} (building; shares src/cli/args.cjs): "write per-command help"`), row.spec);
    assert.ok(row.spec.endsWith(NB.ASK), 'the instruction closes the text');
    assert.ok(row.spec.indexOf(A.work.spec) > 0 && row.spec.indexOf(A.work.spec) < row.spec.indexOf(NB.HEADER), 'the work\'s own spec comes first');
  } finally {
    if (a) { await a.close(); a.kill(); }
    await e.close();
  }
});
