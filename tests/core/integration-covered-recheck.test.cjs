'use strict';
// A task that lands inside another task's merge (a tree_of sharer, listed in the merge's `covers`) has its own acceptance
// commands run on the merged head, under its own id: a failure fails the merge, and a later merge runs them again.
require('../helpers/tmp.cjs');
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, guarded } = require('./worktree-helpers.cjs');
const slow = guarded(test);
const { openCore } = core('index.cjs');
const INTO = 'belay/integrate/test-run';

// Each command appends its tag to a counter file; with `needKeep` it fails when base/keep.txt is gone.
const cmd = (counter, tag, needKeep) => ({ argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(counter)}, ${JSON.stringify(tag)} + '\\n'); process.exit(${needKeep ? "require('fs').existsSync('base/keep.txt') ? 0 : 1" : '0'})`], timeout_ms: 20000 });
const ran = (counter) => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []);

slow('a sharer landed by another task\'s merge has its own check run on the merged head, and again on a later merge', async () => {
  const dir = sandbox();
  const counter = path.join(dir, 'counter.txt').split('\\').join('/');
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  const op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
  try {
    const repo = makeRepo(dir);
    await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const mk = async (spec, acceptance, extra = {}) => orch.task.create({ spec, acceptance: { commands: [acceptance] }, ...extra });
    // X removes base/keep.txt and is merged first.
    let x = await mk('x', cmd(counter, 'X', false));
    x = await op.task.worktreeCreate({ task_id: x.id, repo });
    fs.rmSync(path.join(x.worktree.path, 'base/keep.txt')); commit(x.worktree.path, 'x removes keep');
    assert.strictEqual((await orch.task.evaluate({ task_id: x.id })).state, 'done');
    assert.strictEqual((await orch.integration.merge({ task_ids: [x.id], into: INTO })).passed, true);
    // T in its own tree, S in T's tree. S's command needs base/keep.txt, which T's branch still has.
    let t = await mk('t', cmd(counter, 'T', false));
    t = await op.task.worktreeCreate({ task_id: t.id, repo });
    write(t.worktree.path, 't.txt', 't\n'); commit(t.worktree.path, 't');
    assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
    const s = await mk('s', cmd(counter, 'S', true), { tree_of: t.id, depends_on: [t.id] });
    write(t.worktree.path, 's.txt', 's\n'); commit(t.worktree.path, 's');
    assert.strictEqual((await orch.task.evaluate({ task_id: s.id })).state, 'done');
    fs.writeFileSync(counter, '');
    const r = await orch.integration.merge({ task_ids: [t.id], into: INTO });
    assert.ok(r.merged.find((m) => m.task_id === t.id).covers.includes(s.id), 'S landed inside T\'s merge');
    assert.deepStrictEqual(ran(counter).sort(), ['S', 'T', 'X'], 'S\'s own command ran on the merged head');
    const sc = r.checks.find((c) => c.task_ids.includes(s.id));
    assert.ok(sc, 'a check on the row names S');
    assert.deepStrictEqual(sc.task_ids, [s.id], 'the failure is attributed to S alone');
    assert.strictEqual(sc.passed, false);
    assert.strictEqual(r.passed, false, 'the merge does not read passed while S\'s command fails on its head');
    assert.strictEqual(r.state, 'evaluated');
    assert.ok(!r.task_ids.includes(s.id), 'the landed record is as before');
    // A later merge carries T with its `covers`, so S's command runs again on the new head.
    let y = await mk('y', cmd(counter, 'Y', false));
    y = await op.task.worktreeCreate({ task_id: y.id, repo });
    write(y.worktree.path, 'y.txt', 'y\n'); commit(y.worktree.path, 'y');
    assert.strictEqual((await orch.task.evaluate({ task_id: y.id })).state, 'done');
    fs.writeFileSync(counter, '');
    const r2 = await orch.integration.merge({ task_ids: [y.id], into: INTO });
    assert.ok(ran(counter).includes('S'), 'S ran again on the later head');
    assert.strictEqual(r2.passed, false);
    assert.strictEqual(r2.checks.find((c) => c.task_ids.includes(s.id)).passed, false);
  } finally { await op.close(); try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } }
});
