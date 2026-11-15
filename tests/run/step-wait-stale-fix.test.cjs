'use strict';
require('../helpers/tmp.cjs');
// step-wait-stale-fix.test.cjs — a waiting fix an orchestrator already merged (the step never retook it, so no ended step names it) must not answer a LATER integration's new
// failure: that failure needs a fix of its own. Real core, real git merges, real tree_occupied refusal, real merge check.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);

test('a fix merged by hand while its step waited does not answer the next integration\'s failure', async () => {
  const e = await M.env({ label: 'stale-fix', attach: { max_fix_rounds: 4 } });
  try {
    const repo = makeRepo(e.dir);
    const check = { argv: [process.execPath, '-e', "process.exit(require('node:fs').existsSync('fixed.txt') ? 0 : 1)"], timeout_ms: 20000 };
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    await e.orch.run.setMergeChecks({ merge_checks: [check] });
    const t = await e.orch.task.create({ spec: 'work', acceptance: M.PASS, policy: M.PLAN });
    const tree = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    await e.worker('builder', e.dir);
    write(tree, 'work.txt', 'work\n'); commit(tree, 'work');
    await M.handBack(e, 'builder', t, undefined, tree);
    await M.reviewed(e, t, 'work', 'holds');
    const x = e.exec();
    await x.tick();
    assert.ok((await e.h.integration.list({})).integrations.some((i) => i.state === 'evaluated' && i.passed === false), 'the first merge fails its check');
    await e.worker('blocker', tree); // a worker in the tree: the fix cannot be assigned
    const blocked = await x.tick();
    assert.ok(blocked.steps.some((s) => s.step === 'fix_checks' && s.outcome === 'skipped'));
    assert.match(M.stepsOf(e).find((s) => s.step === 'fix_checks').error, /^E_NOT_NOW:.*tree_occupied/);
    const [fix] = M.fixesOf(e, t.id);
    await e.orch.worker.write({ id: 'blocker', substrate: 'claude-code', state: 'stopped', pid: null, worktree: tree }); // the block clears, but the step is not retaken yet
    // before the retake the orchestrator assigns the fix, it is committed, evaluated, and merged green by hand
    await e.orch.task.assign({ task_id: fix.id, worker_id: 'builder' });
    write(tree, 'fixed.txt', 'fixed\n'); commit(tree, 'first fix by hand');
    let l = M.leaseOf(e, fix.id);
    await (await e.worker('builder')).lease.release({ lease_id: l.id, reason: 'done', result: { summary: 'first fix' } });
    assert.equal((await M.evaluate(e, fix.id, true)).state, 'done');
    assert.equal((await e.orch.integration.merge({ task_ids: [t.id, fix.id] })).passed, true);
    assert.equal(M.stepsOf(e).find((s) => s.step === 'fix_checks').outcome, 'skipped', 'the hand merge preceded the retake: no step names the fix');
    // the merged work is refuted later; its review fix F2 is done and reviewed; the next merge fails a new check
    await M.reviewed(e, t, 'later', 'refuted');
    let out = await x.tick();
    assert.ok(out.steps.some((s) => s.step === 'fix' && s.outcome === 'done'), JSON.stringify(out));
    const f2 = M.fixesOf(e, t.id).find((f) => f.id !== fix.id);
    assert.ok(f2, 'the review fix');
    write(tree, 'later.txt', 'later\n'); commit(tree, 'later review fix');
    l = M.leaseOf(e, f2.id);
    await (await e.worker('builder')).lease.release({ lease_id: l.id, reason: 'done', result: { summary: 'later fix' } });
    assert.equal((await M.evaluate(e, f2.id, true)).state, 'done');
    await M.reviewed(e, f2, 'later-fixed', 'holds', { judge: 'judge-later' });
    const check2 = { argv: [process.execPath, '-e', "process.exit(require('node:fs').existsSync('fixed2.txt') ? 0 : 1)"], timeout_ms: 20000 };
    await e.orch.run.setMergeChecks({ merge_checks: [check2], reason: 'new check for the later merge' });
    out = await x.tick();
    assert.ok(out.steps.some((s) => s.step === 'integrate'), JSON.stringify(out));
    await e.orch.worker.write({ id: 'blocker', substrate: 'claude-code', state: 'idle', pid: process.pid, worktree: tree }); // the tree is occupied again: the new fix is written but not assigned
    const before = M.fixesOf(e, t.id).length;
    out = await x.tick();
    assert.ok(!out.steps.find((s) => s.step === 'fix_checks' && s.row_ref === `task:${fix.id}`), 'a fix already merged for an earlier integration cannot answer the new failure');
    assert.ok(M.fixesOf(e, t.id).length > before, 'the new failure gets a fix of its own');
    // both merge fixes now sit unnamed (the merged old one, the waiting new one): each is a merge fix by its own origin, so the merged one is never sent to re-review
    const again = await x.tick();
    assert.ok(!again.steps.some((s) => s.step === 're_review'), JSON.stringify(again.steps));
  } finally { await e.close(); }
});
