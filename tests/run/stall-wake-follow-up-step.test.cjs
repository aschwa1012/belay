'use strict';
require('../helpers/tmp.cjs');
// stall-wake-follow-up-step.test.cjs - a follow-up task is not "nobody assigned, no policy step due" while the plan's follow_up step that makes and assigns it is in
// flight (or due) on the work it follows. The step writes the follow-up row and assigns it a moment later; a stall check between the two used to name it, because the
// step's work covers its fixes (rootOf follows `repairs`) and not the row that follows it. The opposite stays true: a follow-up row with no such step at work is still
// a stall and is told, once. Rows as the run manager writes them; the real due() and the real watcher.

const test = require('node:test');
const assert = require('node:assert');

const { due } = require('../../src/run/policy-exec.cjs');
const { createStallWatcher, untaken } = require('../../src/run/stall-wake.cjs');

const RUN = 'r1';
const PLAN = { review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold', follow_up: 'plan' };
const task = (o) => ({ seq: 1, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, review: null, integration: null, handoff: null, results: null, written_at: 1, ...o });
const evaluated = (by, at = 10) => ({ handoff: { by, at }, results: { trigger: 'release', evaluated_at: at + 10, executable: true, passed: true, checks: [{ kind: 'command', argv: ['npm', 'test'], passed: true, exit_code: 0 }] } });
const verdict = (by) => ({ policy: null, policy_rev: null, acceptance: { verdict: true }, handoff: { by, at: 30 }, results: { trigger: 'release', evaluated_at: 40, executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true, detail: { verdict: 'holds', findings: [{ severity: 'should-fix', title: 'tests run only in UTC' }] } }] } });
const handBack = (wid, ids) => ({ absorbed: [{ worker_id: wid, task_ids: ids }], pending: new Map() });
const stepRow = (over) => ({ seq: 9, run_id: RUN, step: 'follow_up', task_id: 'W', outcome: 'started', trigger_table: 'task', trigger_id: 'R', trigger_seq: 6, claimant_pid: 1, at: 900, ...over });

// W: built, reviewed (the review holds with a should-fix finding) and merged. F: the follow-up the plan's step has just written, open and not yet assigned.
const rows = (over = {}) => [
  task({ id: 'W', state: 'done', seq: 5, ...evaluated('coder-a'), review: { state: 'holds', review_id: 'R' }, integration: { state: 'merged' }, ...over.work }),
  task({ id: 'R', state: 'done', seq: 6, depends_on: ['W'], ...verdict('rv') }),
  task({ id: 'F', seq: 12, policy: null, policy_rev: null, policy_made: true, depends_on: ['W'], follows_up: { review_id: 'R', review_ids: ['R'], task_id: 'W', root: 'W' }, ...over.follow }),
];
const snapOf = (steps, over) => ({ runId: RUN, tasks: rows(over), integrations: [], steps });

test('the step in flight on the work: the follow-up it has just written is carried, so no stall wake names it', () => {
  const snap = snapOf([stepRow()]);
  assert.deepStrictEqual(untaken(snap), []);
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), snap), [], 'no wake after the hand-back while the step is in flight');
});

test('the step that made it ended having assigned it: the follow-up is assigned, so nothing is named either', () => {
  const assigned = snapOf([stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })], { follow: { state: 'assigned', lease: { id: 'l1', holder: 'coder-a', holder_role: 'worker', expired: false } } });
  assert.deepStrictEqual(untaken(assigned), []);
  assert.deepStrictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), assigned), []);
});

test('the opposite: a follow-up row with no step at work and none due is still a stall, named once', () => {
  for (const [why, steps, over] of [
    ['the step ended without assigning', [stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })], {}],
    ['the step failed', [stepRow({ outcome: 'exception', finished_at: 901, error: 'E_INTERNAL: boom' })], {}],
    ['no step row at all', [], {}],
    ['a step in flight on another work only', [stepRow({ task_id: 'W2' })], {}],
  ]) {
    const snap = snapOf(steps, over);
    assert.deepStrictEqual(untaken(snap), ['F'], why);
    const w = createStallWatcher({ core: null, runId: RUN });
    const out = w.poll(handBack('rv', ['R']), snap);
    assert.strictEqual(out.length, 1, `${why}: one wake`);
    assert.deepStrictEqual(out[0].task_ids, ['F'], why);
    assert.match(out[0].text, /nobody is assigned, no policy step due: F\.$/, why);
    assert.deepStrictEqual(w.poll(new Map(), snap), [], `${why}: told once`);
  }
});

test('the opposite, plan off: a work whose plan has no follow_up leaves its follow-up row named', () => {
  const snap = snapOf([], { work: { policy: { review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' } } });
  assert.deepStrictEqual(untaken(snap), ['F']);
  assert.strictEqual(createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), snap).length, 1);
});

test('the seam: the same snapshot before and after the step ends decides the wake (in flight, then ended without assigning)', () => {
  const w = createStallWatcher({ core: null, runId: RUN });
  assert.deepStrictEqual(w.poll(handBack('rv', ['R']), snapOf([stepRow()])), [], 'in flight: nothing');
  const after = snapOf([stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })]);
  assert.deepStrictEqual(untaken(after), ['F'], 'the step has ended and the follow-up is still open: it is named');
  const due1 = due(after).filter((c) => c.step === 'follow_up');
  assert.deepStrictEqual(due1, [], 'the plan has no follow_up step due for it: the stall is the orchestrator\'s');
});

// ---- the stale read: tasks read before the assignment, steps after the step ended ----
// The snapshot below is exactly that: F open (read before the step assigned it) and the step over with `row_ref: task:F` (read after). The wake is decided on it;
// before it leaves, the tasks it names are read again, and `now` says what the store holds at that moment.
const stale = () => snapOf([stepRow({ outcome: 'done', finished_at: 901, row_ref: 'task:F' })]);
const storeOf = (byId) => ({ task: { get: async ({ task_id }) => { const v = byId[task_id]; if (v instanceof Error) throw v; return v; } } });
const assignedF = { id: 'F', state: 'assigned', lease: { id: 'l1', holder: 'coder-a', holder_role: 'worker', released_at: null, expired: false } };
const openF = { id: 'F', state: 'open', lease: null };

test('the stale read, the soak\'s order: the step assigned the task between the two reads, so the wake is dropped before it leaves', async () => {
  const w = createStallWatcher({ core: storeOf({ F: assignedF }), runId: RUN });
  const first = w.poll(handBack('rv', ['R']), stale());
  assert.strictEqual(first.length, 1, 'decided on the stale rows, the wake names F');
  assert.deepStrictEqual(await w.settle(first), [], 'the re-read finds F assigned: nothing is sent');
  assert.deepStrictEqual(w.record().raised, [], 'and nothing is recorded as raised');
  const again = createStallWatcher({ core: storeOf({ F: assignedF }), runId: RUN });
  assert.deepStrictEqual(await again.pollSettled(handBack('rv', ['R']), stale()), []);
});

test('the opposite: the re-read finds the task still open, so the wake is sent once, as it was', async () => {
  const w = createStallWatcher({ core: storeOf({ F: openF }), runId: RUN });
  const plain = createStallWatcher({ core: null, runId: RUN }).poll(handBack('rv', ['R']), stale());
  const out = await w.pollSettled(handBack('rv', ['R']), stale());
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].task_ids, ['F']);
  assert.strictEqual(out[0].text, plain[0].text, 'the same text, byte for byte');
  assert.deepStrictEqual(await w.pollSettled(new Map(), stale()), [], 'once');
});

test('a wake naming two tasks of which one got assigned names only the other, and says so in its own words', async () => {
  const G = task({ id: 'G', seq: 13, policy: null, policy_rev: null, policy_made: true, depends_on: ['W'], follows_up: { review_id: 'R', review_ids: ['R'], task_id: 'W', root: 'W' } });
  const snap = { ...stale(), tasks: [...stale().tasks, G] };
  const w = createStallWatcher({ core: storeOf({ F: assignedF, G: { id: 'G', state: 'open', lease: null } }), runId: RUN });
  const first = w.poll(handBack('rv', ['R']), snap);
  assert.deepStrictEqual(first[0].task_ids, ['F', 'G']);
  assert.match(first[0].text, /2 open tasks nobody is assigned, no policy step due: F, G\.$/);
  const out = await w.settle(first);
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].task_ids, ['G']);
  assert.match(out[0].text, /1 open task nobody is assigned, no policy step due: G\.$/);
  assert.deepStrictEqual(w.record().raised.map((r) => r.task_ids), [['G']]);
});

test('a re-read that fails keeps the wake: the task stays named, because a possibly late wake is better than a stall nobody hears', async () => {
  const w = createStallWatcher({ core: storeOf({ F: Object.assign(new Error('store unreachable'), { code: 'E_INTERNAL' }) }), runId: RUN });
  const out = await w.pollSettled(handBack('rv', ['R']), stale());
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].task_ids, ['F']);
  const gone = createStallWatcher({ core: storeOf({ F: null }), runId: RUN });
  assert.strictEqual((await gone.pollSettled(handBack('rv', ['R']), stale())).length, 1, 'a task the re-read cannot find stays named too');
});

test('only the hand-back wake is re-read: a time wake is left as it was', async () => {
  const w = createStallWatcher({ core: storeOf({ F: assignedF }), runId: RUN });
  const timeWake = { event: 'stalled', worker_id: `stall-time:${RUN}:abc`, task_ids: ['F'], text: 't' };
  assert.deepStrictEqual(await w.settle([timeWake]), [timeWake]);
});
