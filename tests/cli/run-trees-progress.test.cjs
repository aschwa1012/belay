'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// run-trees-progress.test.cjs — the close says the tree clean-up is running before it starts, and the summary with the time when it
// ends; it says nothing when no tree is recorded. The count is a read of the task rows (no git) and is cut by Ctrl-C and the fast close
// before any sweep starts. A fake sweep and fake task rows stand in for the owner.

const { test } = require('node:test');
const assert = require('node:assert');
const { closeTrees } = require('../../src/cli/run-trees.cjs');
const { TIMED_OUT } = require('../../src/run/orchestrator-interactive.cjs');

const ended = { ended_at: 1 };
const done = { removed: [{ path: 'a' }, { path: 'b' }], kept: [{ path: 'c', reason: 'x' }], failed: [], orphans: [], integration_kept: [], integration_removed: [], skipped: null, ms: 5 };
const row = (id, p, run = 'r', removed_at) => ({ id, run_id: run, worktree: p ? { path: p, ...(removed_at ? { removed_at } : {}) } : null });
const rows = { tasks: [row('t1', 'C:/w/a'), row('t2', 'c:/w/A'), row('t3', 'C:/w/b'), row('t4', 'C:/w/c', 'other'), row('t5', 'C:/w/d', 'r', 9), row('t6', null)] };

test('a start line with the tree count comes before the sweep, the summary with its time after, in that order', async () => {
  const order = [];
  const sweep = async (a) => { assert.ok(!a.dry_run, 'no dry run: the count is a read'); order.push('sweep'); return done; };
  const r = await closeTrees({ core: null, runId: 'r', endedRow: ended, closed: null, ce: null, late() {}, say: (m) => order.push(m), deps: { sweep, tasks: async () => rows } });
  assert.strictEqual(r, done);
  assert.strictEqual(order.length, 3);
  assert.match(order[0], /^worktrees: clean-up of 2 trees is running/, 'one tree shared by two tasks counts once; other runs and removed trees do not');
  assert.strictEqual(order[1], 'sweep');
  assert.match(order[2], /^worktrees: removed 2, kept 1, failed 0 \(took \d+\.\d s\)$/);
});

test('nothing is said when no tree is recorded', async () => {
  const said = [];
  await closeTrees({ core: null, runId: 'r', endedRow: ended, closed: null, ce: null, late() {}, say: (m) => said.push(m), deps: { sweep: async () => ({ ...done, removed: [], kept: [] }), tasks: async () => ({ tasks: [row('t', null)] }) } });
  assert.deepStrictEqual(said, []);
});

test('Ctrl-C during a slow count returns at once and starts no sweep', async () => {
  let sweeps = 0;
  const p = closeTrees({ core: null, runId: 'r', endedRow: ended, closed: null, ce: null, late() {}, say() {}, deps: { sweep: async () => { sweeps += 1; return done; }, tasks: () => new Promise(() => {}) } });
  await new Promise((r) => setImmediate(r));
  process.emit('SIGINT');
  const r = await p;
  assert.strictEqual(r.skipped, 'interrupted');
  assert.strictEqual(sweeps, 0);
});

test('the fast close cuts a slow count and starts no sweep', async () => {
  let sweeps = 0;
  const ce = { hupSeen: () => false, leftMs: () => 30, bound: (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(TIMED_OUT), 30))]), snapshot: null, snapshotPending: null };
  const t0 = Date.now();
  const r = await closeTrees({ core: null, runId: 'r', endedRow: ended, closed: null, ce, late() {}, say() {}, deps: { sweep: async () => { sweeps += 1; return done; }, tasks: () => new Promise(() => {}) } });
  assert.strictEqual(sweeps, 0);
  assert.ok(Date.now() - t0 < 2000, 'bounded by the fast close budget, not by the count');
  assert.ok(r.skipped, 'the skip is named');
});
