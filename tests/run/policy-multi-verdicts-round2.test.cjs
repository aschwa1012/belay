'use strict';
require('../helpers/tmp.cjs');
// policy-multi-verdicts-round2.test.cjs — the last gaps of a verdict for each task of a review: a mixed review the orchestrator evaluates by hand credits its
// held tasks; top-level findings beside the map reach the tasks they concern; the wake for work refuted after merge says what is true, ids last; the evaluated
// clause never cuts an id; the prompts state what belay does and does not do. The first two against the REAL core.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded } = require('../core/worktree-helpers.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const RV = require('../../src/core/review-verdicts.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { env, workDone, tasksNow, REST } = require('./policy-review-env.cjs');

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
