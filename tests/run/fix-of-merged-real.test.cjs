'use strict';
require('../helpers/tmp.cjs');
// fix-of-merged-real.test.cjs — what the orchestrator reads, through the real adapter (the fake executable stands in for Claude Code; no real session starts), when a
// second review refutes work the plan already merged and the plan merges the held fix: the work's line in the closing report says it merged after one fix round with
// nothing left unmerged, task_list shows the fix on the branch, and the done wake came once, after the fix landed. The run's own plan, executor and watcher are the real ones.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { launch } = require('../mcp/rpc.cjs');
const { teardown } = require('../mcp/rig-teardown.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const FAKE_CLAUDE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const dones = (ws) => ws.filter((w) => w.event === 'policy_done');
const names = (r) => r.steps.map((s) => `${s.step}:${s.outcome}`);

test('merged work refuted by a second review: the orchestrator reads the fix on the branch, one done wake, and a closing report with nothing unmerged', async (t) => {
  const e = await M.env({ label: 'fix-of-merged-real' });
  let closed = false;
  try {
    const repo = makeRepo(e.dir);
    const W = await e.orch.task.create({ spec: 'w: writes w.txt', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: W.id, repo })).worktree.path;
    write(wt, 'w.txt', 'w\n'); commit(wt, `task ${W.id}`);
    assert.strictEqual((await M.handBack(e, 'build-w', W, undefined, wt)).state, 'done');
    await M.reviewed(e, W, 'r1', 'holds', { judge: 'rv-one' });
    assert.ok(names(await e.tick()).includes('integrate:done'), 'the plan merges the held work');
    for (let i = 0; i < 6 && !dones(e.wakes).length; i += 1) { await e.tick(); await e.poll(); }
    assert.strictEqual(dones(e.wakes).length, 1, 'done once, before the second review');
    const second = await M.reviewed(e, W, 'r2', 'refuted', { judge: 'rv-two' });
    assert.ok(second.row.state !== 'done');
    assert.ok(names(await e.tick()).includes('fix:done'), 'the plan makes the fix for merged work');
    const fix = M.fixesOf(e, W.id)[0].id;
    write(wt, 'fixed.txt', 'fixed\n'); commit(wt, `fix ${fix}`);
    const l = M.leaseOf(e, fix);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'h2' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: fix, worktree: wt, trigger: 'release' })).state, 'done');
    assert.ok(names(await e.tick()).includes('re_review:done'));
    const rr = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fix) && M.leaseOf(e, r.id));
    const rl = M.leaseOf(e, rr.id);
    await (await e.worker(rl.holder)).lease.release({ lease_id: rl.id, reason: 'done', result: { verdict: 'holds', summary: 'fixed', findings: [] } });
    await e.h.task.evaluate({ task_id: rr.id, worktree: wt, trigger: 'release' });
    const before = dones(e.wakes).length;
    assert.ok(names(await e.tick()).includes('integrate:done'), 'the plan merges the fix into the merged work\'s branch');
    for (let i = 0; i < 6 && dones(e.wakes).length === before; i += 1) { await e.tick(); await e.poll(); }
    assert.strictEqual(dones(e.wakes).length, before + 1, 'a done wake after the fix landed');

    for (const c of e.workers.values()) await c.close();
    await e.op.close();
    await e.orch.shutdownOwner(); await e.orch.close(); closed = true;
    const a = launch({ role: 'orchestrator', run: M.RUN, data: `${e.dir}/data`, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
    t.after(() => teardown(a, e.dir));
    await a.initialize();
    const ask = async (name, args) => { const r = await a.call(name, args); assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent)); return r.structuredContent; };
    const got = await ask('status', { done_full: true });
    const line = got.closing_report.works.find((w) => w.id === W.id);
    assert.strictEqual(line.ended, 'merged after 1 fix round', JSON.stringify(line));
    assert.deepStrictEqual(got.closing_report.not_merged, []);
    assert.strictEqual(got.last_done.merged.via_fix, 1);
    const list = await ask('task_list', {});
    const row = (list.tasks || list).find((x) => x.id === fix);
    assert.ok(row && /merged/.test(JSON.stringify(row.integration || row)), `the fix reads merged: ${JSON.stringify(row)}`);
  } finally { if (!closed) await e.close(); }
});
