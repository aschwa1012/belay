'use strict';
require('../helpers/tmp.cjs');
// step-wait-origin.test.cjs — a waiting fix answers a merge-side step only if it was made for that same failing integration (the task's `made_for`), however it was
// touched since: a fix F1 made for I1 (check A), left open, assigned, or handed back before or after a later integration I3 (check B on the same carried root) is not
// I3's fix; I3 gets a fix of its own and F1 is left as it is. Real core, real git merges, real checks.
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const M = require('./policy-matrix-env.cjs');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const test = guarded(nodeTest);
async function scenario(mode) {
  const e = await M.env({ label: 'rereview-time-' + mode, attach: { max_fix_rounds: 4 } });
  try {
    const repo = makeRepo(e.dir), flag = e.dir + '/condition.txt'; fs.writeFileSync(flag, 'green');
    const command = name => {
      const script = e.dir + '/check-' + name + '.cjs';
      fs.writeFileSync(script, `process.exit(require('node:fs').readFileSync(${JSON.stringify(flag)}, 'utf8') === '${name}' ? 1 : 0);`);
      return { argv: [process.execPath, script], timeout_ms: 20000 };
    };
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const x = e.exec();
    async function piece(name, acceptance, base) {
      const task = await e.orch.task.create({ spec: name, acceptance, policy: M.PLAN });
      const tree = (await e.op.task.worktreeCreate({ task_id: task.id, repo, ...(base ? { base } : {}) })).worktree.path;
      await e.worker('builder-' + name, e.dir);
      write(tree, name + '.txt', name + '\n'); commit(tree, name);
      await M.handBack(e, 'builder-' + name, task, undefined, tree);
      await M.reviewed(e, task, name, 'holds');
      return { task, tree };
    }
    const X = await piece('X', { commands: [command('A'), command('B')] });
    fs.writeFileSync(flag, 'A'); await x.tick(); // policy merge I1 fails A
    await e.worker('blocker', X.tree); await x.tick(); // F1 is written but tree-occupied
    const [F1] = M.fixesOf(e, X.task.id);
    assert.ok((await M.rowOf(e, F1.id)).spec.includes('check-A.cjs'));
    assert.ok(!(await M.rowOf(e, F1.id)).spec.includes('check-B.cjs'), 'F1 is instructed about A only');
    const clear = () => e.orch.worker.write({ id: 'blocker', substrate: 'claude-code', state: 'stopped', pid: null, worktree: X.tree });
    const assign = () => e.orch.task.assign({ task_id: F1.id, worker_id: 'builder-X' });
    async function hand() {
      fs.writeFileSync(flag, 'green'); // environment repair; no new branch commit required for a fix
      const l = M.leaseOf(e, F1.id);
      await (await e.worker('builder-X')).lease.release({ lease_id: l.id, reason: 'done', result: { summary: 'condition A cleared' } });
      assert.equal((await M.evaluate(e, F1.id, true)).state, 'done');
    }
    if (mode === 'before') { await clear(); await assign(); await hand(); }
    fs.writeFileSync(flag, 'green');
    const branch = 'belay/integrate/' + M.RUN;
    const Y = await piece('Y', M.PASS, branch);
    assert.equal((await e.orch.integration.merge({ task_ids: [Y.task.id] })).passed, true, 'a separate green merge supersedes I1 without taking F1');
    assert.notEqual((await M.rowOf(e, F1.id)).integration?.state, 'merged', 'F1 remains unmerged (old carried entry does not cover this later fix)');
    const Z = await piece('Z', M.PASS, branch);
    fs.writeFileSync(flag, 'B');
    await x.tick(); // Z's policy integration I3 carries X and now fails B
    const I3 = (await e.h.integration.list({})).integrations.filter(i => i.state === 'evaluated' && i.passed === false).at(-1);
    assert.ok(I3.checks.some(c => c.passed === false && c.argv.some(a => a.includes('check-B.cjs')) && c.task_ids.includes(X.task.id)), 'new failure B is on carried root X');
    if (mode !== 'before') await clear();
    if (mode === 'assigned' || mode === 'late') await assign();
    if (mode === 'late') await hand();
    const fixNow = await M.rowOf(e, F1.id);
    assert.notEqual(fixNow.integration?.state, 'merged');
    if (mode === 'before') assert.ok(fixNow.handoff.at < I3.written_at, 'hand-back is older than the new failed integration');
    if (mode === 'late') assert.ok(fixNow.handoff.at >= I3.written_at, 'hand-back is newer, but the fix originated at I1');
    let out = await x.tick();
    if (mode === 'assigned') { // the builder is busy with F1: the new step waits for it (it neither takes F1 nor writes a second fix on top of it), then goes on
      assert.match(M.stepsOf(e).filter((r) => r.step === 'fix_checks').pop().error, /^E_NOT_NOW: waiting for builder builder-X/);
      assert.equal(M.fixesOf(e, X.task.id).length, 1);
      await hand(); fs.writeFileSync(flag, 'B');
      out = await x.tick();
    }
    const reuse = out.steps.find(s => s.step === 'fix_checks' && s.row_ref === 'task:' + F1.id);
    assert.ok(!reuse, 'a later, different failure must not be answered by the fix of I1');
    const fixes = M.fixesOf(e, X.task.id);
    assert.equal(fixes.length, 2, 'the new failure gets a fix of its own');
    const F3 = (await M.rowOf(e, fixes.find((f) => f.id !== F1.id).id));
    assert.ok(F3.spec.includes('check-B.cjs'), 'and it names check B');
    assert.ok(!(await M.rowOf(e, F1.id)).state.match(/cancelled/), 'F1 is left as it is');
  } finally { await e.close(); }
}
test('completed unmerged fix handed back before new failed integration', async () => { await scenario('before'); });
test('old unmerged fix still open at new failed integration', async () => { await scenario('open'); });
test('old unmerged fix assigned at new step', async () => { await scenario('assigned'); });
test('old unmerged fix handed back after new failed integration', async () => { await scenario('late'); });
