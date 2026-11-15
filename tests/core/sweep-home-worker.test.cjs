'use strict';
// sweep-home-worker.test.cjs — the close's sweep judges a home worker (folder <data>/workers/<id>/home) by the tree it works in
// (tree-holder.cjs), not by its folder: live, unproven and earlier-close-unproven home workers keep their tree; a terminal,
// proven one does not; a folder worker is judged as before.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo } = require('./worktree-helpers.cjs');

const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');

let dir, store, E, repo;
const orch = () => callerFor('orchestrator');
const op = () => ({ role: 'operator', run_id: 'cli', pid: process.pid });
const call = (method, args, caller = orch()) => E.handle(method, { caller, ...args });
const sweep = (extra = {}) => call('task.worktreeSweep', { run_id: 'test-run', ...extra }, op());

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  store = new Store(`${dir}/memory.db`);
  E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  await call('run.attach', { adapter_pid: process.pid, project_dir: repo });
});
after(() => { store.close(); cleanup(dir); });

let n = 0;
async function endedTree() {
  const t = await call('task.create', { spec: `home ${++n}`, files_owned: [`h${n}`] });
  const row = await call('task.worktreeCreate', { task_id: t.id, repo }, op());
  await call('task.cancel', { task_id: t.id, reason: 'sweep test' });
  return { id: t.id, w: row.worktree };
}
const entryFor = (list, id) => list.find((x) => x.task_ids.includes(id));
const homeOf = (id) => `${dir.split(path.sep).join('/')}/workers/${id}/home`;

test('an unproven home worker keeps the tree it last worked', async () => {
  const { id, w } = await endedTree();
  await call('worker.write', { id: 'hw-unproven', substrate: 'claude-code', pid: null, state: 'stopped', task_id: id, worktree: homeOf('hw-unproven') });
  const k = entryFor((await sweep({ unproven_workers: ['hw-unproven'] })).kept, id);
  assert.ok(k, 'kept');
  assert.strictEqual(k.reason, 'kill_unproven');
  assert.ok(fs.existsSync(w.path));
});

test('a home worker an earlier close named unproven keeps the tree while its pid answers', async () => {
  const { id, w } = await endedTree();
  await call('worker.write', { id: 'hw-held', substrate: 'claude-code', pid: process.pid, state: 'dead', task_id: id, worktree: homeOf('hw-held') });
  await sweep({ unproven_workers: ['hw-held'] });
  const k = entryFor((await sweep()).kept, id);
  assert.ok(k, 'kept by the earlier close');
  assert.strictEqual(k.reason, 'kill_unproven');
  assert.ok(fs.existsSync(w.path));
});

test('a live home worker keeps its tree', async () => {
  const { id } = await endedTree();
  await call('worker.write', { id: 'hw-live', substrate: 'claude-code', pid: process.pid, state: 'running', task_id: id, worktree: homeOf('hw-live') });
  const k = entryFor((await sweep()).kept, id);
  assert.ok(k && k.reason === 'live_worker', JSON.stringify(k));
});

test('a terminal, proven home worker does not keep the tree', async () => {
  const { id } = await endedTree();
  await call('worker.write', { id: 'hw-gone', substrate: 'claude-code', pid: null, state: 'stopped', task_id: id, worktree: homeOf('hw-gone') });
  const out = await sweep();
  assert.ok(entryFor(out.removed, id), JSON.stringify(out));
});

test('a folder worker is still judged by its folder', async () => {
  const { id, w } = await endedTree();
  await call('worker.write', { id: 'fw-unproven', substrate: 'claude-code', pid: null, state: 'stopped', worktree: w.path });
  assert.strictEqual(entryFor((await sweep({ unproven_workers: ['fw-unproven'] })).kept, id).reason, 'kill_unproven');
});
