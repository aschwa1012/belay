'use strict';
require('../helpers/tmp.cjs');
// policy-share-builder-recovery.test.cjs — the recovery paths of a shared builder (a fix round, a mid-build relaunch, a late task): one builder per label at a time.
// Rule: a labelled task's recovery never spawns a replacement; the step ends as a named builder's does when it cannot be brought back (the same rig as policy-share-builder.test.cjs).
// (its header follows) — tasks whose plans' build spawns carry one `share` label use ONE plan-spawned builder: the first task to be built spawns it (once, from a home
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


test('a late task reuses a retired label builder and retires it again', async () => {
  const s = rig({ plans: { A: SHARE('api') } });
  const e = s.exec2({ restartWorker: async (id) => { s.restarts.push(id); Object.assign(s.workers.find((w) => w.id === id), { state: 'idle', stopped_by: null, pid_alive: true }); } });
  await e.tick(); const b = s.spawned[0].worker_id;
  s.finish('A', b); await e.tick();
  assert.deepStrictEqual(s.stops, [b]);
  s.workers.find((w) => w.id === b).stopped_by = 'retire';
  s.tasks.push(task('B', { policy: SHARE('api'), policy_rev: 1, worktree: { path: 'C:/wt/B' } }));
  await e.tick();
  assert.strictEqual(s.by('B').lease.holder, b);
  assert.strictEqual(s.spawned.length, 1);
  s.finish('B', b); await e.tick();
  assert.deepStrictEqual(s.stops, [b, b]);
});

test('a fix round whose builder is dead and cannot be restarted spawns no second builder for the label; the label keeps its one builder', async () => {
  const plan = { ...SHARE('api'), fix: 'builder' };
  const s = rig({ plans: { A: plan, B: plan } });
  s.by('B').state = 'cancelled';
  s.script.fix = (a, judged) => { const f = task('F-A', { repairs: judged, policy_made: true, worktree: { path: 'C:/wt/A' } }); s.tasks.push(f); return { id: f.id, seq: f.seq }; };
  let attempts = 0;
  const e = s.exec2({ restartWorker: async (id) => { if (++attempts === 1) throw Object.assign(new Error('restart failed'), { code: 'E_NOT_FOUND' }); Object.assign(s.workers.find((w) => w.id === id), { state: 'idle', pid_alive: true }); } });
  await e.tick(); const b = s.spawned[0].worker_id;
  Object.assign(s.by('A'), { state: 'done', lease: null, handoff: by(b), results: rel(), review: refuted('R-A') });
  s.tasks.push(review('R-A', ['A'], { holds: false }));
  Object.assign(s.workers.find((w) => w.id === b), { state: 'dead', pid_alive: false });
  const out = await e.tick();
  assert.deepStrictEqual(out.steps.filter((x) => x.step === 'fix').map((x) => [x.task_id, x.outcome]), [['A', 'exception']]);
  assert.match(s.exceptions().pop().error, /a shared builder is not replaced by a fresh one/);
  assert.strictEqual(s.spawned.length, 1, 'no replacement was spawned');
  assert.strictEqual([...BS.fromSteps(s.rows)].length, 1);
  s.by('B').state = 'open';
  await e.tick();
  assert.strictEqual(s.by('B').lease.holder, b, 'the next task of the label goes to the label builder, which is the only one');
  assert.strictEqual(s.spawned.length, 1);
  assert.ok(!s.by('F-A') || !s.by('F-A').lease || s.by('F-A').lease.holder === b, 'and no other worker holds the fix');
});

test('a builder that dies mid-build and cannot be restarted is not replaced by a second one for the label; the step is refused and the death goes to the orchestrator', async () => {
  const s = rig({ plans: { A: SHARE('api'), B: SHARE('api') } });
  const e = s.exec2({ restartWorker: async () => { throw Object.assign(new Error('restart failed'), { code: 'E_NOT_FOUND' }); } });
  await e.tick(); const b = s.spawned[0].worker_id;
  Object.assign(s.workers.find((w) => w.id === b), { state: 'dead', pid_alive: false, task_id: 'A' });
  Object.assign(s.by('A'), { state: 'open', lease: null });
  const out = await e.tick();
  assert.strictEqual(s.spawned.length, 1, 'no second builder');
  assert.deepStrictEqual(out.steps.filter((x) => x.step === 'relaunch').map((x) => x.outcome), ['skipped'], 'the relaunch is refused, not an exception');
  assert.ok(!s.by('A').lease || s.by('A').lease.holder === b);
});
