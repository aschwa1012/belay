'use strict';
require('../helpers/tmp.cjs');
// policy-share-builder.test.cjs — tasks whose plans' build spawns carry one `share` label use ONE plan-spawned builder: the first task to be built spawns it (once, from a home
// folder), the others are handed to it in turn with a tree of their own, it is not closed while a task of the label is unfinished, it is brought back once if it dies and never
// replaced by a fresh one, and a label for build and for review are two pools. No process: the core is the scripted stand-in of policy-multi-env.cjs; the executor, the plan steps and
// the retire rule are the real ones.

const test = require('node:test');
const assert = require('node:assert');
const { RUN, task, rel, by, holds, refuted, review, idle, store } = require('./policy-multi-env.cjs');
const BS = require('../../src/core/build-share.cjs');
const BSR = require('../../src/run/build-share-run.cjs');
const PP = require('../../src/core/policy-plan.cjs');

const SHARE = (label, spawn = {}) => ({ build: { spawn: { agent_type: 'coder', ...spawn }, share: label } });
const pairs = (out) => out.steps.filter((x) => x.step === 'build').map((x) => [x.task_id, x.outcome]);

function rig({ plans, workers = [] }) {
  const tasks = Object.entries(plans).map(([id, plan]) => task(id, { policy: plan, policy_rev: 1, worktree: { path: `C:/wt/${id}` } }));
  const s = store({ tasks, workers });
  s.spawned = []; s.stops = []; s.restarts = [];
  let n = 0;
  const lease = (id, holder) => { const t = s.tasks.find((x) => x.id === id); t.lease = { id: `L${++n}`, holder, expired: false }; t.state = 'assigned'; return t.lease; };
  s.script.assign = (a) => a.check_only ? { check_only: true } : ({ delivered: { sent: true }, new_lease: lease(a.task_id, a.worker_id) }); // a check_only assign writes nothing
  s.spawnFor = () => async (a) => { s.spawned.push(a); s.workers.push({ ...idle(a.worker_id), worktree: `C:/data/workers/${a.worker_id}/home`, agent_type: 'coder' }); const l = lease(a.task_id, a.worker_id); return { id: a.worker_id, lease_id: l.id }; };
  s.exec2 = (extra = {}) => s.exec({ spawnFor: s.spawnFor, stopWorker: async (id) => { s.stops.push(id); s.workers.find((w) => w.id === id).state = 'stopped'; }, ...extra });
  s.by = (id) => s.tasks.find((t) => t.id === id);
  // The builder hands the task back and its work is finished (the plan merges nothing here, so a review that holds finishes it).
  s.finish = (id, who) => Object.assign(s.by(id), { state: 'done', lease: null, handoff: by(who), review: holds('R') });
  return s;
}

test('three tasks with one label: one builder spawned once, the others handed to it in turn each in its own tree, closed only after the last', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api'), W3: SHARE('api') } });
  const e = s.exec2();
  assert.deepStrictEqual(pairs(await e.tick()), [['W1', 'done']], 'one task spawns the builder; the others wait for it');
  assert.strictEqual(s.spawned.length, 1);
  const b = s.spawned[0].worker_id;
  assert.match(b, /^bld-/);
  assert.strictEqual(s.spawned[0].worktree, 'C:/wt/W1', 'for the first task, in its tree (the run manager starts it in a home folder: a Claude Code worker with a task in its own tree)');
  assert.strictEqual(s.rows[0].worker_id, b);
  assert.strictEqual(s.rows[0].share, 'api', 'the claim records the label: that is where the label\'s builder is read back');
  // the builder holds W1: W2 and W3 queue behind it, nothing is spawned
  assert.deepStrictEqual(pairs(await e.tick()), [['W2', 'skipped'], ['W3', 'skipped']]);
  for (const r of s.rows.slice(1)) assert.match(r.error, new RegExp(`^E_NOT_NOW: waiting for builder ${b}, busy with task W1,`));
  assert.strictEqual(s.spawned.length, 1);
  assert.deepStrictEqual(s.stops, []);
  // W1 is handed back and finished: W2 is handed to the same builder, W3 waits; the builder is not closed
  s.finish('W1', b);
  assert.deepStrictEqual(pairs(await e.tick()), [['W2', 'done'], ['W3', 'skipped']]);
  assert.strictEqual(s.by('W2').lease.holder, b);
  assert.deepStrictEqual(s.calls.filter((c) => c.m === 'task.assign' && c.step != null).map((c) => [c.args.task_id, c.args.worker_id]), [['W2', b]]);
  assert.deepStrictEqual(s.stops, [], 'W1 is finished but W2 and W3 are not: the builder stays');
  s.finish('W2', b);
  assert.deepStrictEqual(pairs(await e.tick()), [['W3', 'done']]);
  assert.deepStrictEqual(s.stops, []);
  s.finish('W3', b);
  await e.tick();
  assert.deepStrictEqual(s.stops, [b], 'closed once, after the last');
  assert.strictEqual(s.spawned.length, 1, 'one builder for all three');
  assert.deepStrictEqual(s.exceptions(), []);
  s.noneStarted();
});

test('a fix of a refuted task on the label goes back to the shared builder, waiting while it holds another task', async () => {
  const plan = { ...SHARE('api'), fix: 'builder' };
  const s = rig({ plans: { A: plan, B: plan } });
  s.script.fix = (a, judged) => { const f = task(`F-${judged}`, { state: 'open', repairs: judged, policy_made: true, worktree: { path: `C:/wt/${judged}` } }); s.tasks.push(f); return { id: f.id, seq: f.seq }; };
  const e = s.exec2();
  await e.tick();
  const b = s.spawned[0].worker_id;
  // A is handed back and refuted while the builder is already on B
  s.by('B').state = 'assigned'; s.by('B').lease = { id: 'LB', holder: b, expired: false };
  Object.assign(s.by('A'), { state: 'done', lease: null, handoff: by(b), results: rel(), review: refuted('R-A') });
  s.tasks.push(review('R-A', ['A'], { holds: false }));
  const fixPairs = (out) => out.steps.filter((x) => x.step === 'fix').map((x) => [x.task_id, x.outcome]);
  const first = await e.tick();
  assert.deepStrictEqual(fixPairs(first), [['A', 'skipped']]);
  assert.match(s.rows.find((r) => r.step === 'fix').error, new RegExp(`^E_NOT_NOW: waiting for builder ${b}, busy with task B,`));
  Object.assign(s.by('B'), { state: 'done', lease: null, handoff: by(b), results: rel() }); // the builder is free
  assert.deepStrictEqual(fixPairs(await e.tick()), [['A', 'done']]);
  assert.strictEqual(s.by('F-A').lease.holder, b, 'the fix is the label builder');
  assert.strictEqual(s.spawned.length, 1, 'no second builder');
  assert.deepStrictEqual(s.exceptions(), []);
});

test('a cancelled task of the label does not keep the builder', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  const e = s.exec2();
  await e.tick();
  const b = s.spawned[0].worker_id;
  s.by('W2').state = 'cancelled';
  s.finish('W1', b);
  await e.tick();
  assert.deepStrictEqual(s.stops, [b], 'W1 finished, W2 cancelled: nothing is left for it');
});

test('a second label has its own builder; a task with no label is unchanged', async () => {
  const s = rig({ plans: { A1: SHARE('a'), A2: SHARE('a'), B1: SHARE('b'), P: { build: { spawn: { agent_type: 'coder' } } } } });
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out).sort(), [['A1', 'done'], ['B1', 'done'], ['P', 'done']]);
  assert.strictEqual(s.spawned.length, 3, 'a, b and the unlabelled task each have a builder');
  assert.strictEqual(new Set(s.spawned.map((x) => x.worker_id)).size, 3);
});

test('a label for build and the same word for review are two pools: a worker never reviews the work it built', () => {
  const plan = { build: { spawn: { agent_type: 'coder' }, share: 'x' }, review: { spawn: { agent_type: 'reviewer' }, share: 'x' } };
  const steps = [{ seq: 1, step: 'build', outcome: 'done', worker_id: 'bld-1', share: 'x' }];
  assert.deepStrictEqual([...BS.fromSteps(steps)], [['x', { worker: 'bld-1', outcome: 'done' }]]);
  assert.deepStrictEqual([...require('../../src/core/review-share.cjs').fromSteps(steps)], [], 'the review label x has no reviewer: a build claim is not one');
  assert.strictEqual(BS.labelOf(PP.check(plan)), 'x');
  assert.throws(() => PP.check({ build: { spawn: { agent_type: 'coder', worker_id: 'w1' }, share: 'x' }, review: [{ worker: 'w1' }, { worker: 'w2' }] }), /w1, who builds this task in the same plan/);
});

test('the same label on the build and review: the review spawns a reviewer of its own, never the builder', async () => {
  const plan = { build: { spawn: { agent_type: 'coder' }, share: 'x' }, review: { spawn: { agent_type: 'reviewer' }, share: 'x' } };
  const s = rig({ plans: { W1: plan }, workers: [{ ...idle('bld-1'), agent_type: 'coder' }] });
  Object.assign(s.by('W1'), { state: 'done', handoff: by('bld-1'), results: rel() });
  s.rows.push({ seq: 1, run_id: RUN, task_id: 'W1', step: 'build', trigger_table: 'task', trigger_id: 'W1', trigger_seq: s.by('W1').seq, outcome: 'done', row_ref: 'lease:L0', worker_id: 'bld-1', share: 'x', at: 1 });
  s.script.create = (a) => { const r = task('R-W1', { state: 'open', depends_on: a.depends_on, acceptance: { verdict: true }, policy_made: true }); s.tasks.push(r); return { id: r.id, seq: r.seq }; };
  const out = await s.exec2().tick();
  assert.deepStrictEqual(out.steps.map((x) => [x.step, x.task_id, x.outcome]), [['review', 'W1', 'done']]);
  assert.strictEqual(s.spawned.length, 1);
  assert.match(s.spawned[0].worker_id, /^rev-/, 'a reviewer spawned for the review label, not the label builder');
  assert.notStrictEqual(s.spawned[0].worker_id, 'bld-1');
  assert.strictEqual(s.by('R-W1').lease.holder, s.spawned[0].worker_id);
});

test('a spawn that fails does not strand the label: the next task of the label spawns the builder', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api'), W3: SHARE('api') } });
  let fail = true;
  const spawnFor = s.spawnFor;
  const e = s.exec2({ spawnFor: (c) => async (a) => { if (fail) { fail = false; throw Object.assign(new Error('no capacity'), { code: 'E_BUSY' }); } return spawnFor(c)(a); } });
  assert.deepStrictEqual(pairs(await e.tick()), [['W1', 'exception']]);
  assert.deepStrictEqual(pairs(await e.tick()), [['W2', 'done']], 'W2 is elected in the next pass');
  assert.strictEqual(s.spawned.length, 1);
  assert.deepStrictEqual(pairs(await e.tick()), [['W3', 'skipped']], 'W3 queues behind that builder');
});

test('the spawn-lease check holds for the shared builder: a spawn that holds no lease on the task is an exception', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  const e = s.exec2({ spawnFor: () => async (a) => { s.spawned.push(a); s.workers.push({ ...idle(a.worker_id), agent_type: 'coder' }); return { id: a.worker_id }; } });
  assert.deepStrictEqual(pairs(await e.tick()), [['W1', 'exception']]);
  assert.match(s.exceptions()[0].error, /spawned bld-\w+, but it holds no lease on W1/);
});

test('a dead builder is restarted once on its session and never replaced by a fresh one; one whose restart fails is an exception that names the way on', async () => {
  const ok = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  const e = ok.exec2({ restartWorker: async (id) => { ok.restarts.push(id); Object.assign(ok.workers.find((w) => w.id === id), { state: 'idle', pid_alive: true }); return {}; } });
  await e.tick();
  const b = ok.spawned[0].worker_id;
  ok.finish('W1', b);
  Object.assign(ok.workers.find((w) => w.id === b), { state: 'dead', pid_alive: false });
  assert.deepStrictEqual(pairs(await e.tick()), [['W2', 'done']]);
  assert.deepStrictEqual(ok.restarts, [b], 'restarted on its session');
  assert.strictEqual(ok.spawned.length, 1);
  const bad = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  const f = bad.exec2({ restartWorker: async () => { throw Object.assign(new Error('the worktree was removed'), { code: 'E_NOT_FOUND' }); } });
  await f.tick();
  const d = bad.spawned[0].worker_id;
  bad.finish('W1', d);
  Object.assign(bad.workers.find((w) => w.id === d), { state: 'dead', pid_alive: false });
  assert.deepStrictEqual(pairs(await f.tick()), [['W2', 'exception']]);
  assert.match(bad.exceptions()[0].error, /a shared builder is not replaced by a fresh one/);
  assert.match(bad.exceptions()[0].error, /build spawn without share .*or name a worker with build: \{ worker \}/);
  assert.strictEqual(bad.spawned.length, 1, 'no second builder in its place');
});

test('a spawn that has become a hand-over after its claim backs off instead of spawning a second builder', async () => {
  const s = rig({ plans: { W1: SHARE('api'), W2: SHARE('api') } });
  s.by('W1').state = 'cancelled'; // only W2 is built
  const claim = s.core.policy.claim;
  s.core.policy.claim = async (a) => { // another writer finishes the label's spawn between W2's claim and its recheck
    const out = await claim(a);
    if (a.task_id === 'W2' && !s.rows.some((r) => r.task_id === 'W1')) s.rows.push({ seq: 77, run_id: RUN, task_id: 'W1', step: 'build', trigger_table: 'task', trigger_id: 'W1', trigger_seq: s.by('W1').seq, outcome: 'done', row_ref: 'lease:L0', worker_id: 'bld-other', share: 'api' });
    return out;
  };
  const out = await s.exec2().tick();
  assert.deepStrictEqual(pairs(out), [['W2', 'skipped']]);
  assert.match(s.rows.find((r) => r.task_id === 'W2').error, /^E_NOT_NOW: the label api has a builder since the claim/);
  assert.strictEqual(s.spawned.length, 0, 'no second builder');
});

test('place: one task per label spawns, the lowest seq; a claimed task is never elected; a builder being spawned is waited for', () => {
  const plan = PP.check(SHARE('l'));
  const cand = (id, seq) => ({ step: 'build', task_id: id, trigger: { table: 'task', id, seq } });
  const st = { spawning: new Map(), shares: null };
  const out = [];
  const a = cand('a', 5), b = cand('b', 3), c = cand('c', 9);
  assert.strictEqual(BSR.place(a, plan, { spent: false, steps: [], st, out }), 'push'); out.push(a);
  assert.strictEqual(BSR.place(b, plan, { spent: false, steps: [], st, out }), 'replaced', 'the lower seq takes the place');
  assert.strictEqual(BSR.place(c, plan, { spent: false, steps: [], st, out }), 'skip');
  assert.deepStrictEqual(out.map((x) => x.task_id), ['b']);
  const sp = { spawning: new Map(), shares: null };
  assert.strictEqual(BSR.place(cand('x', 1), plan, { spent: true, steps: [], st: sp, out: [] }), 'push', 'a spent task is listed but not elected');
  assert.strictEqual(sp.spawning.size, 0);
  const started = [{ seq: 1, step: 'build', outcome: 'started', worker_id: 'bld-1', share: 'l' }];
  assert.strictEqual(BSR.place(cand('y', 2), plan, { spent: false, steps: started, st: { spawning: new Map(), shares: null }, out: [] }), 'skip');
  const done = [{ seq: 1, step: 'build', outcome: 'done', worker_id: 'bld-1', share: 'l' }];
  const h = cand('z', 2);
  assert.strictEqual(BSR.place(h, plan, { spent: false, steps: done, st: { spawning: new Map(), shares: null }, out: [] }), 'push');
  assert.deepStrictEqual([h.worker, h.build], ['bld-1', { worker: 'bld-1', share: 'l' }], 'handed to the label\'s builder, named, with no spawn');
});

test('refuse: a spawn id on two tasks needs one label; a label needs one setting set', () => {
  const rows = (o) => Object.entries(o).map(([id, policy]) => ({ id, run_id: RUN, state: 'open', policy }));
  const dup = { build: { spawn: { agent_type: 'coder', worker_id: 'w' } } };
  assert.throws(() => BS.refuse(rows({ t1: dup }), 't2', dup), /worker_id w is also named by task t1.*same share/);
  assert.throws(() => BS.refuse(rows({ t1: dup }), 't2', SHARE('x', { worker_id: 'w' })), /worker_id w is also named by task t1/, 'a label does not share an id with a task that has none');
  assert.doesNotThrow(() => BS.refuse(rows({ t1: SHARE('x', { worker_id: 'w' }) }), 't2', SHARE('x', { worker_id: 'w' })));
  assert.doesNotThrow(() => BS.refuse(rows({ t1: SHARE('x', { worker_id: 'w' }) }), 't2', SHARE('x')));
  assert.throws(() => BS.refuse(rows({ t1: SHARE('x', { worker_id: 'w' }) }), 't2', SHARE('x', { worker_id: 'v' })), /one label is one builder/);
  assert.throws(() => BS.refuse(rows({ t1: SHARE('x') }), 't2', SHARE('x', { agent_type: 'tester' })), /agent_type coder, not tester/);
  assert.doesNotThrow(() => BS.refuse(rows({ t1: { ...dup, ...{} } }).map((r) => ({ ...r, state: 'cancelled' })), 't2', dup), 'a cancelled task names nothing');
  assert.doesNotThrow(() => BS.refuse(rows({ t1: dup }), 't1', dup), 'a task is not its own duplicate (an amend)');
  assert.doesNotThrow(() => BS.refuse(rows({ t1: { build: { worker: 'w' } } }), 't2', dup), 'a named worker is another matter');
});

test('plan check: share goes with a build spawn only, never a Codex one or a named worker', () => {
  assert.deepStrictEqual(PP.check(SHARE('api')).build, { spawn: { agent_type: 'coder' }, share: 'api' });
  assert.throws(() => PP.check({ build: { worker: 'b1', share: 'api' } }), /share goes with a spawn/);
  assert.throws(() => PP.check(SHARE('api', { substrate: 'codex' })), /needs a Claude Code builder/);
  assert.throws(() => PP.check({ build: { spawn: { agent_type: 'coder' }, share: 'a b' } }), /share/);
});
