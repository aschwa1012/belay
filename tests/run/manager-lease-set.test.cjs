'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// manager-lease-set.test.cjs — the run manager keeps, per worker, the unreleased leases it holds ({ lease_id, task_id, tree }): added at a spawn with a task
// and at an assign, removed at a release, a reassign and a cancel, rebuilt from the store at a relaunch; `heldLeases(worker_id)` is the one accessor.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const T = (id) => `C:/trees/${id}`; // a task's recorded tree

// The fake core plus the part of the store this reads: task.list { leased_to } with each lease's `held` flag, and a task row that has its tree.
function core() {
  const fake = createFakeCore({ runId: 'run-ls' });
  const leases = new Map(); // lease id -> { task, holder, held }
  const trees = new Map([['t1', T('t1')], ['t2', T('t2')], ['t3', T('t3')], ['t4', T('t4')]]);
  const row = (id) => ({ id, ...(trees.get(id) ? { worktree: { path: trees.get(id) } } : {}) });
  const grant = (id, task, holder) => leases.set(id, { task, holder, held: true });
  return {
    ...fake,
    store: { leases, grant, row },
    task: {
      ...fake.task,
      async assign(a) {
        const out = await fake.task.assign(a);
        if (a.check_only) return out;
        grant(out.new_lease.id, a.task_id, a.worker_id);
        return { ...out, task: row(a.task_id) };
      },
      async list({ leased_to }) {
        const by = new Map();
        for (const [id, l] of leases) if (l.holder === leased_to) by.set(l.task, [...(by.get(l.task) || []), { id, released_at: null, held: l.held }]);
        return { tasks: [...by].map(([task, ls]) => ({ ...row(task), leases_of_worker: ls })) };
      },
    },
  };
}

async function withWorker(fn) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-lease-set-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const c = core();
  const m = createRunManager({ core: c, dataDir: data, runId: 'run-ls', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  try {
    await m.spawn({ substrate: 'claude-code', worktree, prompt: 'go', worker_id: 'w1', task_id: 't1' });
    await m._waitTurn('w1', 8000);
    await fn({ m, c });
  } finally { await m.shutdown(); cleanup(data); }
}
const view = (l) => l.map((x) => [x.task_id, x.tree]).sort();

test('a spawn with a task holds that lease and the task\'s tree; a worker nobody launched holds nothing', async () => {
  await withWorker(async ({ m }) => {
    const set = await m.heldLeases('w1');
    assert.deepStrictEqual(view(set), [['t1', T('t1')]]);
    assert.strictEqual(typeof set[0].lease_id, 'string');
    assert.deepStrictEqual(await m.heldLeases('nobody'), []);
  });
});

test('an assign of a second task adds it; both trees are held', async () => {
  await withWorker(async ({ m, c }) => {
    const a = await c.task.assign({ task_id: 't2', worker_id: 'w1' });
    m.retask({ worker_id: 'w1', task_id: 't2', lease_id: a.new_lease.id, task: a.task });
    assert.deepStrictEqual(view(await m.heldLeases('w1')), [['t1', T('t1')], ['t2', T('t2')]]);
  });
});

test('a release is seen from the store; a reassign and a cancel drop the task at once', async () => {
  await withWorker(async ({ m, c }) => {
    for (const id of ['t2', 't3']) { const a = await c.task.assign({ task_id: id, worker_id: 'w1' }); m.retask({ worker_id: 'w1', task_id: id, lease_id: a.new_lease.id, task: a.task }); }
    assert.strictEqual((await m.heldLeases('w1')).length, 3);
    const lease = (task) => [...c.store.leases].find(([, l]) => l.task === task)[0];
    c.store.leases.get(lease('t3')).held = false; // released by the worker's own lease_release: only the store knows
    assert.deepStrictEqual(view(await m.heldLeases('w1')), [['t1', T('t1')], ['t2', T('t2')]]);
    assert.strictEqual(m.dropLease({ worker_id: 'w1', task_id: 't2' }), 1); // reassigned to another worker
    c.store.leases.get(lease('t2')).holder = 'w9';
    assert.deepStrictEqual(view(await m.heldLeases('w1')), [['t1', T('t1')]]);
    assert.strictEqual(m.dropLease({ worker_id: 'w1', task_id: 't1' }), 1); // cancelled
    c.store.leases.get(lease('t1')).held = false;
    assert.deepStrictEqual(await m.heldLeases('w1'), []);
  });
});

test('an expired lease is not kept: the store says it is not held', async () => {
  await withWorker(async ({ m, c }) => {
    [...c.store.leases.values()].find((l) => l.task === 't1').held = false;
    assert.deepStrictEqual(await m.heldLeases('w1'), []);
  });
});

test('a relaunch rebuilds the set from the store', async () => {
  await withWorker(async ({ m, c }) => {
    c.store.grant('lease-x', 't4', 'w1'); // granted where the manager saw nothing
    assert.deepStrictEqual(view(m._worker('w1').leaseSet ? [...m._worker('w1').leaseSet.values()] : []), [['t1', T('t1')]]);
    await m.restart({ worker_id: 'w1' });
    assert.deepStrictEqual(view([...m._worker('w1').leaseSet.values()]), [['t1', T('t1')], ['t4', T('t4')]]);
  });
});
