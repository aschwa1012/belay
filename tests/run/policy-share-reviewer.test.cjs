'use strict';
require('../helpers/tmp.cjs');
// policy-share-reviewer.test.cjs — tasks whose plans' review steps carry one `share` label use ONE plan-spawned reviewer: it is spawned by the first task to reach
// review, each task still gets its own review task and verdict, a busy reviewer is queued behind, it is not retired while a task of the label can still reach review,
// and a label has its own reviewer. The core is the scripted stand-in of policy-multi-env.cjs; the executor, the plan steps and the retire rule are the real ones.

const test = require('node:test');
const assert = require('node:assert');
const { RUN, task, rel, by, review, work, refuted, holds, idle, store } = require('./policy-multi-env.cjs');

const SHARE = (label) => ({ review: { spawn: { agent_type: 'reviewer' }, share: label } });
const FULL = (label) => ({ ...SHARE(label), fix: 'builder', re_review: 'refuter' });
const pairs = (out) => out.steps.map((x) => [x.step, x.task_id, x.outcome]);

// A stand-in store whose review tasks are made and leased the way the real core does: `create` writes the review task, a spawn or an assign leases it.
function rig({ plans, workers = [idle('b1')] }) {
  const tasks = Object.entries(plans).map(([id, plan]) => work(id, null, { policy: plan, handoff: by('b1'), worktree: { path: `C:/wt/${id}` } }));
  const s = store({ tasks, workers });
  s.spawned = []; s.stops = []; s.restarts = [];
  let n = 0;
  const lease = (id, holder) => { const t = s.tasks.find((x) => x.id === id); t.lease = { id: `L${++n}`, holder, expired: false }; t.state = 'leased'; return t.lease; };
  s.script.create = (a) => {
    const id = a.depends_on[0].startsWith('F-') ? `RR-${a.depends_on[0]}` : `R-${a.depends_on[0]}`;
    const r = task(id, { state: 'open', depends_on: a.depends_on, acceptance: { verdict: true }, policy_made: true });
    s.tasks.push(r);
    return { id, seq: r.seq };
  };
  s.script.assign = (a) => ({ delivered: { sent: true }, new_lease: lease(a.task_id, a.worker_id) });
  s.script.fix = (a, judged) => { const f = task(`F-${judged}`, { state: 'open', repairs: judged, policy_made: true }); s.tasks.push(f); return { id: f.id, seq: f.seq }; };
  s.spawnFor = () => async (a) => { s.spawned.push(a); s.workers.push({ ...idle(a.worker_id), worktree: a.worktree, agent_type: 'reviewer' }); lease(a.task_id, a.worker_id); return { id: a.worker_id }; };
  s.exec2 = (extra = {}) => s.exec({ spawnFor: s.spawnFor, stopWorker: async (id, o) => { s.stops.push(id); s.workers.find((w) => w.id === id).state = 'stopped'; }, ...extra });
  s.by = (id) => s.tasks.find((t) => t.id === id);
  // The reviewer hands back its verdict on `workId`: the review is done (holds) or released (refuted), the lease is free.
  s.verdict = (workId, who, holdsIt) => {
    const R = s.by(`R-${workId}`) || s.by(`RR-F-${workId}`);
    const done = review(R.id, R.depends_on, { rv: who, holds: holdsIt });
    Object.assign(R, done, { seq: R.seq, lease: null });
    const w = s.by(workId);
    w.review = holdsIt ? holds(R.id) : refuted(R.id);
    return R;
  };
  return s;
}

test('three tasks with one label: one reviewer, three review tasks, three verdicts, no retire between, retired after the last', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api'), W3: SHARE('api') } });
  const e = s.exec2();
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W1', 'done']], 'the first to reach review spawns the reviewer; the others wait for it');
  assert.strictEqual(s.spawned.length, 1);
  const rev = s.spawned[0].worker_id;
  assert.match(rev, /^rev-/);
  assert.strictEqual(s.spawned[0].worktree, 'C:/wt/W1', 'in that task\'s tree');
  assert.strictEqual(s.rows.length, 1, 'the other two have no claim yet: a reviewer being spawned is waited for, not spawned twice');
  assert.strictEqual(s.rows[0].worker_id, rev, 'the claim names the reviewer: that is where the label\'s reviewer is read back');
  // The reviewer is busy with W1's review: W2 and W3 queue behind it, each with its own wait row, and nothing is spawned.
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'skipped'], ['review', 'W3', 'skipped']]);
  for (const r of s.rows.slice(1)) assert.match(r.error, new RegExp(`^E_NOT_NOW: waiting for reviewer ${rev}, busy with task R-W1,`));
  assert.strictEqual(s.spawned.length, 1);
  // Verdict one: W2's review is taken (the wait row reopened), W3 waits behind it. The reviewer is not retired though W1 is finished.
  s.verdict('W1', rev, true);
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'done'], ['review', 'W3', 'skipped']]);
  assert.deepStrictEqual(s.stops, [], 'W1 is finished but W2 and W3 can still reach review: not retired');
  assert.strictEqual(s.by('R-W2').lease.holder, rev, 'W2\'s own review task is the reviewer\'s');
  s.verdict('W2', rev, true);
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W3', 'done']]);
  assert.deepStrictEqual(s.stops, [], 'W3 can still reach review');
  s.verdict('W3', rev, true);
  await e.tick();
  assert.deepStrictEqual(s.stops, [rev], 'retired once, after the last');
  assert.strictEqual(s.spawned.length, 1, 'one reviewer for all three');
  const reviews = s.tasks.filter((t) => t.acceptance && t.acceptance.verdict === true);
  assert.deepStrictEqual(reviews.map((r) => [r.id, r.depends_on]), [['R-W1', ['W1']], ['R-W2', ['W2']], ['R-W3', ['W3']]], 'each task has its own review task');
  assert.deepStrictEqual(s.exceptions(), []);
  s.noneStarted();
});

test('a second label has its own reviewer; a task with no label is unchanged', async () => {
  const s = rig({ plans: { A1: SHARE('a'), A2: SHARE('a'), B1: SHARE('b'), P: { review: { spawn: { agent_type: 'reviewer' } } } } });
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out).sort(), [['review', 'A1', 'done'], ['review', 'B1', 'done'], ['review', 'P', 'done']]);
  const ids = s.spawned.map((x) => x.worker_id);
  assert.strictEqual(new Set(ids).size, 3, 'a reviewer per label and one for the task with none');
  assert.strictEqual(s.rows.find((r) => r.task_id === 'A2'), undefined, 'A2 waits for its label\'s reviewer');
});

test('a refuted task gets its fix, and its re-review goes to the SAME shared reviewer', async () => {
  const s = rig({ plans: { W1: FULL('api'), W2: FULL('api') } });
  const e = s.exec2();
  await e.tick();
  const rev = s.spawned[0].worker_id;
  s.verdict('W1', rev, true);
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'done']]);
  s.verdict('W2', rev, false);
  assert.deepStrictEqual(pairs(await e.tick()), [['fix', 'W2', 'done']]);
  assert.strictEqual(s.by('F-W2').lease.holder, 'b1', 'the fix goes to the builder');
  Object.assign(s.by('F-W2'), { state: 'done', lease: null, handoff: by('b1'), results: rel(), worktree: { path: 'C:/wt/W2' } });
  assert.deepStrictEqual(pairs(await e.tick()), [['re_review', 'W2', 'done']]);
  assert.strictEqual(s.by('RR-F-W2').lease.holder, rev, 'the re-review is the reviewer that refuted it');
  assert.strictEqual(s.spawned.length, 1, 'no second reviewer was spawned');
  assert.deepStrictEqual(s.stops, [], 'and the reviewer is still wanted');
  assert.deepStrictEqual(s.exceptions(), []);
});

test('the shared reviewer busy: the second review queues with no time bound and is taken when it frees', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  const e = s.exec2();
  await e.tick();
  const rev = s.spawned[0].worker_id;
  assert.strictEqual((await e.tick()).steps[0].outcome, 'skipped');
  const row = s.rows[1];
  row.error = row.error.replace(/waiting since \d+/, `waiting since ${Date.now() - 3 * 24 * 60 * 60 * 1000}`);
  const rows = s.rows.length;
  for (let i = 0; i < 3; i++) assert.deepStrictEqual((await e.tick()).steps, [], 'still queued: nothing claimed again');
  assert.strictEqual(s.rows.length, rows);
  assert.deepStrictEqual(s.exceptions(), []);
  s.verdict('W1', rev, true);
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'done']]);
  assert.strictEqual(s.rows.filter((r) => r.step === 'review' && r.task_id === 'W2').length, 1, 'one row for the whole wait');
});

test('the reviewer belay stopped between reviews is brought back; a dead one is restarted too; one the operator stopped, or one whose restart fails, is an exception that names the way on', async () => {
  const mk = (over) => {
    const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
    return s;
  };
  for (const [what, stopped_by, brought] of [['idle_stop', 'idle_stop', true], ['retire', 'retire', true], ['operator', 'operator', false]]) {
    const s = mk();
    const e = s.exec2({ restartWorker: async (id) => { s.restarts.push(id); Object.assign(s.workers.find((w) => w.id === id), { state: 'idle', pid_alive: true }); return {}; } });
    await e.tick();
    const rev = s.spawned[0].worker_id;
    s.verdict('W1', rev, true);
    Object.assign(s.workers.find((w) => w.id === rev), { state: 'stopped', pid_alive: false, stopped_by });
    const out = await e.tick();
    if (brought) {
      assert.deepStrictEqual(pairs(out), [['review', 'W2', 'done']], what);
      assert.deepStrictEqual(s.restarts, [rev], `${what}: restarted on its session`);
      assert.strictEqual(s.by('R-W2').lease.holder, rev);
    } else {
      assert.deepStrictEqual(pairs(out), [['review', 'W2', 'exception']], what);
      assert.match(s.exceptions()[0].error, new RegExp(`reviewer ${rev} stopped by operator; lifted by plan amend, or a review;`)); // the judged work is done: an assign of it is refused
      assert.deepStrictEqual(s.restarts, []);
    }
    assert.strictEqual(s.spawned.length, 1, `${what}: no second reviewer in its place`);
  }
  // A dead reviewer is restarted on its session as a fix round's builder is.
  const k = mk();
  const ke = k.exec2({ restartWorker: async (id) => { k.restarts.push(id); Object.assign(k.workers.find((w) => w.id === id), { state: 'idle', pid_alive: true }); return {}; } });
  await ke.tick();
  const krev = k.spawned[0].worker_id;
  k.verdict('W1', krev, true);
  Object.assign(k.workers.find((w) => w.id === krev), { state: 'dead', pid_alive: false });
  assert.deepStrictEqual(pairs(await ke.tick()), [['review', 'W2', 'done']]);
  assert.deepStrictEqual(k.restarts, [krev]);
  // A restart that fails (its home tree removed, or the process will not start) is an exception that says how to go on, and no fresh reviewer takes its place.
  const d = mk();
  const e = d.exec2({ restartWorker: async () => { throw Object.assign(new Error('the worktree was removed'), { code: 'E_NOT_FOUND' }); } });
  await e.tick();
  const rev = d.spawned[0].worker_id;
  d.verdict('W1', rev, true);
  Object.assign(d.workers.find((w) => w.id === rev), { state: 'dead', pid_alive: false });
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'exception']]);
  assert.match(d.exceptions()[0].error, /a shared reviewer is not replaced by a fresh one/);
  assert.match(d.exceptions()[0].error, /amend this task's plan to a review spawn without share .*or name a worker with review: \{ worker \}/);
  assert.strictEqual(d.spawned.length, 1);
});

test('a spawn that fails does not strand the label: the next task of the label spawns the reviewer', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api'), W3: SHARE('api') } });
  let fail = true;
  const spawnFor = s.spawnFor;
  const e = s.exec2({ spawnFor: (c) => async (a) => { if (fail) { fail = false; throw Object.assign(new Error('no capacity'), { code: 'E_BUSY' }); } return spawnFor(c)(a); } });
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W1', 'exception']]);
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'done']], 'W2 is elected in the next pass');
  assert.strictEqual(s.spawned.length, 1);
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W3', 'skipped']], 'and W3 queues behind that reviewer');
});

test('a halted task is not elected to spawn: the label goes on without it', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  s.rows.push({ seq: 50, run_id: RUN, task_id: 'W1', step: 'integrate', trigger_table: 'task', trigger_id: 'W1', trigger_seq: s.by('W1').seq, policy_rev: 1, outcome: 'exception', error: 'E_BUSY: a merge failed', row_ref: null, worker_id: null, turn: null, at: 1, finished_at: 2 });
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out), [['review', 'W2', 'done']]);
  assert.strictEqual(s.spawned[0].worktree, 'C:/wt/W2');
});

test('the label is the one a claim was made under: amending the spawner later does not move the label\'s reviewer', async () => {
  for (const [what, policy] of [['to another label', SHARE('b')], ['to no label', { review: { spawn: { agent_type: 'reviewer' } } }]]) {
    const s = rig({ plans: { W1: SHARE('a'), W2: SHARE('a'), B1: SHARE('b') } });
    const e = s.exec2();
    await e.tick();
    const ra = s.spawned.find((x) => x.task_id === 'R-W1' || x.worktree === 'C:/wt/W1').worker_id;
    s.by('W1').policy = policy; s.by('W1').policy_rev = 2; // the orchestrator changes its mind after W1's review was claimed
    s.verdict('W1', ra, true);
    await e.tick();
    assert.strictEqual(s.by('R-W2').lease.holder, ra, `${what}: label a's reviewer is still the one its claim spawned`);
    if (what === 'to another label') assert.notStrictEqual(s.by('R-B1') && s.by('R-B1').lease && s.by('R-B1').lease.holder, ra, 'label b has a reviewer of its own');
    assert.strictEqual(s.spawned.length, 2, `${what}: a for W1 and W2, one for b's first task, none more`);
    s.verdict('W2', ra, true);
    await e.tick();
    assert.ok(s.stops.includes(ra), `${what}: retired once no unfinished task carries label a`);
  }
});

test('a spawn that has become a hand-over after its claim backs off instead of spawning a second reviewer', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  s.by('W1').state = 'open'; // only W2 is ready for review
  const claim = s.core.policy.claim;
  s.core.policy.claim = async (a) => { // another writer finishes the label's spawn between W2's claim and its recheck
    const out = await claim(a);
    if (a.task_id === 'W2' && !s.rows.some((r) => r.task_id === 'W1')) s.rows.push({ seq: 77, run_id: RUN, task_id: 'W1', step: 'review', trigger_table: 'task', trigger_id: 'W1', trigger_seq: s.by('W1').seq, outcome: 'done', row_ref: 'task:R-W1', worker_id: 'rev-other', share: 'api' });
    return out;
  };
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out), [['review', 'W2', 'skipped']]);
  assert.match(s.rows.find((r) => r.task_id === 'W2').error, /^E_NOT_NOW: the label api has a reviewer since the claim/);
  assert.strictEqual(s.spawned.length, 0, 'no second reviewer');
});

test('a claim made under no label is not a label\'s reviewer', () => {
  const RS = require('../../src/core/review-share.cjs');
  const row = { seq: 1, step: 'review', outcome: 'done', worker_id: 'rev-x', share: null };
  assert.strictEqual(RS.fromSteps([row]).size, 0);
  assert.deepStrictEqual([...RS.fromSteps([row, { ...row, seq: 2, worker_id: 'rev-y', share: 'api' }])], [['api', { worker: 'rev-y', outcome: 'done' }]]);
});

test('a reviewer still being spawned for the label is waited for: the other tasks are not candidates that pass', () => {
  const { due } = require('../../src/run/policy-exec.cjs');
  const tasks = ['W1', 'W2'].map((id) => work(id, null, { policy: SHARE('api'), handoff: by('b1'), worktree: { path: `C:/wt/${id}` } }));
  const started = { seq: 1, run_id: RUN, task_id: 'W1', step: 'review', trigger_table: 'task', trigger_id: 'W1', trigger_seq: tasks[0].seq, outcome: 'started', worker_id: 'rev-x', share: 'api' };
  const reviews = (steps) => due({ runId: RUN, tasks, integrations: [], steps }).filter((c) => c.step === 'review');
  assert.deepStrictEqual(reviews([started]).map((c) => c.task_id), [], 'W1 is being claimed and W2 waits for its reviewer');
  const out = reviews([{ ...started, outcome: 'done' }]);
  assert.deepStrictEqual(out.filter((c) => c.task_id !== 'W1').map((c) => [c.task_id, c.worker, c.review.share]), [['W2', 'rev-x', 'api']], 'once it exists W2 is handed to it');
});

test('a plan without a label behaves as before: a reviewer per task, retired with its own task', async () => {
  const s = rig({ plans: { W1: { review: { spawn: { agent_type: 'reviewer' } } }, W2: { review: { spawn: { agent_type: 'reviewer' } } } } });
  const e = s.exec2();
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W1', 'done'], ['review', 'W2', 'done']]);
  assert.strictEqual(new Set(s.spawned.map((x) => x.worker_id)).size, 2);
  const [a] = s.spawned.map((x) => x.worker_id);
  s.verdict('W1', a, true);
  await e.tick();
  assert.deepStrictEqual(s.stops, [a], 'W1\'s reviewer is retired with W1');
});

test('a shared reviewer that is still starting is waited for: nothing is assigned to it, and the review is handed over once it is up', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  const e = s.exec2();
  await e.tick();
  const rev = s.spawned[0].worker_id;
  s.verdict('W1', rev, true);
  Object.assign(s.workers.find((w) => w.id === rev), { state: 'starting', pid_alive: true });
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'skipped']]);
  assert.match(s.rows.find((r) => r.task_id === 'W2').error, /^E_NOT_NOW: .* is starting and is not up yet/);
  assert.strictEqual(s.by('R-W2'), undefined, 'no review task was made and nothing was assigned');
  s.workers.find((w) => w.id === rev).state = 'idle';
  assert.deepStrictEqual(pairs(await e.tick()), [['review', 'W2', 'done']]);
  assert.strictEqual(s.by('R-W2').lease.holder, rev);
});
