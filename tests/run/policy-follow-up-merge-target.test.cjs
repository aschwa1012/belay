'use strict';
require('../helpers/tmp.cjs');
// policy-follow-up-merge-target.test.cjs — a same-tree follow-up is never part of its work's merge target. A hand merge of the work takes exactly the commit the
// work was judged on, even after the follow-up was done and refuted; the follow-up is never "merged via" its work; a plan that merges nothing names no builder
// for its follow-up, which is then made in a tree of its own. The REAL core and git, the real executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const FUP = require('../../src/run/policy-follow-up.cjs');

const test = guarded(nodeTest);
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }];
const BRANCH = `belay/integrate/${M.RUN}`;
const lastStep = (e, step) => e.raw('SELECT * FROM policy_step WHERE step = ? ORDER BY seq DESC LIMIT 1', step)[0];

test('a hand merge of the work takes exactly its judged commit: a refuted same-tree follow-up never reaches a branch and is never merged via its work', async () => {
  const e = await M.env({ label: 'fu-target-handmerge', attach: { max_fix_rounds: 0 } });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: { ...M.PLAN, follow_up: 'plan' } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'builder-1', t, undefined, wt)).state, 'done');
    const judged = git(wt, 'rev-parse', 'HEAD');
    await M.reviewed(e, t, 'r', 'holds', { findings: SHOULD, judge: 'rv' });
    await e.tick(); await e.tick(); // the work merges, then the follow-up is made
    const fuId = lastStep(e, 'follow_up').row_ref.slice(5);
    write(wt, 'fu.txt', 'refuted change\n'); commit(wt, 'follow-up work');
    await (await e.worker('builder-1')).lease.release({ lease_id: M.leaseOf(e, fuId).id, reason: 'done', result: { branch: 'b', head: 'f' } });
    await e.h.task.evaluate({ task_id: fuId, worktree: wt, trigger: 'release' });
    await e.tick();
    const rvT = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fuId));
    await (await e.worker('rv')).lease.release({ lease_id: M.leaseOf(e, rvT.id).id, reason: 'done', result: { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'fu.txt is wrong' }] } });
    await e.h.task.evaluate({ task_id: rvT.id, worktree: e.dir, trigger: 'release' });
    assert.strictEqual((await M.rowOf(e, fuId)).review.state, 'refuted');
    const E = e.orch.owner.engine;
    const targets = await require('../../src/core/integration-policy.cjs').targetsOf(E, [require('../../src/core/rows.cjs').current(E.store, 'task', t.id)], repo);
    assert.strictEqual(targets.get(t.id).sha, judged, 'the work\'s target is its judged commit, whatever the branch holds past it');
    for (const into of [BRANCH, 'belay/integrate/other']) {
      try {
        const m = await e.orch.integration.merge({ task_ids: [t.id], ...(into === BRANCH ? {} : { into }) });
        for (const x of m.merged || []) { assert.strictEqual(x.judged_by, t.id); assert.ok(!(x.covers || []).includes(fuId), `${into} covers the follow-up`); }
      } catch (x) { assert.ok(/E_PRECONDITION|E_CONFLICT/.test(x.code), x.code); }
      let files = []; try { files = git(repo, 'ls-tree', '-r', '--name-only', into).split('\n'); } catch { /* no such branch */ }
      assert.ok(!files.includes('fu.txt'), `fu.txt reached ${into}`);
    }
    const fu = await M.rowOf(e, fuId);
    assert.ok(!(fu.integration && fu.integration.via), 'the follow-up is never merged via its work');
    assert.notStrictEqual(fu.integration && fu.integration.state, 'merged');
  } finally { await e.close(); }
});

test('a plan that merges nothing names no builder for the follow-up: it is made in a tree of its own, so the work\'s branch never carries it', () => {
  const R = { id: 'r', run_id: 'run', state: 'done', acceptance: { verdict: true }, depends_on: ['w'], handoff: { by: 'rv' }, results: { trigger: 'release', checks: [{ kind: 'verdict', executable: true, detail: { verdict: 'holds', findings: SHOULD } }] } };
  const go = (plan) => {
    const w = { id: 'w', run_id: 'run', state: 'done', policy: plan, handoff: { by: 'b1' }, review: { state: 'holds', review_id: 'r', follow_ups_left: 1 }, integration: { state: 'merged', passed: true } };
    return FUP.due(w, plan, 1, { runId: 'run', byId: new Map([['w', w], ['r', R]]), all: [w, R] });
  };
  assert.strictEqual(go({ integrate: 'on_hold', follow_up: 'plan' }).worker, 'b1');
  const none = go({ follow_up: 'plan' });
  assert.ok(none && none.worker === null, JSON.stringify(none));
});

test('a second follow-up in the tree waits for the first one\'s merge, starts at the commit that merge took, and a follow-up\'s merge never takes its sibling\'s commits', async () => {
  const e = await M.env({ label: 'fu-target-sibling' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 2 });
    await e.worker('rv'); await e.worker('rv3');
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: M.PASS, policy: { ...M.PLAN, follow_up: 'plan' } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'builder-1', t, undefined, wt)).state, 'done');
    const workSha = git(wt, 'rev-parse', 'HEAD');
    await M.reviewed(e, t, 'r', 'holds', { findings: SHOULD, judge: 'rv' });
    await e.tick(); await e.tick(); // the work merges, then FU1 is made
    const fu1 = lastStep(e, 'follow_up').row_ref.slice(5);
    const handBackFu = async (id, file) => {
      write(wt, file, `${file}\n`); commit(wt, `work ${file}`);
      await (await e.worker('builder-1')).lease.release({ lease_id: M.leaseOf(e, id).id, reason: 'done', result: { branch: 'b', head: 'f' } });
      assert.strictEqual((await e.h.task.evaluate({ task_id: id, worktree: wt, trigger: 'release' })).state, 'done');
      return git(wt, 'rev-parse', 'HEAD');
    };
    const sha1 = await handBackFu(fu1, 'fu1.txt');
    await e.tick(); // FU1's review goes to rv
    // a second held review of the work, with its own should-fix finding, while FU1 is still under review
    const r2 = await e.orch.task.create({ spec: 'second review', depends_on: [t.id], acceptance: { verdict: true } });
    await M.handBack(e, 'rv3', r2, { verdict: 'holds', summary: 'ok', findings: [{ severity: 'should-fix', clause: 'a', note: 'a second finding' }] });
    assert.ok(!(await e.tick()).steps.some((s) => s.step === 'follow_up'), 'a second same-tree follow-up waits for the first one\'s merge');
    assert.strictEqual(e.raw('SELECT DISTINCT id FROM task WHERE follows_up IS NOT NULL').length, 1);
    const rv1 = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fu1));
    await (await e.worker('rv')).lease.release({ lease_id: M.leaseOf(e, rv1.id).id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
    await e.h.task.evaluate({ task_id: rv1.id, worktree: e.dir, trigger: 'release' });
    await e.tick(); // FU1 merges
    assert.strictEqual((await M.rowOf(e, fu1)).integration.state, 'merged');
    await e.tick(); // FU2 is made
    const fu2 = lastStep(e, 'follow_up').row_ref.slice(5);
    assert.notStrictEqual(fu2, fu1);
    assert.strictEqual((await M.rowOf(e, fu2)).base, sha1, 'it starts at the commit FU1\'s merge took, so its reviewer does not read FU1');
    await handBackFu(fu2, 'fu2.txt');
    // FU2 is now the newest judgement on the branch: neither the work's nor FU1's merge target may take it
    const E = e.orch.owner.engine, IP = require('../../src/core/integration-policy.cjs'), R = require('../../src/core/rows.cjs');
    const target = async (id) => (await IP.targetsOf(E, [R.current(E.store, 'task', id)], repo)).get(id).sha;
    assert.strictEqual(await target(t.id), workSha);
    assert.strictEqual(await target(fu1), sha1);
    assert.strictEqual(await target(fu2), git(wt, 'rev-parse', 'HEAD'));
  } finally { await e.close(); }
});
