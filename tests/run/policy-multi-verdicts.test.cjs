'use strict';
require('../helpers/tmp.cjs');
// policy-multi-verdicts.test.cjs — a review over several tasks that handed back a verdict for each (result.verdicts): each work follows its own
// verdict through the plan, the wakes and the done wake read the per-task view, and the summary counts one verdict per covered task. The core is
// the scripted stand-in of policy-multi-env.cjs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test: nodeTest } = require('node:test');
const { guarded } = require('../core/worktree-helpers.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const RV = require('../../src/core/review-verdicts.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');
const { RUN, PLAN, task, rel, by, work, refuted, holds, store } = require('./policy-multi-env.cjs');

const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'c runs only in UTC' }];
const plan = { ...PLAN, follow_up: 'plan' };

// A review over `works` whose reviewer judged each on its own: done when every one holds, released otherwise; the top findings are their union.
function vreview(id, works, map, rv = 'rv') {
  const all = Object.values(map).every((v) => v.verdict === 'holds');
  const findings = Object.values(map).flatMap((v) => v.findings || []);
  const detail = { verdict: all ? 'holds' : 'refuted', summary: 's', findings, verdicts: Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { findings: [], ...v }])) };
  return task(id, { state: all ? 'done' : 'released', depends_on: works, acceptance: { verdict: true }, handoff: by(rv), results: rel({ passed: all, checks: [{ kind: 'verdict', executable: true, passed: all, detail }] }), spec: 'Review the work.' });
}
const three = () => ({
  A: work('A', holds('R', { follow_ups_left: 1 }), { policy: plan, handoff: by('b1') }),
  B: work('B', refuted('R'), { policy: plan, handoff: by('b2') }),
  C: work('C', holds('R', { follow_ups_left: 1 }), { policy: plan, handoff: by('b3') }),
  R: vreview('R', ['A', 'B', 'C'], { A: { verdict: 'holds' }, B: { verdict: 'refuted', findings: BLOCK }, C: { verdict: 'holds', findings: SHOULD } }),
});
const pairs = (out) => out.steps.map((x) => [x.step, x.task_id, x.outcome]).sort((a, b) => (a.join() < b.join() ? -1 : 1));

test('holds / refuted / holds with should-fix: the first merges at once, the second gets one fix to its own builder and merges after its re-review holds, the third merges and gets a follow-up', async () => {
  const { A, B, C, R } = three();
  const workers = [{ id: 'b1', state: 'idle', pid_alive: true }, { id: 'b2', state: 'idle', pid_alive: true }, { id: 'b3', state: 'idle', pid_alive: true }, { id: 'rv', state: 'idle', pid_alive: true }];
  const s = store({ tasks: [A, B, C, R], workers });
  const e = s.exec();
  assert.deepStrictEqual(pairs(await e.tick()), [['fix', 'B', 'done'], ['integrate', 'A', 'done'], ['integrate', 'C', 'done']], JSON.stringify(s.exceptions()));
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'integration.merge').map((c) => c.args), [{ task_ids: ['A', 'C'] }], 'the held works merge at once in one call; the refuted one is not merged');
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview' && !c.args.follow_up).map((c) => c.args), [{ review_id: 'R', repairs: 'B' }], 'one fix, for the refuted task only');
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign').map((c) => c.args), [{ task_id: 'F-B', worker_id: 'b2' }], 'to B\'s own builder');
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview' && c.args.follow_up), [], 'a follow-up follows a merged work: none is made in the pass that merges C');
  // A and C are on the branch; the fix of B is done and is re-reviewed by the same reviewer.
  A.integration = { state: 'merged', passed: true }; C.integration = { state: 'merged', passed: true };
  const FB = task('F-B', { state: 'done', repairs: 'B', depends_on: ['B'], answers: ['R'], handoff: by('b2'), results: rel(), acted_by: 'policy' });
  s.tasks.push(FB);
  s.script.create = (a) => { const t = task('RR1', { state: 'assigned', depends_on: a.depends_on, acceptance: { verdict: true }, policy_made: true, lease: { id: 'L-RR1', holder: 'rv' } }); s.tasks.push(t); return { id: 'RR1', seq: t.seq }; };
  assert.deepStrictEqual(pairs(await e.tick()), [['follow_up', 'C', 'done'], ['re_review', 'B', 'done']], JSON.stringify(s.exceptions()));
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.fixFromReview' && c.args.follow_up).map((c) => c.args), [{ review_id: 'R', follow_up: true, same_tree: true, repairs: 'C' }], 'once C has merged, in its own tree for its own idle builder: C alone has a should-fix finding of its own (A holds with nothing to follow up, and the blocking finding of B is not a follow-up)');
  assert.deepStrictEqual(s.calls.find((c) => c.m === 'task.create').args.depends_on, ['F-B']);
  assert.strictEqual(s.calls.filter((c) => c.m === 'task.assign' && c.args.task_id === 'RR1').pop().args.worker_id, 'rv', 'the re-review goes to the reviewer who refuted B');
  // The re-review holds: B merges (through its fix) and the review of the three does not come back.
  const RR = s.tasks.find((t) => t.id === 'RR1');
  Object.assign(RR, { state: 'done', lease: null, handoff: by('rv'), results: rel({ passed: true, checks: [{ kind: 'verdict', executable: true, passed: true, detail: { verdict: 'holds', summary: 's', findings: [] } }] }) });
  B.review = holds('RR1'); FB.review = holds('RR1');
  const merges = s.calls.filter((c) => c.m === 'integration.merge').length;
  const out = await e.tick();
  assert.ok(pairs(out).some((x) => x[0] === 'integrate' && x[2] === 'done'), JSON.stringify(pairs(out)));
  assert.strictEqual(s.calls.filter((c) => c.m === 'integration.merge').length, merges + 1, 'B merges once, after its re-review');
  assert.deepStrictEqual(s.exceptions(), []);
  s.noneStarted();
});

test('an older worker\'s single verdict still means that verdict for every covered task (and keeps path scoping)', async () => {
  const A = work('A', refuted('R'), { policy: plan, handoff: by('b1') });
  const B = work('B', refuted('R'), { policy: plan, handoff: by('b2') });
  const s = store({ tasks: [A, B, task('R', { state: 'released', depends_on: ['A', 'B'], acceptance: { verdict: true }, handoff: by('rv'), results: rel({ passed: false, checks: [{ kind: 'verdict', executable: true, passed: false, detail: { verdict: 'refuted', summary: 's', findings: BLOCK } }] }) })] });
  assert.deepStrictEqual(pairs(await s.exec().tick()), [['fix', 'A', 'done'], ['fix', 'B', 'done']]);
  assert.strictEqual(RV.mapOf(s.tasks[2]), null, 'no map, no per-task view');
});

test('E1 and E7 read the per-task view: a refuted task wakes with its own findings, a held one with should-fix findings wakes only if they are its own', () => {
  const noFix = { review: { worker: 'rv' }, integrate: 'on_hold' }; // no fix and no follow-up step: E1 and E7 are wakes
  const { A, B, C, R } = three();
  for (const t of [A, B, C]) t.policy = noFix;
  const ex = PW.derive({ runId: RUN, tasks: [A, B, C, R], integrations: [], steps: [] });
  assert.deepStrictEqual(ex.filter((x) => x.exception === 'E1').map((x) => x.task_id), ['B']);
  assert.deepStrictEqual(ex.filter((x) => x.exception === 'E7').map((x) => x.task_id), ['C'], 'A\'s review holds with no finding of its own');
  const b = ex.find((x) => x.exception === 'E1');
  assert.ok(!/UTC/.test(PW.textOf(b)), 'B\'s wake does not carry C\'s finding');
});

test('done wake: a mixed review is settled once each task is held by it, cancelled or decided by a later review; the summary counts a verdict per covered task', () => {
  const ints = [{ id: 'I1', run_id: RUN, into_branch: `belay/integrate/${RUN}`, state: 'evaluated', passed: true, seq: 9, head_sha: 'abcdef123456' }];
  const merged = { state: 'merged', passed: true };
  const R = vreview('R', ['A', 'B'], { A: { verdict: 'holds' }, B: { verdict: 'refuted', findings: BLOCK } });
  const A = work('A', holds('R'), { integration: merged });
  const B = work('B', holds('RB'), { integration: merged });
  const FB = task('FB', { state: 'done', repairs: 'B', depends_on: ['B'], answers: ['R'], handoff: by('b2'), results: rel(), acted_by: 'policy', review: holds('RB'), integration: merged });
  const RB = vreview('RB', ['FB'], { FB: { verdict: 'holds' } });
  const d = doneOf({ runId: RUN, tasks: [A, B, FB, R, RB], integrations: ints, steps: [] });
  assert.ok(d, 'settled: A is held by R, B is decided by RB');
  assert.deepStrictEqual({ held: d.summary.reviews.held, refuted: d.summary.reviews.refuted, unjudged: d.summary.reviews.unjudged }, { held: 2, refuted: 1, unjudged: 0 }, 'R counts one verdict for A and one for B; RB one for FB');
  // B never re-reviewed: its refutation by R stands, so the review is not settled.
  const B2 = work('B', refuted('R'), { integration: merged });
  assert.strictEqual(doneOf({ runId: RUN, tasks: [A, B2, R], integrations: ints, steps: [] }), null);
  // One overall verdict counts for every task it covers.
  const one = task('R1', { state: 'done', depends_on: ['A', 'B'], acceptance: { verdict: true }, handoff: by('rv'), results: rel({ checks: [{ kind: 'verdict', executable: true, passed: true, detail: { verdict: 'holds', summary: 's', findings: [] } }] }) });
  const d1 = doneOf({ runId: RUN, tasks: [work('A', holds('R1'), { integration: merged }), work('B', holds('R1'), { integration: merged }), one], integrations: ints, steps: [] });
  assert.strictEqual(d1.summary.reviews.held, 2);
});

test('done wake: should-fix findings left with no follow-up are counted for the task they concern', () => {
  const ints = [{ id: 'I1', run_id: RUN, into_branch: `belay/integrate/${RUN}`, state: 'evaluated', passed: true, seq: 9, head_sha: 'abcdef123456' }];
  const merged = { state: 'merged', passed: true };
  const R = vreview('R', ['A', 'B'], { A: { verdict: 'holds' }, B: { verdict: 'holds', findings: SHOULD } });
  const d = doneOf({ runId: RUN, tasks: [work('A', holds('R', { follow_ups_left: 0 }), { integration: merged }), work('B', holds('R', { follow_ups_left: 0 }), { integration: merged }), R], integrations: ints, steps: [] });
  assert.deepStrictEqual(d.should_fix_left, ['B']);
});

test('parse and viewFor: one entry for every covered id and no other; a view is that task\'s own state, verdict and findings', () => {
  const ids = ['A', 'B'];
  assert.match(RV.parse({ A: { verdict: 'holds' } }, ids, 50).error, /no verdict for B/);
  assert.match(RV.parse({ A: { verdict: 'holds' }, B: { verdict: 'holds' }, X: { verdict: 'holds' } }, ids, 50).error, /X is not under review/);
  assert.match(RV.parse({ A: { verdict: 'holds' }, B: { verdict: 'maybe' } }, ids, 50).error, /verdicts\[B\]/);
  assert.match(RV.parse([], ids, 50).error, /object/);
  const ok = RV.parse({ A: { verdict: 'holds', findings: SHOULD }, B: { verdict: 'refuted', summary: 'no' } }, ids, 50);
  assert.deepStrictEqual(Object.keys(ok.map), ids);
  const R = vreview('R', ids, { A: { verdict: 'holds', findings: SHOULD }, B: { verdict: 'refuted', findings: BLOCK } });
  const va = RV.viewFor(R, 'A'), vb = RV.viewFor(R, 'B');
  assert.deepStrictEqual([va.state, vb.state, R.state], ['done', 'released', 'released']);
  assert.deepStrictEqual(RV.checkOf(vb).detail.findings, BLOCK);
  assert.deepStrictEqual(RV.checkOf(va).detail.findings, SHOULD);
  assert.strictEqual(RV.viewFor(R, 'nope').results.checks[0].executable, false, 'a task the review does not name is not judged by it');
});

test('a review judged again does not send merged work back for a fix, nor merge work whose fix is still open', () => {
  const merged = { state: 'merged', passed: true };
  // Second hand-back: A (already merged) is now refuted; B (fix F-B still open) is now held.
  const A = work('A', refuted('R'), { policy: plan, handoff: by('b1'), integration: merged });
  const B = work('B', holds('R'), { policy: plan, handoff: by('b2') });
  const FB = task('F-B', { state: 'assigned', repairs: 'B', depends_on: ['B'], answers: ['R0'], handoff: by('b2'), lease: { id: 'L-F', holder: 'b2' }, acted_by: 'policy' });
  const R = vreview('R', ['A', 'B'], { A: { verdict: 'refuted', findings: BLOCK }, B: { verdict: 'holds' } });
  assert.deepStrictEqual(due({ runId: RUN, tasks: [A, B, FB, R], integrations: [], steps: [] }).map((c) => [c.step, c.task_id]), [], 'no fix for merged A, no integrate for B under a fix');
  const A2 = work('A', refuted('R'), { policy: plan, handoff: by('b1') });
  const B2 = work('B', holds('R'), { policy: plan, handoff: by('b2') });
  assert.deepStrictEqual(due({ runId: RUN, tasks: [A2, B2, R], integrations: [], steps: [] }).map((c) => [c.step, c.task_id]).sort(), [['fix', 'A'], ['integrate', 'B']]);
});

test('a review judged again that refutes merged work wakes the orchestrator once, within the wake line, and the run cannot end reading clean', () => {
  const merged = { state: 'merged', passed: true };
  const longA = `merged-${'a'.repeat(29)}`; // a 36-character id (a uuid)
  const A = work(longA, refuted('R'), { policy: plan, handoff: by('b1'), integration: merged });
  const B = work('B', holds('R'), { policy: plan, handoff: by('b2'), integration: merged });
  const R = vreview('R', [longA, 'B'], { [longA]: { verdict: 'refuted', findings: BLOCK }, B: { verdict: 'holds' } });
  const snap = { runId: RUN, tasks: [A, B, R], integrations: [{ id: 'I1', run_id: RUN, into_branch: `belay/integrate/${RUN}`, state: 'evaluated', passed: true, seq: 9, head_sha: 'abcdef123456' }], steps: [] };
  const ex = PW.derive(snap).filter((x) => x.exception === 'E1');
  assert.deepStrictEqual(ex.map((x) => [x.task_id, x.field]), [[longA, 'fix']]);
  const text = PW.textOf(ex[0]);
  assert.ok(Buffer.byteLength(PW.wakeOf(ex[0]).text || text, 'utf8') <= 221, text);
  assert.match(text, /Merged work refuted: no fix made or planned/);
  assert.ok(ex[0].key.endsWith(`!${longA}`) || String(ex[0].key).includes('R@'), 'the key has the review@evaluated_at!work shape');
  assert.deepStrictEqual([...PW.haltedIds(PW.derive(snap), snap.tasks)], [longA], 'the refuted work is halted');
  assert.strictEqual(doneOf(snap, PW.derive(snap)), null, 'the run is not done while merged work stands refuted');
  assert.deepStrictEqual(due(snap).map((c) => [c.step, c.task_id]), [], 'and belay makes no fix for it');
  const big = `m-${'a'.repeat(62)}`; // a 64-character id: the line still holds the bound and names the task
  const bsnap = { ...snap, tasks: [work(big, refuted('R'), { policy: plan, handoff: by('b1'), integration: merged }), B, vreview('R', [big, 'B'], { [big]: { verdict: 'refuted', findings: BLOCK }, B: { verdict: 'holds' } })] };
  const bw = PW.derive(bsnap).find((x) => x.exception === 'E1');
  assert.ok(Buffer.byteLength(PW.textOf(bw), 'utf8') <= 221 && /Merged work refuted/.test(PW.textOf(bw)) && PW.textOf(bw).includes(big), PW.textOf(bw)); // the 64-character id fits whole
  // A held merged task and a first-time refuted unmerged one are unchanged.
  const ok = PW.derive({ ...snap, tasks: [work('A', holds('R'), { policy: plan, integration: merged }), B, vreview('R', ['A', 'B'], { A: { verdict: 'holds' }, B: { verdict: 'holds' } })] });
  assert.deepStrictEqual(ok.filter((x) => x.exception === 'E1'), []);
});

// ---- the last gaps: a hand-evaluated mixed review, top-level findings, the wake after merge, the evaluated clause, the prompts ----
{
const test = guarded(nodeTest);
const PLAN = { review: { worker: 'rv' }, ...REST, follow_up: 'plan' };
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'b is broken' }];
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'c runs only in UTC' }];
const RUN = 'test-run';

async function works(e, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push((await workDone(e, PLAN, { builder: `builder-${i + 1}`, label: `w${i}` })).work.id);
  return out;
}
async function handBack(e, works0, result) {
  const R = await e.orch.task.create({ spec: 'review', depends_on: works0, acceptance: { verdict: true } });
  const w = await e.worker('rv');
  const a = await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
  await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
  return R;
}
const snap = async (e) => ({ runId: RUN, tasks: await tasksNow(e), integrations: [], steps: (await e.h.policy.list({})).rows, failures: [] });
const statesOf = async (e, ids) => { const ts = await tasksNow(e); return ids.map((id) => ts.find((t) => t.id === id).review.state); };

test('a mixed review the orchestrator evaluates by hand (no trigger) credits its held tasks, and the plan merges them', async () => {
  const e = await env('round2-by-hand');
  try {
    const [a, b] = await works(e, 2);
    const R = await handBack(e, [a, b], { summary: 's', verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'refuted', findings: BLOCK } } });
    const d = await e.orch.task.evaluate({ task_id: R.id, worktree: e.dir });
    assert.strictEqual(d.state, 'released');
    assert.notStrictEqual(d.results.trigger, 'release', 'evaluated by hand, not belay\'s own');
    assert.deepStrictEqual(await statesOf(e, [a, b]), ['holds', 'refuted']);
    const steps = due(await snap(e));
    assert.deepStrictEqual(steps.filter((s) => s.step === 'integrate').map((s) => s.task_id), [a], 'the held task merges');
    assert.deepStrictEqual(steps.filter((s) => s.step === 'fix').map((s) => s.task_id), [b], 'the refuted task is fixed');
    // Handed to its reviewer again, the same review credits nobody until the new hand-back is evaluated.
    await e.orch.task.assign({ task_id: R.id, worker_id: 'rv' });
    assert.deepStrictEqual(await statesOf(e, [a, b]), ['pending', 'refuted']);
    assert.deepStrictEqual(due(await snap(e)).filter((s) => s.step === 'integrate'), []);
  } finally { await e.close(); }
});

test('top-level findings beside a verdicts map reach every task they concern: a top-level should-fix gets its follow-up and its wake', async () => {
  const e = await env('round2-top-findings');
  try {
    const [a, b] = await works(e, 2);
    const R = await handBack(e, [a, b], { summary: 's', findings: SHOULD, verdicts: { [a]: { verdict: 'holds' }, [b]: { verdict: 'holds' } } });
    const done = await e.h.task.evaluate({ task_id: R.id, worktree: e.dir, trigger: 'release' });
    assert.strictEqual(done.state, 'done');
    const now = await snap(e);
    const steps = due(now);
    assert.deepStrictEqual(steps.filter((s) => s.step === 'integrate').map((s) => s.task_id).sort(), [a, b].sort());
    assert.deepStrictEqual(steps.filter((s) => s.step === 'follow_up'), [], 'a follow-up follows a merged work');
    const merged = due({ ...now, tasks: now.tasks.map((t) => ([a, b].includes(t.id) ? { ...t, integration: { state: 'merged', passed: true } } : t)) });
    assert.deepStrictEqual(merged.filter((s) => s.step === 'follow_up').map((s) => s.task_id).sort(), [a, b].sort(), 'no path: the finding concerns both tasks');
  } finally { await e.close(); }
});

test('top-level findings are path-scoped into the per-task views by the finding-scope rule, and none is dropped', () => {
  const mk = (id, files) => ({ id, files_owned: files });
  const rows = new Map([['A', mk('A', ['src/a/'])], ['B', mk('B', ['src/b/'])]]);
  const top = [{ severity: 'should-fix', file: 'src/a/x.cjs:3', note: 'in a' }, { severity: 'should-fix', note: 'no path' }, { severity: 'should-fix', file: 'other/else.cjs', note: 'unowned' }];
  const R = { id: 'R', state: 'released', depends_on: ['A', 'B'], handoff: { at: 1 }, results: { evaluated_at: 2, checks: [{ kind: 'verdict', executable: true, passed: false, detail: { verdict: 'refuted', findings: top, top_findings: top, verdicts: { A: { verdict: 'holds', findings: [] }, B: { verdict: 'refuted', findings: BLOCK } } } }] } };
  const notes = (id) => RV.checkOf(RV.viewFor(R, id, rows)).detail.findings.map((f) => f.note);
  assert.deepStrictEqual(notes('A'), ['in a', 'no path', 'unowned']);
  assert.deepStrictEqual(notes('B'), ['no path', 'unowned', 'b is broken'], 'B does not carry the finding that names only A\'s files; its own come after');
  assert.deepStrictEqual(RV.checkOf(RV.viewFor(R, 'A')).detail.findings.map((f) => f.note), ['in a', 'no path', 'unowned'], 'with no rows to scope by, every task carries all of them');
});

test('the wake for work refuted after merge says the facts first and the ids last, at any id length, within the wake line', () => {
  for (const [wl, rl] of [[36, 36], [48, 36], [64, 36], [64, 64]]) {
    const w = 'w'.repeat(wl), r = 'r'.repeat(rl);
    const e = { exception: 'E1', task_id: w, trigger: { table: 'task', id: w, seq: 1234567 }, field: 'fix', detail: { review: r, titles: ['b is broken'], merged: true } };
    const t = PW.textOf(e);
    assert.ok(Buffer.byteLength(t, 'utf8') <= 221, `${wl}/${rl}: ${t}`);
    for (const fact of [/Merged work refuted/, /no fix made or planned/, /fix_from_review with worker_id/, /review and merge it./, / Halted\.$/]) assert.match(t, fact, `${wl}/${rl}: ${t}`);
    assert.ok(!/ w{1,63}\.|\bw{1,63}$/.test(t.replace(w, '')), 'an id is whole or absent');
    assert.ok(t.includes(w), `${wl}/${rl}: the task id is in the text, whole`);
  }
  const t36 = PW.textOf({ exception: 'E1', task_id: 'w'.repeat(36), trigger: { table: 'task', id: 'w', seq: 1 }, field: 'fix', detail: { review: 'r'.repeat(36), merged: true } });
  assert.ok(t36.includes('w'.repeat(36)), 'a short id is still named');
});

test('the evaluated clause names whole ids, then +N, then a count: never a cut id or a double period', () => {
  const ids = ['a', 'b', 'c', 'd'].map((ch) => ch.repeat(64));
  const form = { missing: ids.slice(0, 3), unknown: [ids[3]], bad: [] };
  const row = { id: 'R'.repeat(64), state: 'released', depends_on: ids, results: { passed: false, executable: false, checks: [{ kind: 'verdict', executable: false, passed: false, detail: { reason: 'r', form } }] } };
  const ev = RE.summaryOf(row, new Map());
  assert.strictEqual(ev.why, `no verdict for ${ids.slice(0, 3).join(', ')}; not under review: "${ids[3]}"`, 'the full text is unchanged but for the quotes round the reviewer\'s own id');
  for (let room = 400; room >= 60; room -= 7) {
    const t = RE.clause([ev], room);
    assert.ok(Buffer.byteLength(t, 'utf8') <= room, `${room}: ${t}`);
    const tail = t.includes(' (no verdict') ? t.slice(t.indexOf(' (no verdict')) : ''; // what the form adds to the clause; the clause's own text is cut as it always was
    if (!tail) continue;
    assert.ok(/\)\.?$/.test(tail) && !/\.\.\./.test(tail), `${room}: closed, not cut: ${t}`);
    for (const m of tail.match(/[a-d]+/g) || []) if (m.length > 8) assert.strictEqual(m.length, 64, `${room}: a cut id in ${t}`);
  }
  const ev3 = RE.summaryOf({ ...row, results: { ...row.results, checks: [{ ...row.results.checks[0], detail: { reason: 'r', form: { missing: ids.slice(0, 3), unknown: [], bad: [] } } }] } }, new Map());
  const wide = RE.clause([ev3], 221 - 10);
  assert.ok(wide.includes(`no verdict for ${ids[0]} +2)`), `whole ids, then +N: ${wide}`);
  const counted = RE.clause([ev], 221 - 40);
  assert.ok(/\(no verdict for 3 tasks; not under review: 1 id\)\.$/.test(counted), `then a count: ${counted}`);
  const tight = RE.clause([ev], 150);
  assert.ok(/no verdict for (\d+ tasks|a{64}( \+\d)?)/.test(tight) || !tight.includes(' (no verdict'), tight);
});

test('both prompts say what belay does not do about a re-ask and about merged work refuted by a review over several tasks', () => {
  for (const f of ['orchestrator.md', 'orchestrator-interactive.md']) {
    const s = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'run', 'prompts', f), 'utf8');
    assert.ok(!/the reviewer hands back again/.test(s), f);
    assert.match(s, /belay does not re-ask the reviewer: `mcp__belay__task_assign` the review to it again/, f);
    assert.match(s, /already merged that a review over several tasks refutes, belay makes no fix and the plan carries none/, f);
  }
});
}
