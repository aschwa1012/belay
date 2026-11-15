'use strict';
require('../helpers/tmp.cjs');
// home-review-evaluated.test.cjs -- through the real adapter (tests/mcp/rpc.cjs): what the orchestrator reads after a home worker's hand-back is evaluated. A review handed
// back from a home folder is evaluated in the reviewed tree and reads done; a tree-less task of a home worker reads E_NO_TREE, and its remedy names only tools the
// adapter lists and survives the 150-byte cut.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { callerFor, cleanup } = require('../core/helpers.cjs');
const RE = require('../../src/run/release-eval.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const ok = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const MARKER = 'only-in-the-reviewed-tree.txt';
const needsMarker = { commands: [{ argv: [process.execPath, '-e', `process.exit(require('fs').existsSync('${MARKER}') ? 0 : 1)`], timeout_ms: 20000 }] };

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-home-review-')).split(path.sep).join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const core = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const home = (id) => { const h = `${data}/workers/${id}/home`; fs.mkdirSync(h, { recursive: true }); return h; };
  const hand = async (id, taskId, result) => {
    await core.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: home(id) });
    const wc = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: id, run_id: 'live-1' }), embed: false });
    try {
      const a = await core.task.assign({ task_id: taskId, worker_id: id });
      await wc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
    } finally { await wc.close(); }
    return RE.startRelease({ id, substrate: 'claude-code', worktree: home(id), turns: 1, releaseIds: { turn: 1, ids: [taskId] } }, { core: core.harness() }).promise;
  };
  const r = { dir, data, core, hand, adapter: null };
  t.after(async () => { // a failed assertion before the adapter starts must not leave the owner running (the runner would hang)
    if (r.adapter) return;
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    try { await core.close(); } catch { /* best effort */ }
    cleanup(dir);
  });
  return r;
}
async function adapter(t, r) {
  await r.core.shutdownOwner(); await r.core.close(); // the adapter elects its own owner
  const a = launch({ role: 'orchestrator', run: 'live-1', data: r.data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  r.adapter = a;
  t.after(() => teardown(a, r.dir));
  await a.initialize();
  return a;
}

test('a home worker\'s review reads done through the adapter, judged in the reviewed tree', { timeout: 120000 }, async (t) => {
  const r = await rig(t);
  const w = await r.core.task.create({ spec: 'the work', acceptance: ok, files_owned: [] });
  const tree = (await r.core.task.worktreeCreate({ task_id: w.id })).worktree.path;
  assert.strictEqual((await r.hand('builder', w.id, { branch: 'b', head: 'h' }))[0].state, 'done');
  fs.writeFileSync(path.join(tree, MARKER), 'here\n'); // only the reviewed tree has it: the review's command passes nowhere else
  const rv = await r.core.task.create({ spec: 'review it', acceptance: { verdict: true, ...needsMarker }, depends_on: [w.id], files_owned: [] });
  const out = await r.hand('rv', rv.id, { verdict: 'holds', summary: 'read it', findings: [] });
  assert.ok(!out[0].error, JSON.stringify(out));
  const a = await adapter(t, r);
  const lst = await a.call('task_list', {}); const row = lst.structuredContent.tasks.find((x) => x.id === rv.id);
  assert.strictEqual(row.state, 'done', JSON.stringify(row));
});

test('the E_NO_TREE remedy names only tools the adapter lists, and survives the 150-byte cut', { timeout: 120000 }, async (t) => {
  const r = await rig(t);
  const w = await r.core.task.create({ spec: 'no tree', acceptance: ok, files_owned: [] });
  const out = await r.hand('builder', w.id, { branch: 'b', head: 'h' });
  assert.strictEqual(out[0].error, 'E_NO_TREE', JSON.stringify(out));
  const a = await adapter(t, r);
  const names = new Set((await a.list()).map((x) => x.name));
  const remedy = out[0].message.slice(0, 150);
  const tools = remedy.match(/\btask_[a-z_]+\b/g) || [];
  assert.ok(tools.length >= 2, remedy);
  for (const n of tools) assert.ok(names.has(n), `${n} is not an orchestrator tool: ${remedy}`);
  assert.strictEqual((await a.call('task_list', {})).structuredContent.tasks.find((x) => x.id === w.id).state, 'released');
});

test('the E_NO_TREE remedy survives the 150-byte cut for a 64-character task id', { timeout: 120000 }, async (t) => {
  const r = await rig(t);
  const id = 'a'.repeat(64);
  const w = await r.core.task.create({ id, spec: 'no tree', acceptance: ok, files_owned: [] });
  const out = await r.hand('builder', w.id, { branch: 'b', head: 'h' });
  assert.strictEqual(out[0].error, 'E_NO_TREE', JSON.stringify(out));
  const cut = out[0].message.slice(0, 150);
  assert.match(cut, /task_assign it to a worker in a tree, or task_cancel it and task_create a new one/);
});
