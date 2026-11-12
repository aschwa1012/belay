'use strict';
require('../helpers/tmp.cjs');
// policy-multi-review-scope.test.cjs — a review over several tasks speaks about all of them; each task's fix and follow-up (real core) and re-review say
// that the review judged N tasks and which one this is, and carry the findings that concern it: those naming a path in its files or tree, and those naming
// no path of any covered task. A finding is never dropped. Unit cases for the rule are in tests/core/finding-scope.test.cjs.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };

async function review(e, works, result) {
  const r = await e.orch.task.create({ spec: `review ${works.join(' and ')}`, depends_on: works, acceptance: { verdict: true } });
  const w = await e.worker('rv');
  const a = await e.orch.task.assign({ task_id: r.id, worker_id: 'rv' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  await e.h.task.evaluate({ task_id: r.id, worktree: e.dir, trigger: 'release' });
  return r;
}

test('each fix carries the findings that name its own tree, plus the ones that name no path, and says which of the N tasks it is', async () => {
  const e = await env('multi-scope-fix');
  try {
    const a = await workDone(e, PLAN, { builder: 'builder-1', label: 'a' });
    const b = await workDone(e, PLAN, { builder: 'builder-2', label: 'b' });
    const findings = [
      { severity: 'blocking', clause: 'a', file: `${a.tree}/a.txt`, note: 'A-ONLY the first task drops a line' },
      { severity: 'blocking', clause: 'b', path: `${b.tree}/a.txt:3`, note: 'B-ONLY the second task leaks' },
      { severity: 'blocking', clause: 'c', note: 'BOTH the shared contract is not honoured' },
      { severity: 'blocking', clause: 'd', file: 'nowhere/else.cjs', note: 'STRAY names a path no covered task owns' },
    ];
    const r = await review(e, [a.work.id, b.work.id], { verdict: 'refuted', summary: 'two tasks, three problems', findings });
    const out = await e.exec().tick();
    assert.deepStrictEqual(out.steps.map((s) => [s.step, s.outcome]), [['fix', 'done'], ['fix', 'done']]);
    const specs = Object.fromEntries((await tasksNow(e)).filter((t) => t.repairs).map((t) => [t.repairs, t.spec]));
    const A = specs[a.work.id], B = specs[b.work.id];
    for (const s of [A, B]) assert.match(s, new RegExp(`Review ${r.id} judged 2 tasks \\(${a.work.id}, ${b.work.id}\\)`));
    assert.match(A, new RegExp(`this task is ${a.work.id}`));
    assert.match(B, new RegExp(`this task is ${b.work.id}`));
    assert.ok(A.includes('A-ONLY') && !A.includes('B-ONLY'), A);
    assert.ok(B.includes('B-ONLY') && !B.includes('A-ONLY'), B);
    for (const s of [A, B]) assert.ok(s.includes('BOTH') && s.includes('STRAY'), 'a finding with no path, or a path no covered task owns, goes to every task');
    assert.match(A, /1 finding names only files of the other task and is not quoted here/);
  } finally { await e.close(); }
});

test('a follow-up carries the should-fix findings that concern its work, and the work no finding concerns gets none', async () => {
  const e = await env('multi-scope-follow');
  try {
    const plan = { ...PLAN, follow_up: 'plan' };
    const a = await workDone(e, plan, { builder: 'builder-1', label: 'a' });
    const b = await workDone(e, plan, { builder: 'builder-2', label: 'b' });
    const findings = [{ severity: 'should-fix', clause: 'a', file: `${a.tree}/a.txt`, note: 'A-ONLY tidy the loop' }];
    await review(e, [a.work.id, b.work.id], { verdict: 'holds', summary: 'ok', findings });
    const { due } = require('../../src/run/policy-exec.cjs');
    const ids = [a.work.id, b.work.id]; // a follow-up is due once its work has merged
    const merged = (await tasksNow(e)).map((t) => (ids.includes(t.id) ? { ...t, integration: { state: 'merged', passed: true } } : t));
    const steps = due({ runId: 'test-run', tasks: merged, integrations: [], steps: [] }).filter((c) => c.step === 'follow_up');
    assert.deepStrictEqual(steps.map((c) => [c.task_id, c.judged]), [[a.work.id, a.work.id]], 'only the work whose tree the finding names');
  } finally { await e.close(); }
});
