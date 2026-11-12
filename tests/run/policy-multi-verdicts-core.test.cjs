'use strict';
require('../helpers/tmp.cjs');
// policy-multi-verdicts-core.test.cjs — a verdict for each task of a review, against the REAL core: the evaluation checks the form (a missing, an unknown
// or a bad entry leaves the whole review unjudged, naming the ids), a valid form gives each work its own review state, the plan makes one fix for the
// refuted work only, and fix_from_review refuses a task the review held. The reviewer's message names the covered ids and asks for the form.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { rule } = require('../../src/run/handback.cjs');
const { env, workDone, stepRows, tasksNow, REST } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST };
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'c runs only in UTC' }];

async function threeWorks(e) {
  const a = await workDone(e, PLAN, { builder: 'builder-1', label: 'a' });
  const b = await workDone(e, PLAN, { builder: 'builder-2', label: 'b' });
  const c = await workDone(e, PLAN, { builder: 'builder-3', label: 'c' });
  return [a.work.id, b.work.id, c.work.id];
}

// The orchestrator's own review over `works`, taken by `rv`, who hands back `result`; belay evaluates it as the run manager does.
async function review(e, works, result, rv = 'rv') {
  const r = await e.orch.task.create({ spec: `review ${works.join(', ')}`, depends_on: works, acceptance: { verdict: true } });
  const w = await e.worker(rv);
  const a = await e.orch.task.assign({ task_id: r.id, worker_id: rv });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  const done = await e.h.task.evaluate({ task_id: r.id, worktree: e.dir, trigger: 'release' });
  return { review: r, done };
}
const verdictOf = (done) => done.results.checks.find((c) => c.kind === 'verdict');

test('holds / refuted / holds with should-fix: each work reads its own verdict, only the refuted one is fixed (to its own builder), and the review is not done', async () => {
  const e = await env('verdicts-mixed');
  try {
    const [a, b, c] = await threeWorks(e);
    const { review: R, done } = await review(e, [a, b, c], { summary: 'three tasks', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK }, [c]: { verdict: 'holds', findings: SHOULD } } });
    assert.strictEqual(done.state, 'released', 'a mixed review is not done');
    const v = verdictOf(done);
    assert.strictEqual(v.executable, true);
    assert.strictEqual(v.passed, false);
    assert.deepStrictEqual(Object.fromEntries(Object.entries(v.detail.verdicts).map(([k, x]) => [k, x.verdict])), { [a]: 'holds', [b]: 'refuted', [c]: 'holds' }, 'the map rides the check');
    assert.strictEqual(v.detail.findings.length, 2, 'the top findings are the union');
    const tasks = await tasksNow(e);
    const state = (id) => tasks.find((t) => t.id === id).review;
    assert.deepStrictEqual([a, b, c].map((id) => state(id).state), ['holds', 'refuted', 'holds']);
    const steps = due({ runId: 'test-run', tasks, integrations: [], steps: [] });
    assert.deepStrictEqual(steps.filter((s) => s.step === 'fix').map((s) => [s.task_id, s.worker]), [[b, 'builder-2']]);
    assert.deepStrictEqual(steps.filter((s) => s.step === 'integrate').map((s) => s.task_id), [a, c], 'the held works merge at once');
    const out = await e.exec().tick();
    assert.ok(out.steps.some((s) => s.step === 'fix' && s.task_id === b && s.outcome === 'done'), JSON.stringify(stepRows(e).map((s) => s.error)));
    const fixes = (await tasksNow(e)).filter((t) => t.repairs);
    assert.deepStrictEqual(fixes.map((f) => [f.repairs, f.lease && f.lease.holder]), [[b, 'builder-2']], 'one fix, to the builder of B');
    assert.ok(/b is broken/.test(fixes[0].spec) && !/UTC/.test(fixes[0].spec), 'the fix is given B\'s own findings only');
    // fix_from_review is for a task the review refuted.
    await assert.rejects(() => e.h.task.fixFromReview({ review_id: R.id, repairs: a }), (x) => x.code === 'E_PRECONDITION' && x.message.includes(a) && /did not refute/.test(x.message));
  } finally { await e.close(); }
});

test('an incomplete or invalid verdicts form leaves the review unjudged, names the ids, and credits no task', async () => {
  const e = await env('verdicts-invalid');
  try {
    const [a, b, c] = await threeWorks(e);
    const cases = [
      [{ [a]: { verdict: 'holds' }, [b]: { verdict: 'holds' } }, new RegExp(`no verdict for ${c}`)],
      [{ [a]: { verdict: 'holds' }, [b]: { verdict: 'holds' }, [c]: { verdict: 'holds' }, nope: { verdict: 'holds' } }, /nope is not under review/],
      [{ [a]: { verdict: 'holds' }, [b]: { verdict: 'fine' }, [c]: { verdict: 'holds' } }, new RegExp(`verdicts\\[${b}\\]`)],
    ];
    for (const [verdicts, why] of cases) {
      const { review: R, done } = await review(e, [a, b, c], { summary: 's', verdicts });
      const v = verdictOf(done);
      assert.strictEqual(v.executable, false, JSON.stringify(v.detail));
      assert.match(v.detail.reason, why);
      assert.notStrictEqual(done.state, 'done', 'not done');
      assert.ok(R.id);
    }
    const tasks = await tasksNow(e);
    assert.deepStrictEqual([a, b, c].map((id) => tasks.find((t) => t.id === id).review.state), ['pending', 'pending', 'pending'], 'no covered task is credited from an incomplete form');
    assert.deepStrictEqual(due({ runId: 'test-run', tasks, integrations: [], steps: [] }).filter((s) => s.step === 'fix' || s.step === 'integrate'), []);
  } finally { await e.close(); }
});

test('a review over several tasks that hands back one overall verdict still means it for every task', async () => {
  const e = await env('verdicts-single');
  try {
    const [a, b] = (await threeWorks(e)).slice(0, 2);
    const { done } = await review(e, [a, b], { verdict: 'holds', summary: 'fine', findings: [] });
    assert.strictEqual(done.state, 'done');
    assert.strictEqual(verdictOf(done).detail.verdicts, undefined, 'no map');
    const tasks = await tasksNow(e);
    assert.deepStrictEqual([a, b].map((id) => tasks.find((t) => t.id === id).review.state), ['holds', 'holds']);
  } finally { await e.close(); }
});

test('all tasks holding in the per-task form makes the review done', async () => {
  const e = await env('verdicts-all-hold');
  try {
    const [a, b] = (await threeWorks(e)).slice(0, 2);
    const { done } = await review(e, [a, b], { summary: 'fine', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'holds' } } });
    assert.strictEqual(done.state, 'done');
    assert.strictEqual(verdictOf(done).passed, true);
  } finally { await e.close(); }
});

test('the reviewer\'s message for several tasks names the covered ids and asks for the verdicts form; for one task it is unchanged', () => {
  const many = rule({ new_lease: { id: 'L1' }, task: { id: 'R', depends_on: ['A', 'B'], acceptance: { verdict: true } } });
  assert.match(many, /"verdicts": \{ "<task id>"/);
  assert.match(many, /A, B/);
  const one = rule({ new_lease: { id: 'L1' }, task: { id: 'R', depends_on: ['A'], acceptance: { verdict: true } } });
  assert.match(one, /result: \{ "verdict": "holds" \| "refuted", "summary"/);
  assert.ok(!/verdicts/.test(one));
});

test('an overall verdict beside the map must agree with it: a refutation is never overridden, and top-level findings stay in the union', async () => {
  const e = await env('verdicts-contradict');
  try {
    const [a, b] = (await threeWorks(e)).slice(0, 2);
    const hold = { [a]: { verdict: 'holds' }, [b]: { verdict: 'holds' } };
    const one = await review(e, [a, b], { verdict: 'refuted', summary: 's', findings: BLOCK, verdicts: hold });
    assert.strictEqual(verdictOf(one.done).executable, false, 'top-level refuted over a map that refutes nothing');
    assert.match(verdictOf(one.done).detail.reason, /result\.verdict is 'refuted' but result\.verdicts refutes no task/);
    const two = await review(e, [a, b], { verdict: 'holds', summary: 's', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK } } });
    assert.strictEqual(verdictOf(two.done).executable, false, 'top-level holds over a refuted task');
    assert.ok(verdictOf(two.done).detail.reason.includes(b));
    const three = await review(e, [a, b], { verdict: 'refuted', summary: 's', findings: SHOULD, verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK } } });
    assert.strictEqual(verdictOf(three.done).executable, true);
    assert.deepStrictEqual(verdictOf(three.done).detail.findings.map((f) => f.severity), ['should-fix', 'blocking'], 'the top-level findings are kept in the union');
    const bad = await review(e, [a, b], { verdict: 'maybe', summary: 's', verdicts: hold });
    assert.strictEqual(verdictOf(bad.done).executable, false);
  } finally { await e.close(); }
});

test('a review handed to its reviewer again credits no covered task while it is judged; the second hand-back is judged as a whole', async () => {
  const e = await env('verdicts-relased');
  try {
    const [a, b, c] = await threeWorks(e);
    const map = { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK }, [c]: { verdict: 'holds' } };
    const { review: R } = await review(e, [a, b, c], { summary: 's', verdicts: map });
    const states = async () => { const t = await tasksNow(e); return [a, b, c].map((id) => t.find((x) => x.id === id).review.state); };
    assert.deepStrictEqual(await states(), ['holds', 'refuted', 'holds']);
    await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    assert.deepStrictEqual(await states(), ['pending', 'refuted', 'pending'], 'a review being judged again credits no task');
    assert.deepStrictEqual(due({ runId: 'test-run', tasks: await tasksNow(e), integrations: [], steps: [] }).filter((s) => s.step === 'integrate'), []);
    const w = await e.worker('rv');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC', R.id)[0];
    await w.lease.release({ lease_id: lease.id, reason: 'done', result: { summary: 's2', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'holds' }, [c]: { verdict: 'holds' } } } });
    const done = await e.h.task.evaluate({ task_id: R.id, worktree: e.dir, trigger: 'release' });
    assert.strictEqual(done.state, 'done');
    assert.deepStrictEqual(await states(), ['holds', 'holds', 'holds']);
  } finally { await e.close(); }
});

test('a review amended after it judged is stale, and a stale verdict is not a verdict for any covered task', async () => {
  const e = await env('verdicts-amended');
  try {
    const [a, b] = (await threeWorks(e)).slice(0, 2);
    const { review: R } = await review(e, [a, b], { summary: 's', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK } } });
    await e.orch.task.create({ id: R.id, amend: true, acceptance: { verdict: true } });
    const t = await tasksNow(e);
    assert.ok(t.find((x) => x.id === R.id).results.stale, 'the amend marks the verdict stale');
    assert.deepStrictEqual([a, b].map((id) => t.find((x) => x.id === id).review.state), ['pending', 'pending']);
    assert.deepStrictEqual(due({ runId: 'test-run', tasks: t, integrations: [], steps: [] }).filter((s) => s.step === 'integrate' || s.step === 'fix'), []);
  } finally { await e.close(); }
});

test('follow_up on a per-task review without repairs, or with a task the review does not cover, is E_ARGS naming the remedy', async () => {
  const e = await env('verdicts-followup-args');
  try {
    const [a, b] = (await threeWorks(e)).slice(0, 2);
    const { review: R } = await review(e, [a, b], { summary: 's', verdicts: { [a]: { verdict: 'holds', findings: SHOULD }, [b]: { verdict: 'holds' } } });
    for (const args of [{ review_id: R.id, follow_up: true }, { review_id: R.id, follow_up: true, repairs: 'not-covered' }]) {
      await assert.rejects(() => e.h.task.fixFromReview(args), (x) => x.code === 'E_ARGS' && /name the one to follow up as repairs/.test(x.message));
    }
  } finally { await e.close(); }
});

test('the evaluated wake says which tasks an invalid form left out, within the wake line, with a 64-character id', () => {
  const RE = require('../../src/run/release-eval.cjs');
  const long = 'x'.repeat(64);
  const row = { id: 'R', state: 'released', depends_on: ['a', long], results: { passed: false, executable: false, checks: [{ kind: 'verdict', executable: false, passed: false, detail: { reason: 'r', form: { missing: [long], unknown: [], bad: [] } } }] } };
  const ev = RE.summaryOf(row, new Map());
  assert.strictEqual(ev.why, `no verdict for ${long}`);
  const text = RE.clause([ev], RE.WAKE_TEXT_MAX - 40);
  assert.ok(Buffer.byteLength(text, 'utf8') <= RE.WAKE_TEXT_MAX - 40, text);
  assert.ok(text.includes(long), text);
  const tight = RE.clause([ev], 80);
  assert.ok(Buffer.byteLength(tight, 'utf8') <= 80 && /failing: verdict/.test(tight), tight);
  assert.ok(!/\(no verdict/.test(RE.clause([{ ...ev, why: undefined }], 200)), 'a verdict that is not an invalid form is worded as before');
});
