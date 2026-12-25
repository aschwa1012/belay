'use strict';
// policy-merge-effect.test.cjs — what policy.list says a merge step's open claim wrote: the merge's result, or only that it had begun. A real
// store with the rows a merge writes; no git.

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { core, sandbox, cleanup } = require('./helpers.cjs');

const { Store } = core('store.cjs');
const steps = core('policy-steps.cjs');
const HARNESS = { role: 'operator', run_id: 'r1', channel: 'harness' };
const GONE = 2147483000; // above any pid this host hands out

async function withStore(fn) {
  const d = sandbox();
  const store = new Store(path.join(d, 'memory.db'), { stamp: true });
  const E = { store, dataDir: d, owner: {}, noteWrite() {}, writtenBy: (c) => c.role };
  const claim = (task_id, trigger) => steps.claim(E, HARNESS, { task_id, step: 'integrate', trigger });
  // One version of an integration row; `trigger` null: a write that carries no policy stamp.
  const row = (id, state, trigger, { owner_pid = GONE, task_ids = ['A'], merged = [], conflict = null, error = null } = {}) => store.p('INSERT INTO integration(id, run_id, state, owner_pid, task_ids, merged, conflict, error, acted_by, "trigger", written_at, written_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, 'r1', state, owner_pid, JSON.stringify(task_ids), JSON.stringify(merged), conflict && JSON.stringify(conflict), error && JSON.stringify(error), trigger ? 'policy' : null, trigger ? JSON.stringify(trigger) : null, Date.now(), 'orchestrator');
  const listed = async () => (await steps.list(E, HARNESS, {})).rows;
  const effects = async () => (await listed()).map((r) => [r.effect, r.partial, r.in_flight === true]);
  try { await fn({ claim, row, effects, listed }); } finally { store.close(); cleanup(d); }
}
const T1 = { table: 'task', id: 'R1', seq: 4 }, T2 = { table: 'task', id: 'R2', seq: 5 };

test('a merge that never recorded its result is no effect, also once a later merge has closed it as abandoned', () => withStore(async ({ claim, row, effects }) => {
  await claim('A', T1);
  row('i1', 'merging', T1);
  assert.deepStrictEqual(await effects(), [[null, 'integration:i1', false]]);
  row('i1', 'abandoned', null, { owner_pid: process.pid }); // also when the owner that closed it has the pid of the one that ran it
  assert.deepStrictEqual(await effects(), [[null, 'integration:i1', false]]);
}));

test('a merge that the live store owner still runs is in flight, and its result is the effect', () => withStore(async ({ claim, row, effects }) => {
  await claim('A', T1);
  row('i1', 'merging', T1, { owner_pid: process.pid });
  assert.deepStrictEqual(await effects(), [[null, 'integration:i1', true]]);
  row('i1', 'evaluated', T1, { owner_pid: process.pid });
  assert.deepStrictEqual(await effects(), [['integration:i1', null, false]]);
}));

for (const state of ['conflict', 'failed']) test(`works merged by one call that ended in state ${state}: each step ends as in the live run, whoever owns the store`, () => withStore(async ({ claim, row, effects, listed }) => {
  await claim('A', T1);
  await claim('B', T2);
  await claim('C', { ...T2, id: 'R3' });
  const all = { owner_pid: process.pid, task_ids: ['A', 'B', 'C'] }, stop = { task_id: 'B', message: 'a hook said no' };
  row('i1', 'merging', T1, all);
  assert.deepStrictEqual(await effects(), Array(3).fill([null, 'integration:i1', true]));
  row('i1', state, T1, { ...all, merged: [{ task_id: 'A', by_this_call: true }], [state === 'conflict' ? 'conflict' : 'error']: stop });
  const [a, b, c] = await listed();
  assert.deepStrictEqual([a.effect, c.effect, c.partial, c.in_flight], ['integration:i1', null, null, undefined]);
  if (state === 'conflict') assert.strictEqual(b.effect, 'integration:i1');
  else assert.deepStrictEqual([b.ended.outcome, b.ended.row_ref], ['exception', 'integration:i1']);
  assert.strictEqual(c.ended.outcome, 'skipped');
  assert.match(c.ended.error, /^E_NOT_NOW: not merged: .* on B;/);
}));
