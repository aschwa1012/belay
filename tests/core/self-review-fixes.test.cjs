'use strict';
// self-review-fixes.test.cjs — "a worker never reviews its own work" covers the work AND everything written to repair it
// (src/core/review-cover.cjs). Real core against a sandbox store: the writer of a fix is refused a review of the fixed work at
// task.assign, at the check made at evaluate, and in a multi-task review; the plan's allowed flows still pass.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { unitOf } = require('../../src/core/review-cover.cjs');

const { openCore } = core('index.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

let dir, orch;
const closers = [];
const asWorker = new Map();
before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, max_fix_rounds: 9, fix_hard_cap: 20, fix_hard_cap_source: 'run spec' });
});
after(async () => {
  for (const c of closers) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

async function worker(id) {
  if (asWorker.has(id)) return asWorker.get(id);
  await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now() });
  const c = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id }), embed: false });
  closers.push(c);
  asWorker.set(id, c);
  return c;
}
async function handBack(taskId, workerId, result) {
  const w = await worker(workerId);
  const a = await orch.task.assign({ task_id: taskId, worker_id: workerId });
  return w.lease.release({ lease_id: a.new_lease.id, reason: 'done', ...(result ? { result } : {}) });
}
const done = async (id) => assert.strictEqual((await orch.task.evaluate({ task_id: id, worktree: dir })).state, 'done');
async function work(label, by) {
  const t = await orch.task.create({ spec: `work ${label}`, acceptance: PASS });
  await handBack(t.id, by);
  await done(t.id);
  return t;
}
async function fix(of, by, label) {
  const f = await orch.task.create({ spec: `fix ${label}`, acceptance: PASS, repairs: of });
  await handBack(f.id, by);
  await done(f.id);
  return f;
}
const review = (deps) => orch.task.create({ spec: 'review', depends_on: deps, acceptance: { verdict: true } });
const selfReview = (heldTask, reviewed) => (e) => {
  assert.strictEqual(e.code, 'E_SELF_REVIEW', `${e.code}: ${e.message}`);
  assert.strictEqual(e.detail.held_task_id, heldTask);
  assert.strictEqual(e.detail.reviewed_task_id, reviewed);
  assert.match(e.message, new RegExp(heldTask));
  return true;
};

test('assign: the writer of a fix is refused a review of the fixed work, named, and nothing is written', async () => {
  const x = await work('a', 'builder-a');
  const f = await fix(x.id, 'fixer-a', 'a');
  const r = await review([x.id]);
  for (const check_only of [false, true]) await assert.rejects(orch.task.assign({ task_id: r.id, worker_id: 'fixer-a', check_only }), selfReview(f.id, x.id));
  const row = await orch.task.get({ task_id: r.id });
  assert.deepStrictEqual([row.state, row.lease], ['open', null]);
  await worker('judge-a');
  assert.strictEqual((await orch.task.assign({ task_id: r.id, worker_id: 'judge-a' })).task.state, 'assigned');
});

test('assign: a fix of a fix is covered too, and so is a review of a fix against the writer of the work it fixes', async () => {
  const x = await work('b', 'builder-b');
  const f1 = await fix(x.id, 'fixer-b1', 'b1');
  const f2 = await fix(f1.id, 'fixer-b2', 'b2');
  const r = await review([x.id]);
  await assert.rejects(orch.task.assign({ task_id: r.id, worker_id: 'fixer-b2' }), selfReview(f2.id, x.id));
  await assert.rejects(orch.task.assign({ task_id: r.id, worker_id: 'fixer-b1' }), selfReview(f1.id, x.id));
  const rf = await review([f2.id]);
  await assert.rejects(orch.task.assign({ task_id: rf.id, worker_id: 'builder-b' }), selfReview(x.id, f2.id));
  await assert.rejects(orch.task.assign({ task_id: rf.id, worker_id: 'fixer-b1' }), selfReview(f1.id, f2.id));
});

test('assign: a conflict fix the plan made (a policy-stamped fix that repairs the work) is covered like any fix', async () => {
  const x = await work('c', 'builder-c');
  const f = await orch.task.create({ spec: 'resolve the conflict', acceptance: PASS, repairs: x.id });
  await handBack(f.id, 'conflict-c');
  const r = await review([x.id]);
  await assert.rejects(orch.task.assign({ task_id: r.id, worker_id: 'conflict-c' }), selfReview(f.id, x.id));
});

test('multi-task review: the writer of a fix of any covered task is refused, at assign', async () => {
  const x = await work('d1', 'builder-d1');
  const y = await work('d2', 'builder-d2');
  const f = await fix(y.id, 'fixer-d', 'd');
  const r = await review([x.id, y.id]);
  await assert.rejects(orch.task.assign({ task_id: r.id, worker_id: 'fixer-d' }), selfReview(f.id, y.id));
  await assert.rejects(orch.task.assign({ task_id: r.id, worker_id: 'builder-d1' }), selfReview(x.id, x.id));
  await worker('judge-d');
  assert.strictEqual((await orch.task.assign({ task_id: r.id, worker_id: 'judge-d' })).task.state, 'assigned');
});

test('evaluate: a verdict from a worker that wrote a fix of the work is not executable, named; a multi-task review is checked per covered task', async () => {
  const x = await work('e1', 'builder-e1');
  const y = await work('e2', 'builder-e2');
  const r = await review([x.id, y.id]);
  const v = { verdicts: { [x.id]: { verdict: 'holds', findings: [] }, [y.id]: { verdict: 'holds', findings: [] } }, summary: 'read both' };
  await handBack(r.id, 'late-fixer', v);
  // late-fixer held nothing when the review was assigned; it then takes a fix of y (an orchestrator's hand-made assign)
  await fix(y.id, 'late-fixer', 'e');
  const ev = await orch.task.evaluate({ task_id: r.id, worktree: dir });
  assert.notStrictEqual(ev.state, 'done');
  const c = ev.results.checks.find((k) => k.kind === 'verdict');
  assert.strictEqual(c.executable, false);
  assert.match(c.detail.reason, /late-fixer held lease .* a fix or follow-on of .*a worker cannot judge its own work/);
});

test('evaluate: a verdict from a worker that wrote only unrelated work still passes', async () => {
  const x = await work('f', 'builder-f');
  const r = await review([x.id]);
  await handBack(r.id, 'judge-f', { verdict: 'holds', summary: 'read it', findings: [] });
  await work('f-other', 'judge-f'); // unrelated work by the judge, afterwards
  assert.strictEqual((await orch.task.evaluate({ task_id: r.id, worktree: dir })).state, 'done');
});

test('allowed: the reviewer that refuted the work re-reviews it after a fix it did not write, and may review the fix', async () => {
  const x = await work('g', 'builder-g');
  const r1 = await review([x.id]);
  await handBack(r1.id, 'judge-g', { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', clause: 'a', note: 'n' }] });
  await orch.task.evaluate({ task_id: r1.id, worktree: dir });
  const f = await fix(x.id, 'fixer-g', 'g');
  const r2 = await review([f.id]);
  assert.strictEqual((await orch.task.assign({ task_id: r2.id, worker_id: 'judge-g' })).task.state, 'assigned');
  const r3 = await review([x.id]);
  assert.strictEqual((await orch.task.assign({ task_id: r3.id, worker_id: 'judge-g' })).task.state, 'assigned');
});

test('fix_from_review { worker_id }: the worker the fix is leased to is refused the later review of the fixed work', async () => {
  const x = await work('h', 'builder-h');
  const r1 = await review([x.id]);
  await handBack(r1.id, 'judge-h', { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', clause: 'a', note: 'n' }] });
  await orch.task.evaluate({ task_id: r1.id, worktree: dir });
  await worker('taker-h');
  const made = await orch.task.fixFromReview({ review_id: r1.id, worker_id: 'taker-h' });
  const r2 = await review([x.id]);
  await assert.rejects(orch.task.assign({ task_id: r2.id, worker_id: 'taker-h' }), selfReview(made.id, x.id));
});

test('unitOf: the work, its fix chain and a task sharing its branch, never a follow-up in the tree, a review or an unrelated task; a follow-up\'s unit is the whole branch', () => {
  const wt = (b) => ({ repo: 'C:/r', branch: b });
  const tasks = [
    { id: 'X', worktree: wt('b1') },
    { id: 'F', repairs: 'X', worktree: wt('b1') },
    { id: 'FF', repairs: 'F' },
    { id: 'C', worktree: wt('b1') },                                  // a conflict fix made with tree_of: no repairs, same branch
    { id: 'U', worktree: { repo: 'c:\\R', branch: 'b1' } },           // the same branch spelled another way
    { id: 'FU', follows_up: { task_id: 'X' }, worktree: wt('b1') },   // a follow-up worked in the work's tree
    { id: 'FUF', repairs: 'FU', worktree: wt('b1') },
    { id: 'R', depends_on: ['X'], acceptance: { verdict: true }, worktree: wt('b1') },
    { id: 'Z', worktree: wt('b2') },
  ];
  assert.deepStrictEqual([...unitOf(tasks, ['X']).keys()].sort(), ['C', 'F', 'FF', 'U', 'X']);
  assert.deepStrictEqual([...unitOf(tasks, ['F']).keys()].sort(), ['C', 'F', 'FF', 'U', 'X']);
  // The old assertion here was ['FU', 'FUF'] (a follow-up's unit stopped at its own chain). That was wrong: the follow-up's merge carries every
  // commit on its branch, so a worker that wrote any same-branch task could be the follow-up's only reviewer. Every other non-review task
  // on the branch now counts for a follow-up, the work's own chain included.
  assert.deepStrictEqual([...unitOf(tasks, ['FU']).keys()].sort(), ['C', 'F', 'FF', 'FU', 'FUF', 'U', 'X']);
  assert.deepStrictEqual([...unitOf(tasks, ['X', 'Z']).keys()].sort(), ['C', 'F', 'FF', 'U', 'X', 'Z']);
});
