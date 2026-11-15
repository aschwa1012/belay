'use strict';
require('../helpers/tmp.cjs');
// stall-wake-restart-id.test.cjs — the time wake's delivery id is made of the stalled rows, not of a counter of the watcher's process. The mod skips a
// wake whose id it already delivered (src/mod/hooks/wake/core.mjs decide), so across a restart of the publisher: the same unchanged stall must keep its
// id (once per stall), and a stall after any row moved must have another (a real stall is never lost). Two sequences found by a second review.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const { wakeId } = require('../../src/run/wake-pipe.cjs');

const RUN = 'r1';
const plan = { build: null, review: { worker: 'rv' } };
const snap = (seq, steps = []) => ({ runId: RUN, tasks: [{ id: 'T', seq, run_id: RUN, state: 'open', policy: plan, policy_rev: 1, depends_on: [], lease: null }], integrations: [], steps, failures: [] });
const workers = [{ id: 'rv', run_id: RUN, state: 'running', pid_alive: true, mid_turn: 0, turns: 1 }];
const mod = () => import(pathToFileURL(path.resolve(__dirname, '../../src/mod/hooks/wake/core.mjs')).href);

test('a second delivered stall is not submitted again by a rebuilt watcher over unchanged rows', async () => {
  const { decide } = await mod();
  let t = 1000000;
  const make = () => createStallWatcher({ core: {}, runId: RUN, now: () => t });
  const seen = new Map(), w = make(), delivered = new Set();
  w.poll(seen, snap(1), workers); t += 120000;
  delivered.add(wakeId(RUN, w.poll(seen, snap(1), workers)[0]));
  w.poll(seen, snap(2), workers); t += 120000;
  delivered.add(wakeId(RUN, w.poll(seen, snap(2), workers)[0]));
  assert.strictEqual(delivered.size, 2, 'two stalls, two ids');
  const restart = make(); restart.poll(new Map(), snap(2), workers); t += 120000;
  const again = restart.poll(new Map(), snap(2), workers)[0];
  assert.strictEqual(decide({ kind: 'wake', id: wakeId(RUN, again), text: again.text }, delivered), 'skip');
});

test('a stall after a task row moved is not lost to a delivered id, though a policy step has a larger seq', async () => {
  const { decide } = await mod();
  let t = 1000000;
  const make = () => createStallWatcher({ core: {}, runId: RUN, now: () => t });
  const step = [{ seq: 100, run_id: RUN, step: 'note_flaky', task_id: 'previous', outcome: 'done', row_ref: 'task:previous' }];
  const w = make(); w.poll(new Map(), snap(1, step), workers); t += 120000;
  const delivered = new Set([wakeId(RUN, w.poll(new Map(), snap(1, step), workers)[0])]);
  const restart = make(); restart.poll(new Map(), snap(2, step), workers); t += 120000;
  const next = restart.poll(new Map(), snap(2, step), workers)[0];
  assert.strictEqual(decide({ kind: 'wake', id: wakeId(RUN, next), text: next.text }, delivered), 'submit');
});

test('the same stalled rows give the same id from any watcher, and the id carries no counter', () => {
  let t = 1000000;
  const ids = [0, 1].map(() => { const w = createStallWatcher({ core: {}, runId: RUN, now: () => t }); w.poll(new Map(), snap(5), workers); t += 120000; return wakeId(RUN, w.poll(new Map(), snap(5), workers)[0]); });
  assert.strictEqual(ids[0], ids[1]);
});
