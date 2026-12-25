'use strict';
// plan-merge-after-end.test.cjs — a run that is ended while the checks of the plan's merge run, and is carried on: the end cuts the check and then
// removes the integration worktree, and the next life's plan runs the check again by itself. The real core, git and executor; no model.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { waitFor } = require('../helpers/wait.cjs');
const M = require('./policy-matrix-env.cjs');
const MC = require('../../src/core/merge-cancel.cjs');

const test = guarded(nodeTest);

test('the check that the end of the run cut is run again by the plan, also when that end removed the merge\'s worktree', async () => {
  const e = await M.env({ label: 'end-then-continue' });
  try {
    const repo = makeRepo(e.dir), up = `${e.dir}/up`, go = `${e.dir}/go`;
    const slow = { argv: [process.execPath, '-e', `const fs = require('fs'); if (!fs.existsSync(${JSON.stringify(go)})) { fs.writeFileSync(${JSON.stringify(up)}, '1'); setTimeout(() => {}, 600000); }`], timeout_ms: 600000 };
    const launcher = await require('../../src/core/index.cjs').openCore({ dataDir: `${e.dir}/data`, caller: { role: 'operator', run_id: M.RUN, pid: process.pid }, embed: false });
    try { await launcher.run.attach({ adapter_pid: process.pid, project_dir: repo, merge_checks: [slow] }); } finally { await launcher.close(); }
    const t = await e.orch.task.create({ spec: 'w', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'w.txt', 'w\n');
    commit(wt, 'w');
    await M.handBack(e, 'build-w', t, undefined, wt);
    await M.reviewed(e, t, 'w', 'holds');
    const life1 = e.tick();
    await waitFor(() => fs.existsSync(up), { label: 'the merge check to run' });
    await MC.endAll(e.orch.owner).done;
    await life1;
    const cut = (await e.h.integration.list({})).integrations[0];
    assert.deepStrictEqual([cut.state, cut.passed, cut.checks.some((c) => c.cancelled)], ['evaluated', null, true]);
    await e.op.task.worktreeSweep({ run_id: M.RUN }); // the call the close of `belay run` makes (cli/run-trees.cjs): it writes the merge's row again
    const swept = (await e.h.integration.list({})).integrations[0];
    assert.ok(swept.removed_at && swept.seq > cut.seq, 'the end removed the tree and wrote the row again');
    delete e.orch.owner.mergesEnded; // the next life has an owner of its own
    fs.writeFileSync(go, '1');
    const life2 = await e.exec().tick();
    assert.deepStrictEqual(life2.steps.map((s) => [s.step, s.outcome]), [['rerun_merge', 'done']]);
    const rows = (await e.h.integration.list({})).integrations;
    assert.strictEqual(rows.find((r) => r.id !== cut.id).passed, true);
    assert.deepStrictEqual((await e.poll()).filter((w) => w.exception), [], 'nobody has to be woken for it');
  } finally { await e.close(); }
});
