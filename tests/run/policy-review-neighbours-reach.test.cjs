'use strict';
require('../helpers/tmp.cjs');
// policy-review-neighbours-reach.test.cjs - what the orchestrator gets when a reviewer follows the neighbours sentence: a should-fix finding titled with both task
// ids. Real core, executor and watcher. The finding is a should-fix, so the existing rules apply unchanged (E7 wake, the plan's follow-up); the sentence adds none.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const names = (out) => out.steps.map((s) => [s.step, s.outcome]);

test('a should-fix finding titled with two task ids reaches the orchestrator as a wake naming the judged task, with the title when it fits', async () => {
  const e = await M.env({ label: 'neighbours-reach' });
  try {
    const repo = makeRepo(e.dir);
    await e.worker('rv');
    const t = await e.orch.task.create({ id: 'wa', spec: 'add --json', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, 'builder-1', t, undefined, wt)).state, 'done');
    const out = await e.tick();
    assert.deepStrictEqual(names(out), [['review', 'done']]);
    const rv = out.steps[0].row_ref.replace('task:', '');
    const l = M.leaseOf(e, rv);
    const title = 'wa and wb disagree on --json';
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [{ severity: 'should-fix', title }] } });
    await e.h.task.evaluate({ task_id: rv, worktree: wt, trigger: 'release' });
    const wakes = await e.poll();
    assert.strictEqual(wakes.length, 1);
    assert.match(wakes[0].text, /E7/);
    assert.match(wakes[0].text, /task wa,/, 'the wake names the judged task');
    assert.match(wakes[0].text, /holds with 1 should-fix/, 'the count');
    assert.ok(wakes[0].text.includes(`"${title}"`), `the title rides the wake when it fits: ${wakes[0].text}`);
    assert.ok(Buffer.byteLength(wakes[0].text) <= 221);
    assert.deepStrictEqual(names(await e.tick()), [], 'halted: the sentence changed no hold or merge rule');
  } finally { await e.close(); }
});

test('with the plan follow-up rule the same finding merges and the plan makes a follow-up task that carries the title and the judged task', async () => {
  const e = await M.env({ label: 'neighbours-reach-done' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 1 });
    await e.worker('rv');
    const t = await e.orch.task.create({ id: 'wa', spec: 'add --json', acceptance: M.PASS, policy: { ...M.PLAN, follow_up: 'plan' } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, `task ${t.id}`);
    await M.handBack(e, 'builder-1', t, undefined, wt);
    const out = await e.tick();
    const rv = out.steps[0].row_ref.replace('task:', '');
    const l = M.leaseOf(e, rv);
    await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [{ severity: 'should-fix', title: 'wa and wb disagree on --json' }] } });
    await e.h.task.evaluate({ task_id: rv, worktree: wt, trigger: 'release' });
    assert.deepStrictEqual(names(await e.tick()), [['integrate', 'done']]);
    const all = await e.poll();
    assert.deepStrictEqual(names(await e.tick()), [['follow_up', 'done']]);
    const fu = e.raw('SELECT id, spec FROM task WHERE follows_up IS NOT NULL ORDER BY seq DESC LIMIT 1')[0];
    const more = await e.poll();
    assert.deepStrictEqual([...all, ...more].map((w) => w.text), [], 'the plan carries it: no wake, the follow-up task is the record');
    assert.ok(fu.spec.includes('- [should-fix] wa and wb disagree on --json'), 'the follow-up task carries the title and the judged task');
    assert.ok(fu.spec.includes('review wa-review of task wa'));
  } finally { await e.close(); }
});
